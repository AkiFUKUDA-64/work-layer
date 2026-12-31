// Cloudflare版の即時同期（WebSocket）。サーバーで状態が確定した瞬間に差分が届く。定期確認はしない。
// ・接続直後に全体像（snapshot）、以後は差分（patch、同時のものは batch）を受け取る。切れても再接続時の全体像で必ず追いつく
// ・鍵はURLに載せず、接続後の最初のメッセージで送る
// ・切断中だけ、保険として数秒ごとの読み直しを App 側へ頼む（onFallback）
(function () {
  var PING_MS = 25000;
  var PONG_WAIT_MS = 8000;
  var FALLBACK_MS = 5000;
  var BACKOFF_MS = [200, 500, 1000, 2000, 5000, 10000];

  var ws = null, running = false, live = false, tries = 0;
  var cb = {}, watch = null;
  var retryTimer = null, pingTimer = null, pongTimer = null, fallbackTimer = null;

  function wsUrl() {
    var u = new URL(window.WorkBackend.url(), location.href);
    u.protocol = u.protocol === 'http:' ? 'ws:' : 'wss:';
    return u.href.replace(/\/+$/, '') + '/ws';
  }

  function setLive(on) {
    live = on;
    if (cb.onStatus) cb.onStatus({ enabled: true, state: on ? 'live' : 'retrying' });
    clearInterval(fallbackTimer);
    fallbackTimer = null;
    if (!on && running) fallbackTimer = setInterval(function () { if (!document.hidden && cb.onFallback) cb.onFallback(); }, FALLBACK_MS);
  }

  function send(m) { if (ws && ws.readyState === 1) ws.send(typeof m === 'string' ? m : JSON.stringify(m)); }

  function dropSocket() {
    clearInterval(pingTimer);
    clearTimeout(pongTimer);
    var old = ws;
    ws = null;
    if (old) { old.onopen = old.onmessage = old.onclose = old.onerror = null; try { old.close(); } catch (e) {} }
  }

  function connect() {
    clearTimeout(retryTimer);
    dropSocket();
    if (!running) return;
    var s = window.Session.get();
    if (!s) return;
    var sock = ws = new WebSocket(wsUrl());
    sock.onopen = function () {
      send({ type: 'auth', key: s.key });
      if (watch) send(watch);
      pingTimer = setInterval(ping, PING_MS);
    };
    sock.onmessage = function (ev) {
      if (ev.data === 'pong') { clearTimeout(pongTimer); pongTimer = null; return; }
      var m;
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.type === 'snapshot') { tries = 0; setLive(true); }
      // 同時に確定した変化は1通にまとめて届く
      (m.type === 'batch' ? m.messages : [m]).forEach(function (x) { if (cb.onMessage) cb.onMessage(x); });
    };
    sock.onclose = function (ev) {
      if (ev.code === 4401) {
        stop();
        window.Session.clear();
        if (cb.onAuthLost) cb.onAuthLost();
        return;
      }
      reconnectLater();
    };
  }

  function reconnectLater() {
    dropSocket();
    if (!running) return;
    if (live || !fallbackTimer) setLive(false);
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connect, BACKOFF_MS[Math.min(tries++, BACKOFF_MS.length - 1)]);
  }

  // 応答が無ければ切れているとみなす（スリープ復帰や回線切替では close が届かないことがある）
  function ping() {
    if (!ws || ws.readyState !== 1 || pongTimer) return;
    send('ping');
    pongTimer = setTimeout(function () { pongTimer = null; tries = 0; reconnectLater(); }, PONG_WAIT_MS);
  }

  function wake() {
    if (!running || document.hidden) return;
    if (ws && ws.readyState === 1) ping();
    else { tries = 0; connect(); }
  }

  function start(callbacks) {
    cb = callbacks || {};
    if (running) return;
    running = true;
    tries = 0;
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);
    connect();
  }

  function stop() {
    running = false;
    live = false;
    clearTimeout(retryTimer);
    clearInterval(fallbackTimer);
    fallbackTimer = null;
    document.removeEventListener('visibilitychange', wake);
    window.removeEventListener('online', wake);
    dropSocket();
  }

  window.WorkLive = {
    start: start,
    stop: stop,
    isLive: function () { return live; },
    /** 開いている単位・依頼。以後の差分に、その詳細も同梱してもらう */
    watch: function (unitId, reqId) {
      watch = { type: 'watch', unit_id: unitId || '', request_id: reqId || '' };
      send(watch);
    }
  };
})();
