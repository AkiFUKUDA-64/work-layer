// 機械層稼働判定（管理APIの ops_view 互換ロジック）
// ・最終実行が予定間隔の2倍以内=動作中、2倍超〜4倍以内=遅れ、4倍超=停止
// ・実績データ ops_observed が30分超古い場合は「不明」（影運用中の ai_aggregate.json は使わない）
(function () {
  var DEFAULTS = { green_factor: 2, late_factor: 4, review_days: 30 };
  var OBSERVED_STALE_MIN = 30;
  var SRC_LABEL = { state_last_run: 'state', file_updated: 'ファイル更新', heartbeat: '動いた記録', state_direct: 'state' };

  function parseTime(s) {
    if (!s) return null;
    var str = String(s).trim().replace(' ', 'T');
    if (/^\d{4}-\d{2}-\d{2}$/.test(str)) str += 'T00:00:00';
    if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(str)) str += '+09:00';
    var t = Date.parse(str);
    return isNaN(t) ? null : t;
  }

  function agoText(ms) {
    var min = Math.floor(ms / 60000);
    if (min < 1) return 'たった今';
    if (min < 60) return min + '分前';
    if (min < 60 * 24) return Math.floor(min / 60) + '時間前';
    return Math.floor(min / 1440) + '日前';
  }

  function lastRun(item) {
    var o = item.observed;
    if (o && parseTime(o.last_run_at) != null) {
      return { t: parseTime(o.last_run_at), src: SRC_LABEL[o.source] || String(o.source || '実績') };
    }
    var hasState = (item.project.observe || []).some(function (x) { return x && x.type === 'state_last_run'; });
    if (hasState && item.state && parseTime(item.state.last_run) != null) {
      return { t: parseTime(item.state.last_run), src: 'state' };
    }
    return null;
  }

  function byInterval(last, interval, s, now) {
    if (!last) return 'none';
    if (!interval) return 'nointerval';
    var age = (now - last.t) / 60000;
    if (age <= interval * s.green_factor) return 'ok';
    if (age <= interval * s.late_factor) return 'late';
    return 'stale';
  }

  function judge(item, settings, now, obsGenMs) {
    var p = item.project, s = {}, o = item.observed || {};
    Object.keys(DEFAULTS).forEach(function (k) { s[k] = Number(settings && settings[k]) || DEFAULTS[k]; });
    var last = lastRun(item), interval = Number(p.expected_interval_min) || 0, fresh = null, pendingLate = false;
    var fromObs = p.id !== 'ops_observed' && o && parseTime(o.last_run_at) != null && obsGenMs != null;
    var refNow = fromObs ? Math.max(obsGenMs, last ? last.t : 0) : now;
    if (p.status === '廃止') fresh = 'retired';
    else if (p.status === '計画') fresh = 'planned';
    else if (p.status === '停止') fresh = 'stopped';
    else if (p.status !== '稼働') fresh = 'none';
    else if (p.kind === 'scheduled') fresh = byInterval(last, interval, s, refNow);
    else if (p.kind === 'event') {
      var w = interval ? byInterval(last, interval, s, refNow) : (last ? 'ok' : 'none');
      var maxPend = Number(p.max_pending_min) || 0, since = parseTime(o.pending_since);
      if (maxPend && since != null && (now - since) / 60000 > maxPend) pendingLate = true;
      if (w === 'ok' || w === 'nointerval') fresh = pendingLate ? 'late' : 'waiting';
      else fresh = w;
    }
    return { fresh: fresh, last: last, ng: o.ok === false, pendingLate: pendingLate };
  }

  function observedStatus(v, now) {
    var obs = v && v.observed;
    if (!obs) return { present: false, stale: false, ageMin: null, thresholdMin: OBSERVED_STALE_MIN, generatedAt: null, reason: '' };
    var s = v.settings || {};
    var greenFactor = Number(s.green_factor) || DEFAULTS.green_factor;
    var threshold = OBSERVED_STALE_MIN;
    var obsItem = (v.items || []).filter(function (it) { return it && it.project && it.project.id === 'ops_observed'; })[0];
    if (obsItem && Number(obsItem.project.expected_interval_min) > 0) {
      threshold = Math.max(30, Math.round(Number(obsItem.project.expected_interval_min) * greenFactor));
    }
    var g = parseTime(obs.generated_at);
    if (g == null) {
      return { present: true, stale: true, ageMin: null, thresholdMin: threshold, generatedAt: null, reason: '実績の作成時刻が不明' };
    }
    var ageMin = Math.max(0, Math.floor((now - g) / 60000));
    var stale = ageMin > threshold;
    return {
      present: true,
      stale: stale,
      ageMin: ageMin,
      thresholdMin: threshold,
      generatedAt: g,
      reason: stale ? ('最終作成 ' + agoText(now - g) + '・ops_observedが30分超古い') : ''
    };
  }

  window.WorkOps = { _judge: judge, _observedStatus: observedStatus, parseTime: parseTime, agoText: agoText };
})();
