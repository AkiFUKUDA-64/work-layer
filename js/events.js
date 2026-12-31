// Cloudflare中継（work-layer-relay）の /events を定期確認し、変化時のみ作業層を自動再読み込みする配線
// ・トークンや秘密値は扱わない（公開中継URLは config.js の APP_CONFIG.RELAY_URL で設定、空欄時は無効）
// ・ETag / 304 Not Modified、cursor/seq/version/updated_at、配列・{events}/{items} の各応答形式に柔軟対応
// ・タブ非表示時は自動一時停止し、復帰時に1回確認。通信エラー時は指数バックオフで静かに再試行
(function () {
  var DEFAULT_INTERVAL_MS = 15000;
  var MIN_INTERVAL_MS = 3000;
  var MAX_BACKOFF_MS = 60000;

  var timer = null;
  var running = false;
  var inflight = false;
  var initialized = false;
  var lastSignature = '';
  var lastCursor = '';
  var lastEtag = '';
  var errCount = 0;
  var onChangeCb = null;
  var onStatusCb = null;
  var statusInfo = { enabled: false, state: 'idle', lastCheckedAt: null, lastEventAt: null };

  function resolveEventsUrl() {
    var cfg = window.APP_CONFIG || {};
    var raw = String(cfg.RELAY_URL || cfg.EVENTS_URL || '').trim();
    if (!raw) return '';
    if (/\/events(?:[?#]|$)/.test(raw)) return raw;
    return raw.replace(/\/+$/, '') + '/events';
  }

  function pollIntervalMs() {
    var cfg = window.APP_CONFIG || {};
    var n = Number(cfg.EVENTS_POLL_MS);
    if (!isFinite(n) || n <= 0) return DEFAULT_INTERVAL_MS;
    return Math.max(MIN_INTERVAL_MS, Math.min(300000, Math.round(n)));
  }

  function notifyStatus(patch) {
    if (patch) {
      Object.keys(patch).forEach(function (k) { statusInfo[k] = patch[k]; });
    }
    if (typeof onStatusCb === 'function') {
      try { onStatusCb(Object.assign({}, statusInfo)); } catch (e) {}
    }
  }

  // /events の多様なJSON形式から「変化判定シグネチャ」と「次回since用カーソル」を抽出
  function extractSignature(payload, etag) {
    var cursor = '';
    var list = null;
    if (Array.isArray(payload)) {
      list = payload;
    } else if (payload && typeof payload === 'object') {
      if (Array.isArray(payload.events)) list = payload.events;
      else if (Array.isArray(payload.items)) list = payload.items;
      else if (Array.isArray(payload.data)) list = payload.data;

      var cands = ['latest', 'cursor', 'next_cursor', 'last_id', 'latest_id', 'seq', 'version', 'rev', 'updated_at', 'ts'];
      for (var i = 0; i < cands.length; i++) {
        var v = payload[cands[i]];
        if (v !== undefined && v !== null && v !== '') {
          cursor = String(v);
          break;
        }
      }
    }

    var tailKey = '';
    if (list && list.length) {
      var last = list[list.length - 1];
      if (last && typeof last === 'object') {
        var lid = last.id || last.event_id || last.seq || last.cursor || last.at || last.ts || last.updated_at || '';
        if (!cursor && lid) cursor = String(lid);
        tailKey = String(lid || JSON.stringify(last).slice(0, 120));
      } else {
        tailKey = String(last);
      }
    }

    var sigParts = [];
    if (etag) sigParts.push('etag:' + etag);
    if (cursor) sigParts.push('cur:' + cursor);
    if (list) sigParts.push('len:' + list.length + '|tail:' + tailKey);
    if (!sigParts.length && payload != null) {
      try { sigParts.push('raw:' + JSON.stringify(payload).slice(0, 240)); } catch (e) {}
    }

    return {
      signature: sigParts.join('||'),
      cursor: cursor,
      eventCount: list ? list.length : 0,
      hasNewEvents: !!(list && list.length > 0)
    };
  }

  function scheduleNext() {
    if (!running) return;
    if (timer) { clearTimeout(timer); timer = null; }
    if (typeof document !== 'undefined' && document.hidden) return;
    var base = pollIntervalMs();
    var delay = errCount > 0 ? Math.min(MAX_BACKOFF_MS, base * Math.pow(2, Math.min(errCount, 3))) : base;
    timer = setTimeout(function () { pollNow(); }, delay);
  }

  function pollNow() {
    var baseUrl = resolveEventsUrl();
    if (!baseUrl) {
      notifyStatus({ enabled: false, state: 'disabled' });
      return Promise.resolve({ changed: false, disabled: true });
    }
    if (inflight) return Promise.resolve({ changed: false, skipped: true });
    inflight = true;

    var reqUrl = baseUrl;
    if (lastCursor) {
      reqUrl += (reqUrl.indexOf('?') >= 0 ? '&' : '?') + 'since=' + encodeURIComponent(lastCursor);
    }

    var headers = { 'Accept': 'application/json' };
    if (lastEtag) headers['If-None-Match'] = lastEtag;

    return fetch(reqUrl, {
      method: 'GET',
      headers: headers,
      credentials: 'omit',
      cache: 'no-store'
    }).then(function (res) {
      inflight = false;
      var now = Date.now();
      if (res.status === 304 || res.status === 204) {
        errCount = 0;
        initialized = true;
        notifyStatus({ enabled: true, state: 'live', lastCheckedAt: now });
        scheduleNext();
        return { changed: false, status: res.status };
      }
      if (!res.ok) {
        throw new Error('HTTP ' + res.status);
      }
      var etag = (res.headers && res.headers.get && res.headers.get('etag')) || '';
      return res.text().then(function (txt) {
        errCount = 0;
        var payload = null;
        if (txt && txt.trim()) {
          try { payload = JSON.parse(txt); } catch (e) { payload = txt.trim(); }
        }
        var info = extractSignature(payload, etag);
        if (etag) lastEtag = etag;
        var changed = false;

        if (!initialized) {
          initialized = true;
          lastSignature = info.signature;
          if (info.cursor) lastCursor = info.cursor;
        } else {
          if (info.signature && info.signature !== lastSignature) {
            changed = true;
            lastSignature = info.signature;
          } else if (lastCursor && info.hasNewEvents && info.cursor && info.cursor !== lastCursor) {
            changed = true;
          }
          if (info.cursor) lastCursor = info.cursor;
        }

        notifyStatus({
          enabled: true,
          state: 'live',
          lastCheckedAt: now,
          lastEventAt: changed ? now : statusInfo.lastEventAt
        });
        if (changed && typeof onChangeCb === 'function') {
          try { onChangeCb({ payload: payload, cursor: lastCursor, count: info.eventCount }); } catch (e) {}
        }
        scheduleNext();
        return { changed: changed, cursor: lastCursor, count: info.eventCount };
      });
    }).catch(function () {
      inflight = false;
      errCount++;
      notifyStatus({ enabled: true, state: 'retrying', lastCheckedAt: Date.now() });
      scheduleNext();
      return { changed: false, error: true };
    });
  }

  function onVisibilityChange() {
    if (!running) return;
    if (document.hidden) {
      if (timer) { clearTimeout(timer); timer = null; }
    } else {
      pollNow();
    }
  }

  function start(opts) {
    opts = opts || {};
    onChangeCb = opts.onChange || null;
    onStatusCb = opts.onStatus || null;
    var url = resolveEventsUrl();
    if (!url) {
      stop();
      notifyStatus({ enabled: false, state: 'disabled' });
      return false;
    }
    if (running) return true;
    running = true;
    initialized = false;
    lastSignature = '';
    lastCursor = '';
    lastEtag = '';
    errCount = 0;
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    notifyStatus({ enabled: true, state: 'live' });
    pollNow();
    return true;
  }

  function stop() {
    running = false;
    inflight = false;
    if (timer) { clearTimeout(timer); timer = null; }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    notifyStatus({ state: 'idle' });
  }

  // 送信直後などに短い間隔で数回だけ確認し、担当AIの着手を早く拾う
  var burstTimers = [];
  function burst() {
    burstTimers.forEach(clearTimeout);
    burstTimers = [600, 1500, 3000, 6000].map(function (ms) {
      return setTimeout(function () { if (running) pollNow(); }, ms);
    });
  }

  window.WorkEvents = {
    burst: burst,
    start: start,
    stop: stop,
    pollNow: pollNow,
    getStatus: function () { return Object.assign({}, statusInfo); },
    _extractSignature: extractSignature
  };
})();
