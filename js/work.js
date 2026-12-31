// 作業層（複数AIへの指示・状態・承認・記憶共有を1画面で扱う2ペイン受信箱・v2）
// ・画面構成: ホーム（左: 状態別依頼一覧 / 右: 詳細）、グループ（6分野）、承認箱（統合表示）、記録（履歴＋2D記憶グラフ）
// ・スマホ下部4ボタンは「ホーム・グループ・承認箱・記録」。詳細は全画面シート表示。
// ・右ペインは「判断を求める一文 → 根拠3行まで → 承認/修正/却下」の順に固定し、判断不要なら次の一手を表示。
// ・承認箱は作業層ゲート＋既存ルール提案（変更前後比較＋送信前10秒取り消し）を表示。v78で削除したX投稿承認UIは復活させない（チャット承認が正）。
// ・反応速度向上: 楽観的更新（失敗時自動ロールバック）＋骨格ローディング＋詳細キャッシュ＆不要再読み込み削減＋/events 自動同期。
// ・機械層表示は既存 ops_view と WorkOps._judge / _observedStatus を流用（ai_aggregate.json は使わない）。
// ・AI投稿・外部文章は必ず esc() でデータとして表示し、HTML実行しない。
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var FIELDS = ['窓口', '学習', '生活', '機械層', '経済', '開発'];
  var FIELD_COLOR = {
    '窓口': '#007aff',
    '学習': '#0f8a78',
    '生活': '#d97706',
    '機械層': '#e03131',
    '経済': '#7c3aed',
    '開発': '#48484a'
  };
  var STATUS_ORDER = ['あなた待ち', '停止', '確認中', '作業中', '振り分け待ち', '完了'];
  var STATUS_CLS = {
    'あなた待ち': 'wk-st-wait',
    '停止': 'wk-st-stop',
    '確認中': 'wk-st-verify',
    '作業中': 'wk-st-work',
    '振り分け待ち': 'wk-st-route',
    '完了': 'wk-st-done',
    '稼働': 'wk-st-ok'
  };
  var GATE_LABEL = { deploy: '本番反映', delete: '削除', send: '外部送信', purchase: '購入' };
  var HOME_CACHE_KEY = 'worklayer_home_cache_v2';
  var HOME_FRESH_MS = 20000;
  var DETAIL_FRESH_MS = 15000;
  var RECORDS_FRESH_MS = 20000;
  var ruleUndoMs = 10000;

  var NAV_ICONS = {
    home: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg>',
    groups: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.8"/><rect x="14" y="3" width="7" height="7" rx="1.8"/><rect x="3" y="14" width="7" height="7" rx="1.8"/><rect x="14" y="14" width="7" height="7" rx="1.8"/></svg>',
    approvals: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>',
    records: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 14"/></svg>'
  };
  var REFRESH_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>';

  var state = {
    tab: 'home',            // home | groups | approvals | records
    home: null,             // wk_home
    homeLoadedAt: 0,
    ops: null,              // wk_bridge_ops -> ops_view
    opsConnected: false,
    inbox: null,            // wk_bridge_rules -> { rules }
    rulesConnected: false,
    selectedReqId: '',
    selectedUnitId: '',
    detail: null,           // wk_unit
    detailCache: {},        // unitId -> { data, at, reqId }
    detailLoading: false,
    mobileDetailOpen: false,
    composerOpen: false,
    records: null,          // wk_records
    graph: null,            // wk_graph
    recordsLoadedAt: 0,
    recordsLoading: false,
    recFilter: 'all',       // all | done | rejected | stopped | events
    pendingRules: [],       // [{ id, label, yes, until, timer }] 送信前取り消し待ちのルール提案
    ruleSendQueue: [],      // 猶予満了後に順次送信する FIFO キュー（連続判断で2件目以降を落とさない）
    ruleInflight: {},       // 送信中ルールID
    ruleSending: false,
    ruleBatchOk: [],        // 現バッチで成功したルール提案ラベル
    ruleBatchErr: [],       // 現バッチで失敗したルール提案メッセージ（後続成功で上書きしない）
    syncing: false,         // 裏同期・送信中フラグ（UIを止めない）
    actionQueue: [],        // 楽観的更新の順次送信FIFOキュー
    actionRunning: false,
    expandedGroups: {},     // 単位ごとにまとめた過去依頼の展開状態
    reconcileTimer: null,
    pendingRelayRefresh: false,
    deferredRender: false,
    liveSeq: 0,             // 即時同期で反映済みの通し番号（古い一括読込で上書きしないため）
    inflightJob: null,      // 送信中の操作
    recordsTimer: null,
    notice: null,           // { cls, text }
    loadErr: ''
  };
  var undoTick = null;
  var inflightAll = null;
  var inflightRecords = null;
  var detailReqSeq = 0;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function safeUrl(u) {
    return /^https:\/\//.test(String(u || '')) ? String(u) : '';
  }

  function cloneJson(v) {
    if (v == null) return v;
    try { return JSON.parse(JSON.stringify(v)); } catch (e) { return v; }
  }

  function fmtDt(iso) {
    if (!iso) return '—';
    var s = String(iso).replace('T', ' ');
    return s.length >= 16 ? s.slice(5, 16) : s;
  }

  function nowIsoLocal() {
    var d = new Date(Date.now() + 9 * 3600000);
    return d.toISOString().slice(0, 19) + '+09:00';
  }

  function isGateExpired(g) {
    if (!g) return false;
    if (g.status === '期限切れ') return true;
    var isExpirable = g.status === '待ち' || (g.status === '承認済み' && !g.used_at);
    if (!isExpirable) return false;
    if (g.expired === true) return true;
    var ms = Date.parse(String(g.expires_at || ''));
    return !isNaN(ms) && ms < Date.now();
  }

  function isMobile() {
    return window.innerWidth <= 860;
  }

  function setNotice(text, cls) {
    state.notice = text ? { text: text, cls: cls || 'ok' } : null;
  }

  var INPUT_IDS = ['wkSideInput', 'wkNewBody', 'wkDecComment', 'wkNewUnit', 'wkAssignSel'];

  function isTypingInForm() {
    var ae = document.activeElement;
    if (!ae || !ae.id) return false;
    return INPUT_IDS.indexOf(ae.id) >= 0;
  }

  function saveHomeCache(home) {
    try {
      if (home) sessionStorage.setItem(HOME_CACHE_KEY, JSON.stringify({ at: Date.now(), home: home }));
    } catch (e) {}
  }

  function restoreHomeCache() {
    try {
      var raw = sessionStorage.getItem(HOME_CACHE_KEY);
      if (!raw) return null;
      var o = JSON.parse(raw);
      if (o && o.home && typeof o.at === 'number' && (Date.now() - o.at) < 300000) {
        return o.home;
      }
    } catch (e) {}
    return null;
  }

  function clearCache() {
    state.home = null;
    state.homeLoadedAt = 0;
    state.detail = null;
    state.detailCache = {};
    state.records = null;
    state.graph = null;
    state.recordsLoadedAt = 0;
    state.liveSeq = 0;
    try { sessionStorage.removeItem(HOME_CACHE_KEY); } catch (e) {}
  }

  // ---------- 骨格ローディング HTML ----------
  function skeletonListHtml() {
    var out = '';
    for (var i = 0; i < 5; i++) {
      out += '<div class="wk-skel-row" aria-hidden="true">' +
        '<div class="wk-skel wk-skel-line" style="width:' + (42 + (i % 3) * 14) + '%;height:13px"></div>' +
        '<div class="wk-skel wk-skel-line" style="width:' + (88 - (i % 2) * 10) + '%"></div>' +
        '<div class="wk-skel wk-skel-line" style="width:54%;margin-bottom:0"></div>' +
      '</div>';
    }
    return '<div aria-busy="true" aria-label="依頼一覧を読み込み中">' + out + '</div>';
  }

  function skeletonDetailHtml() {
    return '<div aria-busy="true" aria-label="詳細を読み込み中">' +
      '<div class="wk-det-head">' +
        '<div class="wk-skel wk-skel-title" style="width:52%"></div>' +
        '<div class="wk-skel wk-skel-line" style="width:36%;margin-bottom:0"></div>' +
      '</div>' +
      '<div class="wk-skel wk-skel-box"></div>' +
      '<div class="wk-skel wk-skel-box" style="height:84px"></div>' +
      '<div class="wk-skel wk-skel-box" style="height:120px"></div>' +
    '</div>';
  }

  function skeletonGroupsHtml() {
    var cards = '';
    for (var i = 0; i < 6; i++) {
      cards += '<div class="wk-unit-card" style="pointer-events:none" aria-hidden="true">' +
        '<div class="wk-skel wk-skel-title" style="width:62%;height:15px"></div>' +
        '<div class="wk-skel wk-skel-line" style="width:45%"></div>' +
        '<div class="wk-skel wk-skel-line" style="width:82%;margin-bottom:0"></div>' +
      '</div>';
    }
    return '<div aria-busy="true" aria-label="グループを読み込み中"><div class="wk-unit-grid">' + cards + '</div></div>';
  }

  function skeletonApprovalsHtml() {
    return '<div aria-busy="true" aria-label="承認箱を読み込み中">' +
      '<div class="wk-skel wk-skel-box" style="height:130px"></div>' +
      '<div class="wk-skel wk-skel-box" style="height:110px"></div>' +
    '</div>';
  }

  function skeletonGraphHtml() {
    return '<div aria-busy="true" aria-label="記憶グラフを読み込み中">' +
      '<div class="wk-skel wk-skel-line" style="width:32%;margin-bottom:10px"></div>' +
      '<div class="wk-skel wk-skel-graph"></div>' +
    '</div>';
  }

  function skeletonRecordsHtml() {
    var out = '';
    for (var i = 0; i < 4; i++) {
      out += '<div class="wk-skel-row" aria-hidden="true">' +
        '<div class="wk-skel wk-skel-line" style="width:74%"></div>' +
        '<div class="wk-skel wk-skel-line" style="width:48%;margin-bottom:0"></div>' +
      '</div>';
    }
    return '<div aria-busy="true" aria-label="履歴を読み込み中">' + out + '</div>';
  }

  // ---------- 機械層判定（管理API連携 ops_view ＋ WorkOps._judge / _observedStatus） ----------
  function computeMachineSummary(opsView) {
    if (!opsView || !opsView.ledger) {
      return {
        status: 'unknown',
        label: state.opsConnected ? '不明' : '不明（管理API未連携）',
        stoppedCount: null,
        lateCount: 0,
        okCount: 0,
        reason: state.opsConnected ? 'ops_view未取得' : '管理API連携が未設定です'
      };
    }
    var now = Date.now();
    var L = window.WorkOps || window.Ledger;
    if (!L || !L._judge || !L._observedStatus) {
      return { status: 'unknown', label: '不明', stoppedCount: null, lateCount: 0, okCount: 0, reason: '判定関数なし' };
    }
    var obsSt = L._observedStatus(opsView, now);
    if (!obsSt.present || obsSt.stale) {
      return {
        status: 'unknown',
        label: '不明（実績30分超古）',
        stoppedCount: null,
        lateCount: 0,
        okCount: 0,
        reason: obsSt.reason || 'ops_observedが30分超古い'
      };
    }
    var stopped = 0, late = 0, ok = 0;
    (opsView.items || []).forEach(function (it) {
      if (!it || !it.project || it.project.status !== '稼働' || it.project.kind === 'manual') return;
      var j = L._judge(it, opsView.settings, now, obsSt.generatedAt);
      if (j.fresh === 'stale') stopped++;
      else if (j.fresh === 'late') late++;
      else if (j.fresh === 'ok' || j.fresh === 'waiting') ok++;
    });
    return {
      status: stopped > 0 ? 'stopped' : (late > 0 ? 'late' : 'ok'),
      label: stopped > 0 ? ('停止 ' + stopped + '件') : (late > 0 ? ('遅れ ' + late + '件') : '動作中'),
      stoppedCount: stopped,
      lateCount: late,
      okCount: ok,
      reason: ''
    };
  }

  // ---------- 既存ルール提案（v78で削除済みのX投稿承認UIは復活させない） ----------
  function legacyRules() {
    var ib = state.inbox;
    if (!ib || !Array.isArray(ib.rules)) return [];
    var wait = {};
    state.pendingRules.forEach(function (p) { wait[p.id] = true; });
    state.ruleSendQueue.forEach(function (p) { wait[p.id] = true; });
    Object.keys(state.ruleInflight).forEach(function (k) { if (state.ruleInflight[k]) wait[k] = true; });
    return ib.rules.filter(function (r) { return r && !wait[r.id]; });
  }

  function activePendingGates() {
    var gates = (state.home && state.home.pending_gates) || [];
    return gates.filter(function (g) {
      return g && g.status === '待ち' && !isGateExpired(g) && !g.tampered && g.integrity_ok !== false;
    });
  }

  function totalPendingApprovals() {
    return activePendingGates().length + legacyRules().length;
  }

  // ---------- ルール提案：送信前10秒取り消し＋順次送信FIFOキュー ----------
  function updateRuleBatchNotice(lastItem) {
    if (state.ruleBatchErr.length) {
      var okSuffix = state.ruleBatchOk.length ? ('（成功 ' + state.ruleBatchOk.length + '件）') : '';
      setNotice('ルール提案の処理に失敗しました' + okSuffix + ': ' + state.ruleBatchErr.join(' / '), 'error');
      return;
    }
    if (lastItem) {
      var base = (lastItem.yes ? 'ルール提案を承認してシートに書きました：' : 'ルール提案を却下しました：') + lastItem.label;
      if (state.ruleBatchOk.length > 1) base += '（計' + state.ruleBatchOk.length + '件完了）';
      setNotice(base, 'ok');
    }
  }

  function queueRuleDecision(rule, yes) {
    if (!state.pendingRules.length && !state.ruleSendQueue.length && !state.ruleSending) {
      state.ruleBatchOk = [];
      state.ruleBatchErr = [];
    }
    var label = (rule.tabName || 'ルール') + (yes ? ' に提案を書きます' : ' の提案を却下します');
    var item = {
      id: rule.id,
      yes: !!yes,
      label: label,
      until: Date.now() + ruleUndoMs
    };
    item.timer = setTimeout(function () { enqueueRuleSend(item); }, ruleUndoMs);
    state.pendingRules.push(item);
    startUndoTicker();
    render();
  }

  function enqueueRuleSend(item) {
    state.pendingRules = state.pendingRules.filter(function (p) { return p !== item; });
    if (!state.pendingRules.length) stopUndoTicker();
    state.ruleSendQueue.push(item);
    render();
    drainRuleSendQueue();
  }

  function drainRuleSendQueue() {
    if (state.ruleSending || !state.ruleSendQueue.length) return;
    var item = state.ruleSendQueue.shift();
    state.ruleSending = true;
    state.ruleInflight[item.id] = true;
    window.api('wk_bridge_rule_decide', { id: item.id, yes: item.yes }).then(function (r) {
      delete state.ruleInflight[item.id];
      state.ruleSending = false;
      if (!r || r.ok === false) {
        throw new Error((r && r.error) || 'ルール提案を処理できませんでした');
      }
      if (state.inbox && Array.isArray(state.inbox.rules)) {
        state.inbox.rules = state.inbox.rules.filter(function (x) { return x && x.id !== item.id; });
      }
      state.ruleBatchOk.push(item.label);
      updateRuleBatchNotice(item);
      if (state.ruleSendQueue.length) {
        render();
        drainRuleSendQueue();
      } else if (!state.pendingRules.length && state.ruleBatchErr.length === 0) {
        loadAll(true, { silent: true });
      } else {
        render();
      }
    }).catch(function (err) {
      delete state.ruleInflight[item.id];
      state.ruleSending = false;
      if (err && err.auth && window.App) { App.showLogin('ログインの期限が切れました。もう一度ログインしてください。'); return; }
      state.ruleBatchErr.push(item.label + '（' + ((err && err.message) || '不明なエラー') + '）');
      updateRuleBatchNotice(null);
      render();
      if (state.ruleSendQueue.length) drainRuleSendQueue();
    });
  }

  function undoLastRuleDecision() {
    var item = state.pendingRules.pop();
    if (!item) return;
    clearTimeout(item.timer);
    if (!state.pendingRules.length) stopUndoTicker();
    setNotice('送信を取り消しました：' + item.label, 'ok');
    render();
  }

  function startUndoTicker() {
    if (undoTick) return;
    undoTick = setInterval(function () {
      if (!state.pendingRules.length) { stopUndoTicker(); return; }
      var el = $('wkRuleUndoText');
      var last = state.pendingRules[state.pendingRules.length - 1];
      if (el && last) {
        var left = Math.max(0, Math.ceil((last.until - Date.now()) / 1000));
        el.textContent = last.label + '…' + left + '秒' +
          (state.pendingRules.length > 1 ? '（ほか' + (state.pendingRules.length - 1) + '件）' : '');
      }
    }, 500);
  }

  function stopUndoTicker() {
    if (undoTick) { clearInterval(undoTick); undoTick = null; }
  }

  function ruleUndoBarHtml() {
    if (!state.pendingRules.length) return '';
    var last = state.pendingRules[state.pendingRules.length - 1];
    var left = Math.max(0, Math.ceil((last.until - Date.now()) / 1000));
    return '<div class="wk-undo-bar" id="wkRuleUndoBar" role="status">' +
      '<span id="wkRuleUndoText">' + esc(last.label) + '…' + left + '秒' +
        (state.pendingRules.length > 1 ? '（ほか' + (state.pendingRules.length - 1) + '件）' : '') + '</span>' +
      '<button type="button" class="wk-btn wk-btn-secondary wk-btn-sm" id="wkRuleUndoBtn" style="background:rgba(255,255,255,0.18);color:#fff">取り消す</button>' +
    '</div>';
  }

  function ruleDiffTableHtml(r) {
    var before = Array.isArray(r.before) ? r.before : [];
    var after = Array.isArray(r.after) ? r.after : [];
    var n = Math.max(before.length, after.length);
    if (!n) return '';
    var cols = '';
    for (var j = 0; j < n; j++) {
      var b = before[j] == null ? '' : before[j];
      var a = after[j] == null ? '' : after[j];
      var ch = String(b) !== String(a);
      if (!r.row && !a) continue;
      cols += '<tr class="' + (ch ? 'ch' : '') + '"><th>' + String.fromCharCode(65 + j) + '</th>' +
        (r.row ? ('<td>' + esc(b) + '</td><td>' + (ch ? '→ ' : '') + esc(a) + '</td>') : ('<td>' + esc(a) + '</td>')) +
      '</tr>';
    }
    return '<table class="ib-rule wk-rule-diff"><tr><th>列</th>' +
      (r.row ? '<th>いま（提案時点）</th><th>変えたあと</th>' : '<th>足す行</th>') +
      '</tr>' + cols + '</table>';
  }

  // ---------- API 読込（キャッシュ・重複排除・静かな裏更新） ----------
  function loadAll(force, opts) {
    opts = opts || {};
    var silent = !!opts.silent;
    if (!force && state.home && (Date.now() - state.homeLoadedAt) < HOME_FRESH_MS) {
      return Promise.resolve(state.home);
    }
    if (!force && inflightAll) {
      return inflightAll;
    }

    state.loadErr = '';
    state.syncing = true;
    if (!silent) render();
    else updateSyncVisual();

    var pHome = window.api('wk_home', {}, { force: force === true });
    var pOps = window.api('wk_bridge_ops', {}, { force: force === true }).catch(function () { return { connected: false, ops: null }; });
    var pRules = window.api('wk_bridge_rules', {}, { force: force === true }).catch(function () { return { connected: false, rules: [] }; });

    var req = Promise.all([pHome, pOps, pRules]).then(function (res) {
      if (inflightAll === req) inflightAll = null;
      state.syncing = false;
      // 読込中に即時同期が先へ進んでいたら、古い一括読込の結果は捨てる
      if (!(state.home && Number(res[0].stream_seq) < state.liveSeq)) {
        state.home = res[0];
        reapplyPending('');
      }
      state.homeLoadedAt = Date.now();
      saveHomeCache(state.home);
      state.opsConnected = !!(res[1] && res[1].connected);
      state.ops = (res[1] && res[1].ops) || null;
      state.rulesConnected = !!(res[2] && res[2].connected);
      state.inbox = { rules: (res[2] && Array.isArray(res[2].rules)) ? res[2].rules : [] };

      var reqs = (state.home && state.home.requests) || [];
      if (state.selectedReqId) {
        var still = reqs.some(function (r) { return r.id === state.selectedReqId; });
        if (!still) state.selectedReqId = '';
      }
      if (!state.selectedReqId && !state.selectedUnitId && reqs.length && !isMobile()) {
        state.selectedReqId = reqs[0].id;
        state.selectedUnitId = reqs[0].unit_id;
      }

      if (silent) { renderKeepingInput(); updateSyncVisual(); }
      else render();

      if (state.selectedUnitId) {
        loadDetail(state.selectedUnitId, state.selectedReqId, {
          force: force === true,
          silent: silent || !!state.detailCache[state.selectedUnitId]
        });
      }
      if (state.tab === 'records' && (force || !state.records)) {
        loadRecordsAndGraph(force === true, { silent: silent });
      }
      return state.home;
    }, function (err) {
      if (inflightAll === req) inflightAll = null;
      state.syncing = false;
      if (err && err.auth && window.App) {
        App.showLogin('ログインの期限が切れました。もう一度ログインしてください。');
        return;
      }
      if (!silent || !state.home) {
        state.loadErr = '作業層を読み込めませんでした: ' + (err && err.message || '');
        render();
      } else {
        updateSyncVisual();
      }
    });

    inflightAll = req;
    return req;
  }

  function loadDetail(unitId, reqId, opts) {
    if (!unitId) return Promise.resolve();
    opts = opts || {};
    state.selectedUnitId = unitId;
    state.selectedReqId = reqId || '';
    if (window.WorkBackend.isWorker) window.WorkLive.watch(unitId, reqId);

    var cached = state.detailCache[unitId];
    var fresh = cached && (Date.now() - cached.at) < DETAIL_FRESH_MS;
    if (cached && cached.data) {
      state.detail = cached.data;
      state.detailLoading = false;
      if (!opts.silent) render();
      if (!opts.force && fresh) return Promise.resolve(cached.data);
    } else {
      // 同じ単位の詳細が出ているなら、読み直しが終わるまでそのまま見せる（骨組み表示に戻すと考え中表示が消える）
      state.detailLoading = !(state.detail && state.detail.unit && state.detail.unit.id === unitId);
      if (!opts.silent) render();
    }

    var seq = ++detailReqSeq;
    var liveSeqAtStart = state.liveSeq;
    return window.api('wk_unit', { unit_id: unitId, request_id: reqId || '' }).then(function (d) {
      if (state.liveSeq > liveSeqAtStart && state.detail && state.detail._live && state.detail.unit.id === unitId) return state.detail;
      state.detailCache[unitId] = { data: d, at: Date.now(), reqId: reqId || '' };
      if (state.selectedUnitId !== unitId) return d; // 読んでいる間に別の単位へ移った（送信した）
      state.detail = d;
      state.detailLoading = false;
      reapplyPending('');
      if (opts.silent) renderKeepingInput();
      else render();
      return d;
    }, function (err) {
      if (seq === detailReqSeq) state.detailLoading = false;
      if (err && err.auth && window.App) { App.showLogin('ログインの期限が切れました。もう一度ログインしてください。'); return; }
      if (!opts.silent || !cached) {
        setNotice('詳細を読み込めませんでした: ' + (err && err.message || ''), 'error');
        render();
      }
    });
  }

  function loadRecordsAndGraph(force, opts) {
    opts = opts || {};
    if (!force && state.records && state.graph && (Date.now() - state.recordsLoadedAt) < RECORDS_FRESH_MS) {
      return Promise.resolve();
    }
    if (!force && inflightRecords) return inflightRecords;

    state.recordsLoading = !state.records || !state.graph;
    if (state.recordsLoading && !opts.silent) render();

    var req = Promise.all([
      window.api('wk_records', {}, { force: force === true }),
      window.api('wk_graph', {}, { force: force === true })
    ]).then(function (res) {
      if (inflightRecords === req) inflightRecords = null;
      state.records = res[0];
      state.graph = res[1];
      state.recordsLoadedAt = Date.now();
      state.recordsLoading = false;
      if (state.tab === 'records') render();
    }, function (err) {
      if (inflightRecords === req) inflightRecords = null;
      state.recordsLoading = false;
      if (err && err.auth && window.App) { App.showLogin('ログインの期限が切れました。もう一度ログインしてください。'); return; }
      if (!opts.silent) {
        setNotice('記録・記憶グラフを読み込めませんでした: ' + (err && err.message || ''), 'error');
        render();
      }
    });
    inflightRecords = req;
    return req;
  }

  function updateSyncVisual() {
    var btn = $('wkReloadBtn');
    if (btn) {
      var ico = btn.querySelector('.wk-reload-ico');
      if (ico) ico.classList.toggle('wk-spin', !!state.syncing);
    }
  }

  // ---------- 画面描画：ヘッダ＆ナビ ----------
  function topBarHtml() {
    var apprCount = totalPendingApprovals();
    var mach = computeMachineSummary(state.ops);
    var gs = state.home && state.home.global_stop;
    var stoppedGlobal = !!(gs && gs.active);

    var machPillCls = mach.status === 'stopped' ? 'wk-pill-danger'
      : (mach.status === 'late' ? 'wk-pill-warn'
        : (mach.status === 'unknown' ? 'wk-pill-muted' : 'wk-pill-ok'));
    var machText = mach.stoppedCount === null ? ('機械: ' + mach.label) : ('停止中の機械: ' + mach.stoppedCount + '件');

    var h = '<div class="wk-topbar">';
    h += '<div class="wk-stats">';
    h += '<button type="button" class="wk-pill ' + (apprCount > 0 ? 'wk-pill-accent' : 'wk-pill-muted') + '" id="wkStatAppr">' +
      '<span class="wk-pill-dot" aria-hidden="true"></span>承認待ち <b>' + apprCount + '</b>件</button>';
    h += '<span class="wk-pill ' + machPillCls + '" id="wkStatMach" title="' + esc(mach.reason || mach.label) + '">' +
      '<span class="wk-pill-dot" aria-hidden="true"></span>' + esc(machText) + '</span>';
    h += '</div>';
    h += '<div class="wk-top-actions">';
    h += '<button type="button" class="wk-tbtn" id="wkReloadBtn" aria-label="最新の状態に更新">' +
      '<span class="wk-reload-ico' + (state.syncing ? ' wk-spin' : '') + '" aria-hidden="true">' + REFRESH_ICON + '</span>更新</button>';
    if (stoppedGlobal) {
      h += '<button type="button" class="wk-tbtn wk-tbtn-resume" id="wkGlobalResumeBtn">全体再開</button>';
    } else {
      h += '<button type="button" class="wk-tbtn wk-tbtn-stop" id="wkGlobalStopBtn">全停止</button>';
    }
    h += '</div></div>';

    if (stoppedGlobal) {
      h += '<div class="wk-stop-banner" id="wkGlobalStopBanner">';
      h += '<div><b>全体停止中</b>：' + esc(gs.reason || '理由なし') + '（' + esc(fmtDt(gs.at)) + '）<div class="wk-stop-sub">作業層の受け渡しのみ停止中です。課題同期などのタイマーは継続します。</div></div>';
      h += '<button type="button" class="wk-btn wk-btn-primary wk-btn-sm" id="wkBannerResumeBtn">全体を再開する</button>';
      h += '</div>';
    }
    if (state.notice) {
      h += '<div class="wk-notice ' + (state.notice.cls === 'error' ? 'wk-notice-err' : 'wk-notice-ok') + '" role="status">' + esc(state.notice.text) + '</div>';
    }
    if (state.loadErr) {
      h += '<div class="wk-notice wk-notice-err" role="alert">' + esc(state.loadErr) + '</div>';
    }
    h += ruleUndoBarHtml();
    return h;
  }

  function navHtml(cls) {
    var apprCount = totalPendingApprovals();
    var tabs = [
      { id: 'home', label: 'ホーム' },
      { id: 'groups', label: 'グループ' },
      { id: 'approvals', label: '承認箱', badge: apprCount },
      { id: 'records', label: '記録' }
    ];
    return '<nav class="' + cls + '" aria-label="作業層ナビ">' + tabs.map(function (t) {
      var on = state.tab === t.id ? ' on' : '';
      var ico = '<span class="wk-nav-ico" aria-hidden="true">' + (NAV_ICONS[t.id] || '') + '</span>';
      var b = t.badge ? '<span class="wk-nav-badge">' + t.badge + '</span>' : '';
      return '<button type="button" class="wk-nav-btn' + on + '" data-wktab="' + t.id + '">' + ico + '<span>' + esc(t.label) + '</span>' + b + '</button>';
    }).join('') + '</nav>';
  }

  // ---------- 画面描画：ホーム（2ペイン受信箱） ----------
  function composerHtml() {
    if (!state.composerOpen) return '';
    var units = (state.home && state.home.units) || [];
    var byField = {};
    FIELDS.forEach(function (f) { byField[f] = []; });
    units.forEach(function (u) {
      if (!byField[u.field]) byField[u.field] = [];
      byField[u.field].push(u);
    });
    var opts = FIELDS.map(function (f) {
      if (!byField[f] || !byField[f].length) return '';
      return '<optgroup label="' + esc(f) + '">' + byField[f].map(function (u) {
        var sel = u.id === state.selectedUnitId ? ' selected' : '';
        var solo = (u.assignees || []).length === 1 ? '（ソロ:' + u.assignees[0] + '）' : '（ムニン経由）';
        return '<option value="' + esc(u.id) + '"' + sel + '>' + esc(u.name + solo) + '</option>';
      }).join('') + '</optgroup>';
    }).join('');
    return '<div class="wk-composer" id="wkComposer">' +
      '<label class="wk-lbl" for="wkNewUnit">対象の単位</label>' +
      '<select id="wkNewUnit">' + opts + '</select>' +
      '<label class="wk-lbl" for="wkNewBody">指示・依頼内容</label>' +
      '<textarea id="wkNewBody" rows="3" placeholder="AIに頼む内容を入力してください"></textarea>' +
      '<div class="wk-row-end"><button type="button" class="wk-btn wk-btn-ghost wk-btn-sm" id="wkCompCancel">閉じる</button>' +
      '<button type="button" class="wk-btn wk-btn-primary wk-btn-sm" id="wkCompSend">依頼を送る</button></div></div>';
  }

  function reqRowHtml(r, olderCnt) {
    var active = r.id === state.selectedReqId ? ' active' : '';
    var optCls = r._optimistic ? ' is-optimistic' : '';
    var fCol = FIELD_COLOR[r.field] || '#6e6e73';
    var timeTxt = r._optimistic ? '送信中…' : (r._received ? '受領済み ✓' : fmtDt(r.updated_at));
    var h = '<button type="button" class="wk-req-row' + active + optCls + '" data-req="' + esc(r.id) + '" data-unit="' + esc(r.unit_id) + '">';
    h += '<div class="wk-req-top">' +
      '<span class="wk-fdot" style="background:' + fCol + '"></span>' +
      '<span class="wk-req-unit">' + esc(r.unit_name) + '</span>' +
      (olderCnt ? '<span class="wk-badge wk-grp-cnt">+' + olderCnt + '</span>' : '') +
      (r.stalled ? '<span class="wk-badge wk-st-stalled">停滞</span>' : '') +
      '<span class="wk-req-time' + (r._received ? ' is-received' : '') + '">' + esc(timeTxt) + '</span>' +
      '</div>';
    h += '<div class="wk-req-body">' + esc(r.body) + '</div>';
    h += '<div class="wk-req-meta">' + (isThinking(r) ? '<i class="wk-wait-dot"></i>' : '') +
      '担当: ' + esc(r.assignee || '—') + ' ・ 次: ' + esc(r.next_step || '—') + '</div>';
    return h + '</button>';
  }

  function requestListHtml() {
    var reqs = (state.home && state.home.requests) || [];
    var h = '<div class="wk-pane-left" id="wkLeftPane">';
    h += '<div class="wk-list-head"><span class="wk-list-title">依頼一覧（' + reqs.length + '件）</span>' +
      '<button type="button" class="wk-btn wk-btn-primary wk-btn-sm" id="wkOpenComp">＋ 新しい依頼</button></div>';
    h += composerHtml();

    if (!state.home) {
      h += skeletonListHtml();
      return h + '</div>';
    }
    if (!reqs.length) {
      h += '<div class="wk-empty muted">まだ依頼がありません。「＋ 新しい依頼」から始められます。</div>';
      return h + '</div>';
    }

    STATUS_ORDER.forEach(function (st) {
      var list = reqs.filter(function (r) { return r.status === st; });
      if (!list.length) return;
      h += '<div class="wk-sec-head"><span class="wk-badge ' + (STATUS_CLS[st] || '') + '">' + esc(st) + '</span><span class="wk-sec-cnt">' + list.length + '件</span></div>';
      var groups = [];
      var byUnit = {};
      list.slice().sort(function (a, b) {
        var ra = (a._optimistic || a._received) ? 1 : 0, rb = (b._optimistic || b._received) ? 1 : 0;
        if (ra !== rb) return rb - ra;
        return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
      }).forEach(function (r) {
        var k = r.unit_id || r.unit_name || r.id;
        if (!byUnit[k]) { byUnit[k] = []; groups.push(byUnit[k]); }
        byUnit[k].push(r);
      });
      groups.forEach(function (g) {
        h += reqRowHtml(g[0], g.length - 1);
        if (g.length > 1) {
          var gk = st + '|' + (g[0].unit_id || g[0].unit_name);
          var hasSel = g.some(function (r) { return r.id === state.selectedReqId; });
          var open = !!state.expandedGroups[gk] || hasSel;
          h += '<button type="button" class="wk-grp-toggle" data-grp="' + esc(gk) + '" aria-expanded="' + (open ? 'true' : 'false') + '">' +
            (open ? '過去の依頼を畳む' : '同じ単位の過去の依頼 ' + (g.length - 1) + '件を表示') + '</button>';
          if (open) h += '<div class="wk-grp-older">' + g.slice(1).map(function (r) { return reqRowHtml(r, 0); }).join('') + '</div>';
        }
      });
    });

    return h + '</div>';
  }

  function isGateTampered(g) {
    return !!(g && (g.tampered === true || g.integrity_ok === false));
  }

  function gateCardHtml(g, withComment) {
    var kindLbl = GATE_LABEL[g.kind] || g.kind;
    var expired = isGateExpired(g);
    var tampered = isGateTampered(g);
    var noContent = g.has_content === false;
    var boxCls = tampered ? 'wk-dec-stop' : (expired ? 'wk-dec-expired' : 'wk-dec-need');
    var h = '<div class="wk-decision-box ' + boxCls + ' wk-ap-item" data-gate-id="' + esc(g.id) + '">' +
      '<div class="wk-dec-prompt">' +
        (tampered ? '<span class="wk-badge wk-st-stop" style="margin-right:6px">改ざん検知・無効</span>' : '') +
        (!tampered && expired ? '<span class="wk-badge wk-st-stalled" style="margin-right:6px">期限切れ</span>' : '') +
        (noContent ? '<span class="wk-badge wk-st-stalled" style="margin-right:6px">中身なし</span>' : '') +
        '「' + esc(g.target) + '」の' + esc(kindLbl) + (tampered ? 'は改ざん検知のため無効です' : 'を承認しますか？') + '</div>' +
      '<ul class="wk-dec-reasons">' +
        '<li><b>何が変わるか：</b>' + esc(g.what_changes) + '</li>' +
        '<li><b>監査結果：</b>' + esc(g.audit_result) + '</li>' +
        '<li><b>戻し方：</b>' + esc(g.rollback) + '</li>' +
      '</ul>' +
      '<div class="wk-dec-meta">ID: ' + esc(g.id) + ' ・ hash: <code>' + esc(String(g.hash || '').slice(0, 12)) + '</code> ・ 期限: ' + esc(fmtDt(g.expires_at)) + (noContent ? ' ・ <b>中身未添付</b>' : '') + '</div>';
    if (tampered) {
      h += '<div class="wk-expired-note">' + esc(g.tamper_error || '内容変更を検知したため承認・実行できません。「再作業へ戻す」かAIからの再発行で再開してください。') + '</div>' +
        '<div class="wk-dec-btns"><button type="button" class="wk-btn wk-btn-secondary wk-btn-sm" data-reopen-rid="' + esc(g.request_id) + '">再作業へ戻す</button></div>';
    } else if (expired) {
      h += '<div class="wk-expired-note">有効期限（24時間）を過ぎたため承認できません。「再作業へ戻す」か、AIからの再発行で再開できます。</div>' +
        '<div class="wk-dec-btns"><button type="button" class="wk-btn wk-btn-secondary wk-btn-sm" data-reopen-rid="' + esc(g.request_id) + '">再作業へ戻す</button></div>';
    } else {
      if (withComment) {
        h += '<input type="text" id="wkDecComment" class="wk-input-sm" placeholder="修正・却下時のメモ（任意）" autocomplete="off">';
      }
      h += '<div class="wk-dec-btns">' +
        '<button type="button" class="wk-btn wk-btn-primary" data-decide="approve" data-aid="' + esc(g.id) + '" data-hash="' + esc(g.hash) + '">承認</button>' +
        '<button type="button" class="wk-btn wk-btn-warn" data-decide="revise" data-aid="' + esc(g.id) + '" data-hash="' + esc(g.hash) + '">修正</button>' +
        '<button type="button" class="wk-btn wk-btn-danger" data-decide="reject" data-aid="' + esc(g.id) + '" data-hash="' + esc(g.hash) + '">却下</button>' +
      '</div>';
    }
    return h + '</div>';
  }

  // 右ペインの固定トップ：判断が必要なら「判断を求める一文 → 根拠3行 → 承認/修正/却下」、不要なら「次の一手」
  function decisionBlockHtml(req, unit) {
    var gates = (req && req.gates) || [];
    var activePendingList = gates.filter(function (g) {
      return g && g.status === '待ち' && !isGateExpired(g) && !isGateTampered(g);
    });
    var pendingGate = activePendingList.length ? activePendingList[activePendingList.length - 1] : null;
    var approvedNonDeployList = gates.filter(function (g) {
      return g && g.status === '承認済み' && g.kind !== 'deploy' && !g.used_at && !isGateExpired(g) && !isGateTampered(g);
    });
    var approvedNonDeploy = approvedNonDeployList.length ? approvedNonDeployList[approvedNonDeployList.length - 1] : null;
    var tamperedActiveList = gates.filter(function (g) {
      return g && (g.status === '待ち' || (g.status === '承認済み' && !g.used_at)) && isGateTampered(g);
    });
    var tamperedActive = tamperedActiveList.length ? tamperedActiveList[tamperedActiveList.length - 1] : null;

    if (pendingGate) {
      return '<div id="wkDecisionBox">' + gateCardHtml(pendingGate, true) + '</div>';
    }

    if (approvedNonDeploy) {
      return '<div class="wk-decision-box wk-dec-need" id="wkDecisionBox">' +
        '<div class="wk-dec-prompt">承認済みの「' + esc(approvedNonDeploy.target) + '」（' + esc(GATE_LABEL[approvedNonDeploy.kind] || approvedNonDeploy.kind) + '）を実行しましたか？</div>' +
        '<ul class="wk-dec-reasons">' +
          '<li><b>何が変わるか：</b>' + esc(approvedNonDeploy.what_changes) + '</li>' +
          '<li><b>監査結果：</b>' + esc(approvedNonDeploy.audit_result) + '</li>' +
          '<li><b>戻し方：</b>' + esc(approvedNonDeploy.rollback) + '</li>' +
        '</ul>' +
        '<div class="wk-dec-btns">' +
          '<button type="button" class="wk-btn wk-btn-primary" id="wkDoneBtn" data-aid="' + esc(approvedNonDeploy.id) + '" data-rid="' + esc(req.id) + '" data-hash="' + esc(approvedNonDeploy.hash || '') + '">実行済みにする</button>' +
        '</div>' +
      '</div>';
    }

    if (tamperedActive) {
      return '<div class="wk-decision-box wk-dec-stop" id="wkDecisionBox">' +
        '<div class="wk-dec-prompt">' +
          '<span class="wk-badge wk-st-stop" style="margin-right:6px">改ざん検知・無効</span>' +
          '承認カード「' + esc(tamperedActive.target) + '」（' + esc(GATE_LABEL[tamperedActive.kind] || tamperedActive.kind) + '）は内容変更を検知したため停止しました</div>' +
        '<ul class="wk-dec-reasons">' +
          '<li><b>理由：</b>' + esc(tamperedActive.tamper_error || '承認後にカード項目または依頼本文が変更されました') + '</li>' +
          '<li><b>対象：</b>' + esc(tamperedActive.target) + '（ID: ' + esc(tamperedActive.id) + '）</li>' +
          '<li><b>再開方法：</b>「再作業へ戻す」を押すか、担当AI・フギンが承認カードを再発行してください。</li>' +
        '</ul>' +
        '<div class="wk-dec-btns">' +
          '<button type="button" class="wk-btn wk-btn-secondary" data-reopen-rid="' + esc(req.id) + '">再作業へ戻す</button>' +
        '</div>' +
      '</div>';
    }

    if (unit && (unit.status === '停止' || (req && req.status === '停止'))) {
      return '<div class="wk-decision-box wk-dec-stop" id="wkDecisionBox">' +
        '<div class="wk-dec-prompt">この単位は停止中です。原因を確認して再開しますか？</div>' +
        '<ul class="wk-dec-reasons">' +
          '<li><b>停止理由：</b>' + esc(unit.stop_reason || (req && req.next_step) || '理由なし') + '</li>' +
        '</ul>' +
        '<div class="wk-dec-btns">' +
          '<button type="button" class="wk-btn wk-btn-primary" id="wkUnitResumeBtn" data-uid="' + esc(unit.id) + '">この単位を再開する</button>' +
        '</div>' +
      '</div>';
    }

    if (req && req.status === 'あなた待ち') {
      var latestGate = gates.length ? gates[gates.length - 1] : null;
      var latestBad = !req.owner_confirm_waiting && latestGate &&
        (latestGate.status === '無効' || latestGate.status === '期限切れ' || isGateExpired(latestGate) || isGateTampered(latestGate));
      if (latestBad) {
        if (latestGate.status === '待ち') {
          return '<div id="wkDecisionBox">' + gateCardHtml(latestGate, true) + '</div>';
        }
        var isInv = latestGate.status === '無効' || isGateTampered(latestGate);
        return '<div class="wk-decision-box ' + (isInv ? 'wk-dec-stop' : 'wk-dec-expired') + '" id="wkDecisionBox">' +
          '<div class="wk-dec-prompt">' +
            '<span class="wk-badge ' + (isInv ? 'wk-st-stop' : 'wk-st-stalled') + '" style="margin-right:6px">' + (isInv ? '無効' : '期限切れ') + '</span>' +
            '承認カード「' + esc(latestGate.target) + '」は' + (isInv ? '内容変更検知等により無効になりました' : '有効期限切れです') + '。再作業へ戻しますか？</div>' +
          '<ul class="wk-dec-reasons">' +
            '<li><b>対象：</b>' + esc(latestGate.target) + '（' + esc(GATE_LABEL[latestGate.kind] || latestGate.kind) + '）</li>' +
            '<li><b>状態：</b>' + esc(latestGate.status) + '（ID: ' + esc(latestGate.id) + '）</li>' +
            '<li><b>再開方法：</b>「再作業へ戻す」を押すか、担当AI・フギンが承認カードを再発行してください。</li>' +
          '</ul>' +
          '<div class="wk-dec-btns">' +
            '<button type="button" class="wk-btn wk-btn-secondary" data-reopen-rid="' + esc(req.id) + '">再作業へ戻す</button>' +
          '</div>' +
        '</div>';
      }
      return '<div class="wk-decision-box wk-dec-need" id="wkDecisionBox">' +
        '<div class="wk-dec-prompt">検証合格したこの依頼を確認して完了にしますか？</div>' +
        '<ul class="wk-dec-reasons">' +
          '<li><b>確認内容・次の一手：</b>' + esc(req.next_step || '本人の確認待ち') + '</li>' +
          '<li><b>依頼内容：</b>' + esc(req.body) + '</li>' +
        '</ul>' +
        '<div class="wk-dec-btns">' +
          '<button type="button" class="wk-btn wk-btn-primary" id="wkOwnerConfirmDoneBtn" data-rid="' + esc(req.id) + '">確認して完了にする</button>' +
          '<button type="button" class="wk-btn wk-btn-secondary" data-reopen-rid="' + esc(req.id) + '">再作業へ戻す</button>' +
        '</div>' +
      '</div>';
    }

    var nextLine = req ? (req.next_step || '次の処理待ち') : '新しい依頼を入力してください';
    var h = '<div class="wk-decision-box wk-dec-next" id="wkDecisionBox">' +
      '<div class="wk-next-kicker">次の一手（判断不要）</div>' +
      '<div class="wk-next-main">' + esc(nextLine) + '</div>' +
      '<div class="wk-dec-meta">待っている相手: ' + esc(req ? req.waiting_for : 'なし') +
        (req && req.assignee ? (' ・ 担当: ' + esc(req.assignee)) : '') + '</div>';

    if (req && req.status === '振り分け待ち' && unit && unit.assignees && unit.assignees.length) {
      var cands = unit.assignees.slice();
      if (unit.id === 'u_stock' && cands.indexOf('Claude') < 0) cands.push('Claude');
      h += '<div class="wk-assign-row">' +
        '<select id="wkAssignSel">' + cands.map(function (a) { return '<option value="' + esc(a) + '">' + esc(seatName(a)) + '</option>'; }).join('') + '</select>' +
        '<button type="button" class="wk-btn wk-btn-secondary wk-btn-sm" id="wkAssignBtn" data-rid="' + esc(req.id) + '">代わり振り分け</button>' +
      '</div>';
    }
    return h + '</div>';
  }

  // ---------- 考え中表示（AIの番になっている依頼は、必ず「いま何を待っているか」と経過時間を出す） ----------
  var THINKING = { '作業中': 1, '確認中': 1, '振り分け待ち': 1 };

  // Claude席とClaude Code、Gemini席とAntigravityを取り違えないための表示名
  function seatName(a) {
    var s = ((state.home && state.home.ai_seats) || {})[a];
    return s ? s.label + (s.code_only ? '（コード制作専用）' : '') : a;
  }

  function isThinking(r) {
    var u = ((state.home && state.home.units) || []).filter(function (x) { return x.id === r.unit_id; })[0];
    var gs = state.home && state.home.global_stop;
    return !!THINKING[r.status] && !(gs && gs.active) && !(u && u.status === '停止');
  }

  function elapsedText(ms) {
    var s = Math.max(0, Math.floor(ms / 1000));
    if (s < 60) return s + '秒';
    if (s < 3600) return Math.floor(s / 60) + '分' + (s < 600 ? (s % 60) + '秒' : '');
    if (s < 86400) return Math.floor(s / 3600) + '時間' + Math.floor(s % 3600 / 60) + '分';
    return Math.floor(s / 86400) + '日';
  }

  function thinkingState(r) {
    if (r._optimistic) return { since: r.updated_at, text: '送信中', sub: '' };
    var who = r.assignee || r.waiting_for || '担当AI';
    var got = r.ai_received;
    var ev = r.last_event;
    // 本人の登録・承認以降にAIが残した最新の動きだけを「いまの様子」として出す
    var note = ev && ev.actor === who ? ev.what : '';
    if (window.WorkBackend.isWorker && !got) return { since: r.updated_at, text: who + 'へ受け渡し中', sub: '受領済み ✓（' + who + 'の受け取り待ち）' };
    var doing = r.status === '振り分け待ち' ? 'が担当を考え中' : (r.status === '確認中' ? 'が内容を確認中' : 'が考え中');
    return { since: got ? got.at : r.updated_at, text: who + doing, sub: note };
  }

  function thinkingHtml(req) {
    var r = req && ((state.home && state.home.requests) || []).filter(function (x) { return x.id === req.id; })[0];
    if (!r || !isThinking(r)) return '<div data-live="think"></div>';
    var t = thinkingState(r);
    return '<div data-live="think"><div class="wk-think" id="wkThinking" role="status" data-think-status="' + esc(r.status) + '">' +
      '<span class="wk-think-dots" aria-hidden="true"><i></i><i></i><i></i></span>' +
      '<div><b>' + esc(t.text) + '</b> <span class="muted small tabular" aria-hidden="true">経過 <span data-since="' + esc(t.since) + '">' + esc(elapsedText(Date.now() - Date.parse(t.since))) + '</span></span>' +
      (t.sub ? '<div class="muted small">' + esc(t.sub) + '</div>' : '') + '</div></div></div>';
  }

  setInterval(function () {
    document.querySelectorAll('[data-since]').forEach(function (el) {
      el.textContent = elapsedText(Date.now() - Date.parse(el.dataset.since));
    });
  }, 1000);

  function buildCopyPrompt(detail, req) {
    var u = detail.unit;
    var lines = [
      '【作業層 引き継ぎ】',
      '単位: ' + u.name + '（分野: ' + u.field + ' / 担当: ' + (u.assignees || []).join('・') + '）'
    ];
    if (req) {
      lines.push('依頼ID: ' + req.id + ' / 状態: ' + req.status);
      lines.push('依頼本文: ' + req.body);
      lines.push('次の一手: ' + (req.next_step || '—'));
    }
    if (detail.memories && detail.memories.length) {
      lines.push('', '関連記憶:');
      detail.memories.slice(0, 10).forEach(function (m) { lines.push(m.line || ('- [' + m.id + '] ' + m.summary)); });
    }
    return lines.join('\n');
  }

  function detailPaneHtml() {
    var h = '<div class="wk-pane-right' + (state.mobileDetailOpen ? ' mobile-open' : '') + '" id="wkRightPane">';
    if (isMobile() && state.mobileDetailOpen) {
      h += '<div class="wk-mob-bar"><button type="button" class="wk-btn wk-btn-ghost wk-btn-sm" id="wkCloseMobDetail">← 一覧へ</button><b>詳細</b></div>';
    }
    if (!state.selectedUnitId) {
      h += (!state.home ? skeletonDetailHtml() : '<div class="wk-empty muted">左の一覧から依頼またはグループを選んでください</div>') + '</div>';
      return h;
    }
    if (state.detailLoading || !state.detail || state.detail.unit.id !== state.selectedUnitId) {
      h += skeletonDetailHtml() + '</div>';
      return h;
    }

    var d = state.detail;
    var u = d.unit;
    var reqs = d.requests || [];
    var req = reqs.filter(function (r) { return r.id === state.selectedReqId; })[0] || reqs[0] || null;
    var fCol = FIELD_COLOR[u.field] || '#6e6e73';

    h += '<div class="wk-det-head" data-live="head">' +
      '<div class="wk-det-title-row">' +
        '<span class="wk-fchip" style="background:' + fCol + '">' + esc(u.field) + '</span>' +
        '<h3 class="wk-det-title">' + esc(u.name) + '</h3>' +
        '<span class="wk-badge ' + (STATUS_CLS[req ? req.status : u.status] || '') + '">' + esc(req ? req.status : u.status) + '</span>' +
        (req && req.stalled ? '<span class="wk-badge wk-st-stalled">停滞</span>' : '') +
      '</div>' +
      '<div class="wk-det-sub">担当: ' + esc((u.assignees || []).map(seatName).join('・')) + (req ? (' ・ 依頼: ' + esc(req.id)) : '') + '</div>' +
    '</div>';

    h += '<div data-live="decision">' + decisionBlockHtml(req, u) + '</div>';

    if (req) {
      h += '<div class="wk-box"><div class="wk-box-title">依頼内容</div><div class="wk-pre">' + esc(req.body) + '</div></div>';
    }

    h += '<div class="wk-box"><div class="wk-box-title">やり取り・出来事</div><div data-live="chat">';
    if (!d.events || !d.events.length) {
      h += '<div class="muted small">まだやり取りはありません</div>';
    } else {
      h += '<div class="wk-chat">' + d.events.map(function (ev) {
        var mine = ev.actor === '本人' ? ' mine' : '';
        return '<div class="wk-msg' + mine + '">' +
          '<div class="wk-msg-head"><b>' + esc(ev.actor) + '</b><span>' + esc(fmtDt(ev.at)) + '</span></div>' +
          '<div class="wk-msg-body">' + esc(ev.what) + '</div>' +
        '</div>';
      }).join('') + '</div>';
    }
    h += '</div>' + thinkingHtml(req) + '</div>';

    h += '<div class="wk-box"><div class="wk-box-title">この単位へ指示を送る</div>' +
      '<textarea id="wkSideInput" rows="2" placeholder="' + esc(u.name) + 'への指示を入力…"></textarea>' +
      '<div class="wk-row-between">' +
        (u.status !== '停止' ? '<button type="button" class="wk-btn wk-btn-ghost wk-btn-sm wk-txt-danger" id="wkUnitStopBtn" data-uid="' + esc(u.id) + '">この単位を停止</button>' : '<span></span>') +
        '<button type="button" class="wk-btn wk-btn-primary wk-btn-sm" id="wkSideSend" data-uid="' + esc(u.id) + '">送信</button>' +
      '</div></div>';

    h += '<div class="wk-box"><div class="wk-box-title">関連記憶（最大10行）</div>';
    if (!d.memories || !d.memories.length) {
      h += '<div class="muted small">この単位の共有記憶はまだ登録されていません</div>';
    } else {
      h += '<ul class="wk-mem-list">' + d.memories.map(function (m) {
        return '<li><span class="wk-mem-id">' + esc(m.id) + '</span> ' + esc(m.summary) + ' <span class="muted">(' + esc(m.updated) + ')</span></li>';
      }).join('') + '</ul>';
    }
    h += '</div>';

    var pUrl = safeUrl(d.progress_url);
    h += '<div class="wk-box"><div class="wk-box-title">' + (window.WorkBackend.isWorker ? '進捗（台帳から自動生成）' : '進捗ファイル（Drive正本）') + '</div>';
    if (window.WorkBackend.isWorker) {
      // 進捗本文は下の折りたたみに出す（Drive は使わない）
    } else if (pUrl) {
      h += '<a class="wk-link" href="' + esc(pUrl) + '" target="_blank" rel="noopener noreferrer">AI管理/作業層/進捗/' + esc(u.id) + '.md を開く ↗</a>';
    } else {
      h += '<div class="muted small">進捗ファイルURL未生成</div>';
    }
    if (d.progress_md) {
      h += '<details class="wk-fold"><summary>進捗ファイルの中身を見る</summary><pre class="wk-md-pre">' + esc(d.progress_md) + '</pre></details>';
    }
    h += '</div>';

    var promptText = buildCopyPrompt(d, req);
    h += '<details class="wk-box wk-copy-fold"><summary class="wk-box-title">日常Gemini・Claude向け「コピーして開く」</summary>' +
      '<div class="muted small" style="margin:6px 0">文脈と関連記憶をクリップボードにコピーして日常チャットを開きます。</div>' +
      '<pre class="wk-md-pre" id="wkCopyPreview">' + esc(promptText) + '</pre>' +
      '<div class="wk-copy-btns">' +
        '<button type="button" class="wk-btn wk-btn-secondary wk-btn-sm" id="wkCopyOnly">プロンプトをコピー</button>' +
        '<button type="button" class="wk-btn wk-btn-secondary wk-btn-sm" id="wkCopyGemini">コピーしてGeminiを開く</button>' +
        '<button type="button" class="wk-btn wk-btn-secondary wk-btn-sm" id="wkCopyClaude">コピーしてClaudeを開く</button>' +
      '</div></details>';

    return h + '</div>';
  }

  function homeViewHtml() {
    return '<div class="wk-split" id="wkHomeSplit">' + requestListHtml() + detailPaneHtml() + '</div>';
  }

  // ---------- 画面描画：グループ一覧（6分野） ----------
  function groupsViewHtml() {
    var units = (state.home && state.home.units) || [];
    var h = '<div class="wk-groups-wrap" id="wkGroupsView">';
    if (!state.home) {
      h += skeletonGroupsHtml() + '</div>';
      return h;
    }
    if (!units.length) {
      h += '<div class="wk-empty muted">単位が登録されていません</div></div>';
      return h;
    }
    FIELDS.forEach(function (field) {
      var list = units.filter(function (u) { return u.field === field; });
      if (!list.length) return;
      var col = FIELD_COLOR[field] || '#48484a';
      h += '<section class="wk-field-sec">';
      h += '<h3 class="wk-field-h"><span class="wk-fdot" style="background:' + col + '"></span>' + esc(field) + ' <span class="muted small tabular">(' + list.length + ')</span></h3>';
      h += '<div class="wk-unit-grid">';
      list.forEach(function (u) {
        var stCls = STATUS_CLS[u.display_status] || 'wk-st-ok';
        var solo = (u.assignees || []).length === 1;
        h += '<button type="button" class="wk-unit-card" data-open-unit="' + esc(u.id) + '">' +
          '<div class="wk-uc-top">' +
            '<span class="wk-uc-name">' + esc(u.name) + '</span>' +
            '<span class="wk-badge ' + stCls + '">' + esc(u.display_status) + '</span>' +
          '</div>' +
          '<div class="wk-uc-ais">' + (u.assignees || []).map(function (a) {
            return '<span class="wk-ai-chip">' + esc(seatName(a)) + '</span>';
          }).join('') + (solo ? '<span class="wk-solo-tag">ソロ</span>' : '') + '</div>' +
          '<div class="wk-uc-line">' + esc(u.latest_line || '待機中') + '</div>' +
        '</button>';
      });
      h += '</div></section>';
    });
    h += '</div>';
    if (state.mobileDetailOpen) {
      h += '<div class="wk-overlay-wrap">' + detailPaneHtml() + '</div>';
    }
    return h;
  }

  // ---------- 画面描画：承認箱（作業層ゲート＋既存ルール提案。X投稿承認はv78方針維持で非表示） ----------
  function approvalsViewHtml() {
    if (!state.home) {
      return '<div class="wk-approvals" id="wkApprovalsView"><section class="wk-card">' + skeletonApprovalsHtml() + '</section></div>';
    }
    var allPending = (state.home && state.home.pending_gates) || [];
    var activeCount = activePendingGates().length;
    var waitDone = (state.home && state.home.approved_waiting_done) || [];
    var rules = legacyRules();

    var h = '<div class="wk-approvals" id="wkApprovalsView">';

    h += '<section class="wk-card"><h3 class="wk-card-h">作業層の承認ゲート <span class="wk-sec-cnt">' + activeCount + '件</span></h3>';
    if (!allPending.length) {
      h += '<div class="muted small">待ち状態の承認カードはありません</div>';
    } else {
      allPending.forEach(function (g) {
        h += gateCardHtml(g, false);
      });
    }
    if (waitDone.length) {
      h += '<div class="wk-sub-h">承認済み・本人実行待ち（' + waitDone.length + '件）</div>';
      waitDone.forEach(function (g) {
        var tampered = isGateTampered(g);
        var expired = isGateExpired(g);
        if (tampered) {
          h += '<div class="wk-ap-row"><div><span class="wk-badge wk-st-stop" style="margin-right:6px">改ざん検知・無効</span><b>' + esc(g.kind_label) + '：' + esc(g.target) + '</b><div class="muted small">' + esc(g.tamper_error || '承認後に内容が変更されたため完了できません') + '</div></div>' +
            '<button type="button" class="wk-btn wk-btn-secondary wk-btn-sm" data-reopen-rid="' + esc(g.request_id) + '">再作業へ戻す</button></div>';
        } else if (expired) {
          h += '<div class="wk-ap-row"><div><span class="wk-badge wk-st-stalled" style="margin-right:6px">期限切れ</span><b>' + esc(g.kind_label) + '：' + esc(g.target) + '</b><div class="muted small">有効期限（24時間）超過のため完了できません</div></div>' +
            '<button type="button" class="wk-btn wk-btn-secondary wk-btn-sm" data-reopen-rid="' + esc(g.request_id) + '">再作業へ戻す</button></div>';
        } else {
          h += '<div class="wk-ap-row"><div><b>' + esc(g.kind_label) + '：' + esc(g.target) + '</b><div class="muted small">' + esc(g.what_changes) + '</div></div>' +
            '<button type="button" class="wk-btn wk-btn-primary wk-btn-sm" data-done-aid="' + esc(g.id) + '" data-done-rid="' + esc(g.request_id) + '" data-done-hash="' + esc(g.hash || '') + '">済みにする</button></div>';
        }
      });
    }
    h += '</section>';

    h += '<section class="wk-card"><h3 class="wk-card-h">管理連携：ルール提案承認 <span class="wk-sec-cnt">' + rules.length + '件</span></h3>';
    if (!state.rulesConnected) {
      h += '<div class="muted small">管理API未連携のためルール提案は未取得です（作業層の承認ゲートは単体で動作します）</div>';
    } else if (!rules.length) {
      h += '<div class="muted small">承認待ちのルール変更提案はありません</div>';
    } else {
      rules.forEach(function (r) {
        h += '<div class="wk-legacy-card" data-rule-id="' + esc(r.id) + '">' +
          '<div class="wk-dec-prompt">' + esc(r.tabName || 'ルール') + (r.row ? (' ' + esc(r.row) + '行目を変更') : ' に行を追加') + '</div>' +
          ruleDiffTableHtml(r) +
          '<div class="wk-rule-reason"><b>理由：</b>' + esc(r.reason || '—') + '</div>' +
          '<div class="muted small">提案元: ' + esc(r.source || '不明') + (r.count > 1 ? ('（同じ提案 ' + esc(r.count) + '回）') : '') + ' ・ ' + esc(fmtDt(r.at)) + '</div>' +
          '<div class="wk-dec-btns">' +
            '<button type="button" class="wk-btn wk-btn-primary wk-btn-sm" data-rp-id="' + esc(r.id) + '" data-rp-yes="1">承認して書く（10秒猶予）</button>' +
            '<button type="button" class="wk-btn wk-btn-danger wk-btn-sm" data-rp-id="' + esc(r.id) + '" data-rp-yes="0">却下（10秒猶予）</button>' +
          '</div></div>';
      });
    }
    h += '<div class="muted small" style="margin-top:8px">※ 懸賞のX投稿承認はチャット承認が正本（v78方針維持）のため、この画面には表示しません。</div>';
    h += '</section></div>';
    return h;
  }

  // ---------- 画面描画：2D記憶グラフ ＋ 記録 ----------
  // 大きい点＝サイドチャット（単位）、小さい点＝記憶。つながりのあるものだけを出す
  function memoryGraphHtml(g) {
    if (!g) return skeletonGraphHtml();
    var W = 640, H = 360, cx = W / 2, cy = H / 2;
    var edges = g.chat_edges || [], mems = g.memories || [], names = {};
    (g.chats || []).forEach(function (c) { names[c.id] = c.name; });
    var chats = (g.chats || []).filter(function (c) {
      return c.written || c.used.length || edges.some(function (e) { return e.a === c.id || e.b === c.id; });
    });
    var chatPos = {}, memPos = {};
    chats.forEach(function (c, i) {
      var ang = (Math.PI * 2 * i / Math.max(1, chats.length)) - Math.PI / 2;
      chatPos[c.id] = { x: cx + Math.cos(ang) * 215, y: cy + Math.sin(ang) * 130 };
    });
    mems.forEach(function (m, i) {
      var ang = (Math.PI * 2 * i / Math.max(1, mems.length)) - Math.PI / 4, rad = mems.length === 1 ? 0 : 62;
      memPos[m.id] = { x: cx + Math.cos(ang) * rad, y: cy + Math.sin(ang) * rad };
    });
    var line = function (p, q, attrs) {
      return '<line x1="' + p.x.toFixed(1) + '" y1="' + p.y.toFixed(1) + '" x2="' + q.x.toFixed(1) + '" y2="' + q.y.toFixed(1) + '" ' + attrs + ' />';
    };

    var svg = '<svg class="wk-svg" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="サイドチャットどうしの記憶共有グラフ">';
    edges.forEach(function (e) {
      var p = chatPos[e.a], q = chatPos[e.b];
      if (!p || !q) return;
      svg += line(p, q, e.measured
        ? 'stroke="#007aff" stroke-width="' + (1.8 + Math.min(1, e.strength || 0) * 6.2).toFixed(1) + '" stroke-linecap="round" stroke-opacity="0.82"'
        : 'stroke="#aeb2ba" stroke-width="1.25" stroke-dasharray="4 4"');
      if (e.measured) svg += '<text x="' + ((p.x + q.x) / 2).toFixed(1) + '" y="' + ((p.y + q.y) / 2 - 5).toFixed(1) + '" text-anchor="middle" font-size="11" fill="#0055b3" font-weight="700">' + esc(e.label) + '</text>';
    });
    mems.forEach(function (m) {
      (m.used_in || []).forEach(function (c) { if (chatPos[c]) svg += line(chatPos[c], memPos[m.id], 'stroke="#d1d1d6" stroke-width="1"'); });
      if (chatPos[m.unit_id] && (m.used_in || []).indexOf(m.unit_id) < 0) svg += line(chatPos[m.unit_id], memPos[m.id], 'stroke="#d1d1d6" stroke-width="1" stroke-dasharray="2 3"');
    });
    mems.forEach(function (m) {
      var p = memPos[m.id], n = (m.used_in || []).length, r = 6.5 + Math.min(5, n) * 2.4;
      svg += '<g' + (m.past ? ' opacity="0.45"' : '') + '><circle cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="' + r.toFixed(1) + '" fill="' + (FIELD_COLOR[m.field] || '#6e6e73') + '" stroke="#fff" stroke-width="2">' +
        '<title>' + esc(m.id + ' (' + m.field + ') ' + m.summary + ' / 使ったサイドチャット:' + n + (m.past ? ' / 過去の記憶' : '')) + '</title></circle>' +
        '<text x="' + p.x.toFixed(1) + '" y="' + (p.y + r + 12).toFixed(1) + '" text-anchor="middle" font-size="10" fill="#48484a" font-weight="600">' + esc(m.id) + '</text></g>';
    });
    chats.forEach(function (c) {
      var p = chatPos[c.id];
      svg += '<g><circle cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="11" fill="#1d1d1f" stroke="#fff" stroke-width="2.2">' +
        '<title>' + esc(c.name + ' / 書いた記憶:' + c.written + ' / 使った記憶:' + c.used.length) + '</title></circle>' +
        '<text x="' + p.x.toFixed(1) + '" y="' + (p.y < cy ? p.y - 17 : p.y + 25).toFixed(1) + '" text-anchor="middle" font-size="11" fill="#1d1d1f" font-weight="700">' + esc(c.name.length > 10 ? c.name.slice(0, 9) + '…' : c.name) + '</text></g>';
    });
    svg += '</svg>';

    var legend = '<div class="wk-legend">' +
      '<span><b>大きい点</b>＝サイドチャット</span><span><b>小さい点</b>＝記憶（大きさ＝使ったサイドチャットの数）</span>' +
      '<span><b>実線</b>＝強さS</span><span><b>点線</b>＝片方で書いた記憶をもう片方が使った組</span>' +
      FIELDS.map(function (f) { return '<span><i class="wk-fdot" style="background:' + FIELD_COLOR[f] + '"></i>' + esc(f) + '</span>'; }).join('') +
    '</div>';
    var rows = edges.slice().sort(function (x, y) { return (y.strength || 0) - (x.strength || 0); }).slice(0, 12).map(function (e) {
      return '<tr><td>' + esc((names[e.a] || e.a) + ' × ' + (names[e.b] || e.b)) + '</td><td>' + (e.measured ? '<b>' + esc(e.label) + '</b>' : '<span class="muted">' + esc(e.label) + '</span>') + '</td></tr>';
    }).join('');
    return '<div class="wk-graph-status">' + esc(g.summary_label || (g.measured ? '計測済み' : '未計測')) + '</div>' +
      '<div class="wk-svg-wrap">' + svg + '</div>' + legend +
      (rows ? '<table class="wk-table"><thead><tr><th>サイドチャットの組</th><th>共有の強さ S</th></tr></thead><tbody>' + rows + '</tbody></table>' : '');
  }

  function recordsViewHtml() {
    var rec = state.records;
    var h = '<div class="wk-records" id="wkRecordsView">';
    h += '<section class="wk-card"><h3 class="wk-card-h">サイドチャットどうしの記憶共有</h3>' + memoryGraphHtml(state.graph) + '</section>';

    h += '<section class="wk-card"><h3 class="wk-card-h">履歴（完了・却下・停止）</h3>';
    var filters = [
      { id: 'all', label: 'すべて' },
      { id: 'done', label: '完了' },
      { id: 'rejected', label: '却下' },
      { id: 'stopped', label: '停止' },
      { id: 'events', label: '出来事' }
    ];
    h += '<div class="wk-filter-row">' + filters.map(function (f) {
      return '<button type="button" class="wk-fbtn' + (state.recFilter === f.id ? ' on' : '') + '" data-recf="' + f.id + '">' + esc(f.label) + '</button>';
    }).join('') + '</div>';

    if (!rec) {
      h += skeletonRecordsHtml();
    } else if (state.recFilter === 'events') {
      var evs = rec.events || [];
      h += evs.length ? ('<ul class="wk-hist-list">' + evs.map(function (e) {
        return '<li><span class="muted small tabular">' + esc(fmtDt(e.at)) + '</span> <b>' + esc(e.actor) + '</b> [' + esc(e.unit_id) + '] ' + esc(e.what) + '</li>';
      }).join('') + '</ul>') : '<div class="muted small">出来事はまだありません</div>';
    } else {
      var items = [];
      (rec.requests || []).forEach(function (r) {
        if (state.recFilter === 'done' && r.status !== '完了') return;
        if (state.recFilter === 'stopped' && r.status !== '停止') return;
        if (state.recFilter === 'rejected') return;
        items.push({ at: r.updated_at, badge: r.status, cls: STATUS_CLS[r.status] || '', title: r.unit_name + '：' + r.body, sub: r.next_step });
      });
      (rec.approvals || []).forEach(function (a) {
        if (state.recFilter === 'done' && a.status !== '使用済み') return;
        if (state.recFilter === 'rejected' && a.status !== '却下') return;
        if (state.recFilter === 'stopped' && a.status !== '無効') return;
        items.push({ at: a.used_at || a.expires_at, badge: a.status, cls: a.status === '却下' || a.status === '無効' ? 'wk-st-stop' : 'wk-st-done', title: (GATE_LABEL[a.kind] || a.kind) + '：' + a.target, sub: a.what_changes });
      });
      h += items.length ? ('<ul class="wk-hist-list">' + items.map(function (it) {
        return '<li><span class="wk-badge ' + it.cls + '">' + esc(it.badge) + '</span> <b>' + esc(it.title) + '</b> <span class="muted small tabular">' + esc(fmtDt(it.at)) + '</span>' +
          (it.sub ? '<div class="muted small">' + esc(it.sub) + '</div>' : '') + '</li>';
      }).join('') + '</ul>') : '<div class="muted small">該当する履歴はありません</div>';
    }
    h += '</section>' + timingsHtml() + '</div>';
    return h;
  }

  // ---------- 全体描画（スクロール位置維持）＆イベント結線 ----------
  // ボタンを押している最中に裏の更新で描き直すと、押した先が消えて操作が無効になる。指を離すまで待つ
  var pressing = false, renderAfterPress = false;
  document.addEventListener('pointerdown', function () { pressing = true; }, true);
  function released() {
    setTimeout(function () {
      pressing = false;
      if (renderAfterPress) { renderAfterPress = false; renderKeepingInput(); }
    }, 0);
  }
  document.addEventListener('pointerup', released, true);
  document.addEventListener('pointercancel', released, true);

  // 書きかけの文章は、描画し直しても消さない（同じ単位・同じ承認カードの欄だけ戻す）
  function draftContext(id) {
    if (id === 'wkSideInput') return state.selectedUnitId;
    if (id === 'wkDecComment') { var b = document.querySelector('#wkDecisionBox [data-gate-id]'); return b ? b.dataset.gateId : ''; }
    if (id === 'wkAssignSel') return $('wkAssignBtn') ? $('wkAssignBtn').dataset.rid : '';
    return '';
  }
  function captureDrafts() {
    return INPUT_IDS.filter(function (id) { return $(id) && $(id).value; }).map(function (id) {
      var el = $(id);
      return { id: id, ctx: el.dataset.ctx || '', value: el.value };
    });
  }
  function restoreDrafts(drafts) {
    INPUT_IDS.forEach(function (id) { if ($(id)) $(id).dataset.ctx = draftContext(id); });
    drafts.forEach(function (d) { var el = $(d.id); if (el && (el.dataset.ctx || '') === d.ctx) el.value = d.value; });
  }

  // 裏からの更新用。入力中の欄だけ残し、それ以外の場所はその場で最新にする
  var LIVE_REGIONS = ['.wk-topbar', '.wk-nav-top', '.wk-nav-bottom', '#wkLeftPane', '[data-live="head"]', '[data-live="decision"]', '[data-live="chat"]', '[data-live="think"]'];
  function renderKeepingInput() {
    var root = $('workPage');
    if (!root) return;
    if (pressing) { renderAfterPress = true; return; }
    if (!isTypingInForm()) { render(); return; }
    var next = document.createElement('div');
    next.innerHTML = pageHtml();
    LIVE_REGIONS.forEach(function (sel) {
      var a = root.querySelector(sel), b = next.querySelector(sel);
      if (!a || !b || a.contains(document.activeElement)) return;
      var top = a.scrollTop;
      a.replaceWith(b);
      if (top) b.scrollTop = top;
    });
    state.deferredRender = true; // 残りは入力欄から離れたときに描き直す
    bindEvents(root);
  }

  function render() {
    var root = $('workPage');
    if (!root) return;
    var drafts = captureDrafts();
    var leftScroll = $('wkLeftPane') ? $('wkLeftPane').scrollTop : 0;
    var rightScroll = $('wkRightPane') ? $('wkRightPane').scrollTop : 0;

    root.innerHTML = pageHtml();
    restoreDrafts(drafts);
    if ($('wkLeftPane') && leftScroll) $('wkLeftPane').scrollTop = leftScroll;
    if ($('wkRightPane') && rightScroll) $('wkRightPane').scrollTop = rightScroll;
    state.deferredRender = false;
    bindEvents(root);
  }

  function pageHtml() {
    var bodyHtml = '';
    if (state.tab === 'home') bodyHtml = homeViewHtml();
    else if (state.tab === 'groups') bodyHtml = groupsViewHtml();
    else if (state.tab === 'approvals') bodyHtml = approvalsViewHtml();
    else if (state.tab === 'records') bodyHtml = recordsViewHtml();
    return topBarHtml() + navHtml('wk-nav-top') + '<div class="wk-body">' + bodyHtml + '</div>' + navHtml('wk-nav-bottom');
  }

  // ---------- 楽観的更新パッチ群（操作直後に画面へ即時反映し、失敗時は自動ロールバック） ----------
  function optimisticGlobalStop(active, reason) {
    if (!state.home) return;
    state.home.global_stop = active ? { active: true, reason: reason || '画面から全体停止', at: nowIsoLocal() } : { active: false };
  }

  function optimisticUnitStop(uid, stopped, reason) {
    if (state.home && Array.isArray(state.home.units)) {
      state.home.units.forEach(function (u) {
        if (u && u.id === uid) {
          u.status = stopped ? '停止' : '稼働';
          u.display_status = stopped ? '停止' : '稼働';
          u.stop_reason = stopped ? (reason || '画面から手動停止') : '';
        }
      });
    }
    if (state.home && Array.isArray(state.home.requests)) {
      state.home.requests.forEach(function (r) {
        if (r && r.unit_id === uid && r.status !== '完了') {
          r.status = stopped ? '停止' : '作業中';
        }
      });
    }
    if (state.detail && state.detail.unit && state.detail.unit.id === uid) {
      state.detail.unit.status = stopped ? '停止' : '稼働';
      state.detail.unit.stop_reason = stopped ? (reason || '画面から手動停止') : '';
      (state.detail.requests || []).forEach(function (r) {
        if (r && r.status !== '完了') r.status = stopped ? '停止' : '作業中';
      });
      state.detailCache[uid] = { data: state.detail, at: Date.now(), reqId: state.selectedReqId };
    }
  }

  function optimisticSubmit(unitId, body, tmpId) {
    if (!state.home || (state.home.requests || []).some(function (r) { return r.id === tmpId; })) return;
    var u = (state.home.units || []).filter(function (x) { return x && x.id === unitId; })[0];
    var solo = u && (u.assignees || []).length === 1;
    var now = nowIsoLocal();
    var reqObj = {
      id: tmpId,
      unit_id: unitId,
      unit_name: u ? u.name : unitId,
      field: u ? u.field : '',
      body: body,
      status: solo ? '作業中' : '振り分け待ち',
      assignee: solo ? u.assignees[0] : 'ムニン',
      next_step: solo ? (u.assignees[0] + 'が着手待ち') : 'ムニンの振り分け待ち',
      waiting_for: solo ? u.assignees[0] : 'ムニン',
      updated_at: now,
      gates: [],
      _optimistic: true
    };
    var firstTime = !submitted[tmpId]; // 差分到着後の再適用では、本人が選び直した表示先を奪わない
    submitted[tmpId] = true;
    state.home.requests = [reqObj].concat(state.home.requests || []);
    if (firstTime) {
      state.composerOpen = false;
      state.selectedUnitId = unitId;
      state.selectedReqId = tmpId;
      // まだ開いていない単位へ送ったときも、手元の情報だけで詳細と考え中表示をすぐ出す
      if (u && !(state.detail && state.detail.unit && state.detail.unit.id === unitId)) {
        var c = state.detailCache[unitId];
        state.detail = (c && c.data) || { unit: cloneJson(u), requests: [], events: [], memories: [], progress_url: '', progress_md: '' };
        state.detailLoading = false;
      }
    }
    if (state.detail && state.detail.unit && state.detail.unit.id === unitId) {
      state.detail.requests = [reqObj].concat(state.detail.requests || []);
      state.detail.events = (state.detail.events || []).concat([{ at: now, actor: '本人', what: '依頼登録: ' + body }]);
      state.detailCache[unitId] = { data: state.detail, at: Date.now(), reqId: tmpId };
    }
  }

  var submitted = {};

  /** 仮表示の依頼を、サーバーが確定した依頼へ置き換える（応答と即時同期のどちらが先に届いてもよい） */
  function confirmSubmit(tmpId, real) {
    var wasSelected = state.selectedReqId === tmpId;
    if (wasSelected) state.selectedReqId = real.id;
    [state.home, state.detail].forEach(function (box) {
      if (!box || !box.requests) return;
      var tmp = box.requests.filter(function (r) { return r.id === tmpId; })[0];
      if (!tmp) return;
      if (box.requests.some(function (r) { return r.id === real.id; })) {
        box.requests = box.requests.filter(function (r) { return r !== tmp; });
        return;
      }
      Object.keys(real).forEach(function (k) { if (real[k] != null && real[k] !== '') tmp[k] = real[k]; });
      tmp._optimistic = false;
    });
    ((state.home && state.home.requests) || []).forEach(function (r) { if (r.id === real.id) r._received = true; });
    if (wasSelected && window.WorkBackend.isWorker) loadDetail(real.unit_id, real.id, { force: true, silent: true });
  }

  /** 送信の共通処理（新しい依頼・単位への指示） */
  function sendRequest(unitId, body, okMsg, inputId) {
    var tmpId = 'tmp_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    if ($(inputId)) $(inputId).value = '';
    runAction(
      function (commandId) { return window.api('wk_submit', { unit_id: unitId, body: body }, { commandId: commandId }); },
      okMsg,
      function (res) {
        if (res && res.request) confirmSubmit(tmpId, res.request);
        if (!window.WorkBackend.isWorker && window.WorkEvents && WorkEvents.burst) WorkEvents.burst();
      },
      function () { optimisticSubmit(unitId, body, tmpId); },
      {
        tmpId: tmpId,
        kind: '送信→受領',
        // 失敗したら書いた文章を入力欄へ戻す
        onFail: function () {
          if (inputId === 'wkNewBody') state.composerOpen = true;
          render();
          if (inputId === 'wkNewBody' && $('wkNewUnit')) $('wkNewUnit').value = unitId;
          if ($(inputId) && !$(inputId).value && (inputId === 'wkNewBody' || state.selectedUnitId === unitId)) $(inputId).value = body;
        }
      }
    );
  }

  function optimisticDecide(aid, decision) {
    var gateCopy = null;
    if (state.home && Array.isArray(state.home.pending_gates)) {
      state.home.pending_gates = state.home.pending_gates.filter(function (g) {
        if (g && g.id === aid) { gateCopy = cloneJson(g); return false; }
        return true;
      });
    }
    var newStatus = decision === 'approve' ? '承認済み' : (decision === 'revise' ? '修正依頼' : '却下');
    if (gateCopy && decision === 'approve' && gateCopy.kind !== 'deploy' && state.home) {
      gateCopy.status = '承認済み';
      gateCopy.kind_label = GATE_LABEL[gateCopy.kind] || gateCopy.kind;
      state.home.approved_waiting_done = [gateCopy].concat(state.home.approved_waiting_done || []);
    }
    var rid = gateCopy ? gateCopy.request_id : '';
    var reqNewStatus = decision === 'approve' ? (gateCopy && gateCopy.kind === 'deploy' ? '作業中' : 'あなた待ち')
      : (decision === 'revise' ? '作業中' : '完了');
    if (rid && state.home && Array.isArray(state.home.requests)) {
      state.home.requests.forEach(function (r) {
        if (r && r.id === rid) r.status = reqNewStatus;
      });
    }
    if (state.detail && Array.isArray(state.detail.requests)) {
      state.detail.requests.forEach(function (r) {
        (r.gates || []).forEach(function (g) {
          if (g && g.id === aid) {
            g.status = newStatus;
            if (r.id === rid || !rid) r.status = reqNewStatus;
          }
        });
      });
      if (state.detail.unit) state.detailCache[state.detail.unit.id] = { data: state.detail, at: Date.now(), reqId: state.selectedReqId };
    }
  }

  function optimisticDone(aid, rid) {
    if (state.home && Array.isArray(state.home.approved_waiting_done) && aid) {
      state.home.approved_waiting_done = state.home.approved_waiting_done.filter(function (g) { return g && g.id !== aid; });
    }
    if (state.home && Array.isArray(state.home.requests) && rid) {
      state.home.requests.forEach(function (r) {
        if (r && r.id === rid) {
          r.status = '完了';
          r.owner_confirm_waiting = false;
          r.next_step = '完了';
          r.updated_at = nowIsoLocal();
        }
      });
    }
    if (state.detail && Array.isArray(state.detail.requests)) {
      state.detail.requests.forEach(function (r) {
        if (r && (!rid || r.id === rid)) {
          r.status = '完了';
          r.owner_confirm_waiting = false;
          r.next_step = '完了';
          (r.gates || []).forEach(function (g) {
            if (g && aid && g.id === aid) { g.status = '使用済み'; g.used_at = nowIsoLocal(); }
          });
        }
      });
      state.detail.events = (state.detail.events || []).concat([{ at: nowIsoLocal(), actor: '本人', what: '完了として確定' }]);
      if (state.detail.unit) state.detailCache[state.detail.unit.id] = { data: state.detail, at: Date.now(), reqId: state.selectedReqId };
    }
  }

  function optimisticAssignOrReopen(rid, assignee, reopen) {
    if (state.home) {
      if (reopen) {
        state.home.pending_gates = (state.home.pending_gates || []).filter(function (g) { return g && g.request_id !== rid; });
        state.home.approved_waiting_done = (state.home.approved_waiting_done || []).filter(function (g) { return g && g.request_id !== rid; });
      }
      (state.home.requests || []).forEach(function (r) {
        if (r && r.id === rid) {
          r.status = assignee ? '作業中' : '振り分け待ち';
          if (assignee) r.assignee = assignee;
          r.owner_confirm_waiting = false;
          r.next_step = assignee ? (assignee + 'が作業中') : 'ムニンの振り分け待ち';
          r.updated_at = nowIsoLocal();
        }
      });
    }
    if (state.detail && Array.isArray(state.detail.requests)) {
      state.detail.requests.forEach(function (r) {
        if (r && r.id === rid) {
          r.status = assignee ? '作業中' : '振り分け待ち';
          if (assignee) r.assignee = assignee;
          r.owner_confirm_waiting = false;
          r.next_step = assignee ? (assignee + 'が作業中') : 'ムニンの振り分け待ち';
          if (reopen) {
            r.gates = (r.gates || []).map(function (g) {
              if (g && (g.status === '待ち' || g.status === '承認済み' || g.status === '無効' || g.status === '期限切れ')) {
                var c = cloneJson(g);
                c.status = '取消済み';
                c.tampered = false;
                c.integrity_ok = true;
                return c;
              }
              return g;
            });
          }
        }
      });
      if (state.detail.unit) state.detailCache[state.detail.unit.id] = { data: state.detail, at: Date.now(), reqId: state.selectedReqId };
    }
  }

  // ---------- 順次実行FIFOミューテーションキュー（楽観的更新＋ロールバック＋集約再同期） ----------
  function findSimilarRequest(unitId, body) {
    function grams(t) {
      var x = String(t || '').replace(/\s+/g, '').toLowerCase();
      var o = {};
      for (var i = 0; i < x.length - 1; i++) o[x.substr(i, 2)] = 1;
      return o;
    }
    var a = grams(body);
    var an = Object.keys(a).length;
    if (an < 3) return null;
    var best = null, bestScore = 0;
    ((state.home && state.home.requests) || []).forEach(function (r) {
      if (!r || r.unit_id !== unitId || r.status === '完了' || r._optimistic) return;
      var b = grams(r.body);
      var bn = Object.keys(b).length;
      if (!bn) return;
      var inter = 0;
      Object.keys(a).forEach(function (k) { if (b[k]) inter++; });
      var score = inter / (an + bn - inter);
      if (score > bestScore) { bestScore = score; best = r; }
    });
    return bestScore >= 0.55 ? best : null;
  }

  function scheduleReconcile() {
    if (state.reconcileTimer) clearTimeout(state.reconcileTimer);
    state.reconcileTimer = setTimeout(function () {
      state.reconcileTimer = null;
      if (state.actionRunning || state.actionQueue.length) return;
      state.detailCache = {};
      state.recordsLoadedAt = 0;
      state.pendingRelayRefresh = false;
      loadAll(true, { silent: true });
    }, 1500);
  }

  // 直列の送信待ちの間に届いた差分へ、まだ確定していない操作の仮表示を重ね直す（confirmedId は確定済みなので除く）
  function reapplyPending(confirmedId) {
    var jobs = (state.inflightJob ? [state.inflightJob] : []).concat(state.actionQueue);
    jobs.forEach(function (j) {
      if (j.commandId === confirmedId) j.confirmed = true;
      if (!j.confirmed && j.optimisticFn) { try { j.optimisticFn(); } catch (e) {} }
    });
  }

  // ---------- 反応時間の実測（この端末だけに保存。移行前後の比較用。本文は記録しない） ----------
  var TIMING_KEY = 'worklayer_timings';
  function readTimings() {
    try { return JSON.parse(localStorage.getItem(TIMING_KEY) || '[]'); } catch (e) { return []; }
  }
  function noteTiming(kind, ms) {
    try {
      localStorage.setItem(TIMING_KEY, JSON.stringify(readTimings().concat([[window.WorkBackend.name, kind, Math.round(ms)]]).slice(-300)));
    } catch (e) {}
  }
  function timingsHtml() {
    var g = {};
    readTimings().forEach(function (t) { var k = t[1] + '|' + t[0]; (g[k] = g[k] || []).push(t[2]); });
    var keys = Object.keys(g).sort();
    if (!keys.length) return '';
    return '<section class="wk-card"><h3 class="wk-card-h">反応時間の実測（この端末）</h3>' +
      '<table class="wk-table" id="wkTimings"><thead><tr><th>操作</th><th>接続先</th><th>回数</th><th>中央値</th><th>最大</th></tr></thead><tbody>' +
      keys.map(function (k) {
        var p = k.split('|'), v = g[k].slice().sort(function (a, b) { return a - b; });
        return '<tr><td>' + esc(p[0]) + '</td><td>' + (p[1] === 'worker' ? 'Cloudflare' : 'GAS') + '</td><td>' + v.length + '</td><td><b>' + v[Math.floor((v.length - 1) / 2)] + 'ms</b></td><td>' + v[v.length - 1] + 'ms</td></tr>';
      }).join('') + '</tbody></table><div class="muted small" style="margin-top:6px">ボタンを押してから、サーバーで確定した返事が画面に届くまでの時間です。</div></section>';
  }

  function runAction(fn, okMsg, after, optimisticFn, extra) {
    var snapshot = optimisticFn ? {
      home: cloneJson(state.home),
      detail: cloneJson(state.detail),
      selectedReqId: state.selectedReqId,
      selectedUnitId: state.selectedUnitId,
      composerOpen: state.composerOpen
    } : null;

    if (optimisticFn) {
      try { optimisticFn(); } catch (e) {}
      setNotice(okMsg, 'ok');
      state.syncing = true;
      render();
    }

    state.actionQueue.push({
      fn: fn,
      okMsg: okMsg,
      after: after,
      snapshot: snapshot,
      optimisticFn: optimisticFn,
      commandId: window.newCommandId(),
      startedAt: performance.now(),
      kind: (extra && extra.kind) || '',
      tmpId: (extra && extra.tmpId) || '',
      onFail: (extra && extra.onFail) || null
    });
    drainActionQueue();
  }

  function drainActionQueue() {
    if (state.actionRunning || !state.actionQueue.length) return;
    var job = state.actionQueue.shift();
    state.actionRunning = true;
    state.inflightJob = job;
    state.syncing = true;
    updateSyncVisual();

    function failed(message) {
      if (job.snapshot) rollbackSnapshot(job.snapshot);
      setNotice(message || '処理に失敗しました', 'error');
      state.syncing = state.actionQueue.length > 0;
      if (job.onFail) job.onFail();
      else render();
      // 控えに戻すと、その間に届いた差分も巻き戻るので正本を読み直す
      if (window.WorkBackend.isWorker) { state.liveSeq = 0; loadAll(true, { silent: true }); }
      if (state.actionQueue.length) drainActionQueue();
    }

    job.fn(job.commandId).then(function (res) {
      state.actionRunning = false;
      state.inflightJob = null;
      if (res && res.ok === false) { failed(res.error); return; }
      if (job.kind) noteTiming(job.kind, performance.now() - job.startedAt);
      if (job.after) job.after(res);
      setNotice(job.okMsg, 'ok');
      if (job.after) render();
      if (state.actionQueue.length) {
        drainActionQueue();
      } else if (window.WorkBackend.isWorker && window.WorkLive.isLive()) {
        // 確定した状態は即時同期で届いているので読み直さない
        state.syncing = false;
        updateSyncVisual();
      } else {
        // キューが空になった時点で1回だけ静かにサーバー正本と照合（不要な連続再読み込みを削減）
        scheduleReconcile();
      }
    }, function (err) {
      state.actionRunning = false;
      state.inflightJob = null;
      if (err && err.auth && window.App) {
        state.actionQueue = [];
        state.syncing = false;
        App.showLogin('ログインの期限が切れました。もう一度ログインしてください。');
        return;
      }
      failed(err && err.message);
    });
  }

  function rollbackSnapshot(snap) {
    state.home = snap.home;
    state.detail = snap.detail;
    state.selectedReqId = snap.selectedReqId;
    state.selectedUnitId = snap.selectedUnitId;
    state.composerOpen = snap.composerOpen;
    if (state.detail && state.detail.unit) {
      state.detailCache[state.detail.unit.id] = { data: state.detail, at: Date.now(), reqId: state.selectedReqId };
    }
  }

  // ---------- イベント結線 ----------
  function bindEvents(root) {
    root.querySelectorAll('[data-wktab]').forEach(function (btn) {
      btn.onclick = function () {
        var nextTab = btn.dataset.wktab;
        state.tab = nextTab;
        state.mobileDetailOpen = false;
        render();
        if (nextTab === 'records') loadRecordsAndGraph(false);
        else if (nextTab === 'approvals') loadAll(false, { silent: !!state.home });
      };
    });

    if ($('wkStatAppr')) $('wkStatAppr').onclick = function () { state.tab = 'approvals'; state.mobileDetailOpen = false; render(); };
    if ($('wkReloadBtn')) $('wkReloadBtn').onclick = function () {
      state.ruleBatchOk = [];
      state.ruleBatchErr = [];
      state.detailCache = {};
      state.recordsLoadedAt = 0;
      setNotice('');
      loadAll(true);
    };
    if ($('wkRuleUndoBtn')) $('wkRuleUndoBtn').onclick = undoLastRuleDecision;

    if ($('wkGlobalStopBtn')) $('wkGlobalStopBtn').onclick = function () {
      if (!window.confirm('作業層の受け渡しを全体停止しますか？（課題同期などのタイマーは継続します）')) return;
      runAction(
        function (cid) { return window.api('wk_stop', { scope: 'global', reason: '画面から全体停止' }, { commandId: cid }); },
        '作業層を全体停止しました',
        null,
        function () { optimisticGlobalStop(true, '画面から全体停止'); }
      );
    };
    var resumeFn = function () {
      runAction(
        function (cid) { return window.api('wk_resume', { scope: 'global' }, { commandId: cid }); },
        '全体停止を再開しました',
        null,
        function () { optimisticGlobalStop(false); }
      );
    };
    if ($('wkGlobalResumeBtn')) $('wkGlobalResumeBtn').onclick = resumeFn;
    if ($('wkBannerResumeBtn')) $('wkBannerResumeBtn').onclick = resumeFn;

    if ($('wkOpenComp')) $('wkOpenComp').onclick = function () { state.composerOpen = !state.composerOpen; render(); };
    if ($('wkCompCancel')) $('wkCompCancel').onclick = function () { state.composerOpen = false; render(); };
    if ($('wkCompSend')) $('wkCompSend').onclick = function () {
      var unitId = ($('wkNewUnit') && $('wkNewUnit').value) || '';
      var body = ($('wkNewBody') && $('wkNewBody').value || '').trim();
      if (!body) { setNotice('依頼内容を入力してください', 'error'); render(); return; }
      var dup = findSimilarRequest(unitId, body);
      if (dup) {
        if (window.confirm('似た依頼が既にあります:\n「' + String(dup.body).slice(0, 40) + '」\n\n［OK］新規作成せず既存の依頼を開く\n［キャンセル］それでも新規に送る')) {
          state.composerOpen = false;
          state.selectedUnitId = dup.unit_id;
          state.selectedReqId = dup.id;
          setNotice('既存の依頼に統合しました（新規作成なし）', 'ok');
          if (isMobile()) state.mobileDetailOpen = true;
          render();
          loadDetail(dup.unit_id, dup.id);
          return;
        }
      }
      sendRequest(unitId, body, '依頼を登録しました', 'wkNewBody');
    };

    root.querySelectorAll('.wk-grp-toggle').forEach(function (b) {
      b.onclick = function () {
        var k = b.dataset.grp;
        state.expandedGroups[k] = !state.expandedGroups[k];
        render();
      };
    });

    root.querySelectorAll('.wk-req-row').forEach(function (row) {
      row.onclick = function () {
        if (isMobile()) state.mobileDetailOpen = true;
        loadDetail(row.dataset.unit, row.dataset.req);
      };
    });

    root.querySelectorAll('[data-open-unit]').forEach(function (card) {
      card.onclick = function () {
        var uid = card.dataset.openUnit;
        if (isMobile()) {
          state.mobileDetailOpen = true;
          loadDetail(uid, '');
        } else {
          state.tab = 'home';
          loadDetail(uid, '');
        }
      };
    });

    if ($('wkCloseMobDetail')) $('wkCloseMobDetail').onclick = function () { state.mobileDetailOpen = false; render(); };

    if ($('wkSideSend')) $('wkSideSend').onclick = function () {
      var uid = $('wkSideSend').dataset.uid;
      var body = ($('wkSideInput') && $('wkSideInput').value || '').trim();
      if (!body) { setNotice('指示内容を入力してください', 'error'); render(); return; }
      sendRequest(uid, body, '指示を送信しました', 'wkSideInput');
    };

    if ($('wkAssignBtn')) $('wkAssignBtn').onclick = function () {
      var rid = $('wkAssignBtn').dataset.rid;
      var asg = $('wkAssignSel') ? $('wkAssignSel').value : '';
      runAction(
        function (cid) { return window.api('wk_assign', { request_id: rid, assignee: asg }, { commandId: cid }); },
        asg + ' へ振り分けました',
        null,
        function () { optimisticAssignOrReopen(rid, asg, false); }
      );
    };

    if ($('wkUnitStopBtn')) $('wkUnitStopBtn').onclick = function () {
      var uid = $('wkUnitStopBtn').dataset.uid;
      if (!window.confirm('この単位を停止しますか？')) return;
      runAction(
        function (cid) { return window.api('wk_stop', { scope: 'unit', unit_id: uid, reason: '画面から手動停止' }, { commandId: cid }); },
        '単位を停止しました',
        null,
        function () { optimisticUnitStop(uid, true, '画面から手動停止'); }
      );
    };
    if ($('wkUnitResumeBtn')) $('wkUnitResumeBtn').onclick = function () {
      var uid = $('wkUnitResumeBtn').dataset.uid;
      runAction(
        function (cid) { return window.api('wk_resume', { scope: 'unit', unit_id: uid }, { commandId: cid }); },
        '単位を再開しました',
        null,
        function () { optimisticUnitStop(uid, false); }
      );
    };

    root.querySelectorAll('[data-decide]').forEach(function (btn) {
      btn.onclick = function () {
        var dec = btn.dataset.decide, aid = btn.dataset.aid, hash = btn.dataset.hash;
        var comment = ($('wkDecComment') && $('wkDecComment').value || '').trim();
        var lbl = dec === 'approve' ? '承認しました' : (dec === 'revise' ? '修正依頼を送りました' : '却下しました');
        runAction(
          function (cid) { return window.api('wk_decide', { approval_id: aid, decision: dec, hash: hash, comment: comment }, { commandId: cid }); },
          lbl,
          null,
          function () { optimisticDecide(aid, dec); },
          { kind: '判断→確定' }
        );
      };
    });

    if ($('wkDoneBtn')) $('wkDoneBtn').onclick = function () {
      var b = $('wkDoneBtn');
      var aid = b.dataset.aid, rid = b.dataset.rid, hash = b.dataset.hash || '';
      runAction(
        function (cid) { return window.api('wk_done', { approval_id: aid, request_id: rid, hash: hash }, { commandId: cid }); },
        '実行済みとして完了しました',
        null,
        function () { optimisticDone(aid, rid); }
      );
    };
    if ($('wkOwnerConfirmDoneBtn')) $('wkOwnerConfirmDoneBtn').onclick = function () {
      var b = $('wkOwnerConfirmDoneBtn');
      var rid = b.dataset.rid;
      runAction(
        function (cid) { return window.api('wk_done', { request_id: rid }, { commandId: cid }); },
        '確認済みとして完了しました',
        null,
        function () { optimisticDone('', rid); }
      );
    };
    root.querySelectorAll('[data-done-aid]').forEach(function (btn) {
      btn.onclick = function () {
        var aid = btn.dataset.doneAid, rid = btn.dataset.doneRid, hash = btn.dataset.doneHash || '';
        runAction(
          function (cid) { return window.api('wk_done', { approval_id: aid, request_id: rid, hash: hash }, { commandId: cid }); },
          '実行済みとして完了しました',
          null,
          function () { optimisticDone(aid, rid); }
        );
      };
    });

    root.querySelectorAll('[data-reopen-rid]').forEach(function (btn) {
      btn.onclick = function () {
        var rid = btn.dataset.reopenRid;
        runAction(
          function (cid) { return window.api('wk_assign', { request_id: rid, reopen: true, reopen_expired: true }, { commandId: cid }); },
          '依頼を再作業へ戻しました',
          null,
          function () { optimisticAssignOrReopen(rid, '', true); }
        );
      };
    });

    root.querySelectorAll('[data-rp-id]').forEach(function (btn) {
      btn.onclick = function () {
        var id = btn.dataset.rpId, yes = btn.dataset.rpYes === '1';
        var rule = legacyRules().filter(function (x) { return x.id === id; })[0];
        if (rule) queueRuleDecision(rule, yes);
      };
    });

    root.querySelectorAll('[data-recf]').forEach(function (btn) {
      btn.onclick = function () { state.recFilter = btn.dataset.recf; render(); };
    });

    // 入力欄からフォーカスが外れたら、保留中の裏更新描画を反映
    INPUT_IDS.forEach(function (id) {
      var el = $(id);
      if (el) {
        el.onblur = function () {
          // 送信ボタンを押した場合は、押した先の処理が終わってから描き直す（ボタンが消えて押せなくなるのを防ぐ）
          if (state.deferredRender) setTimeout(function () { if (state.deferredRender && !isTypingInForm()) render(); }, 250);
        };
      }
    });

    var copyText = function (url) {
      var txt = ($('wkCopyPreview') && $('wkCopyPreview').textContent) || '';
      var finish = function () {
        setNotice('プロンプトをコピーしました', 'ok');
        render();
        if (url && safeUrl(url)) window.open(url, '_blank', 'noopener,noreferrer');
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(txt).then(finish, finish);
      } else {
        finish();
      }
    };
    if ($('wkCopyOnly')) $('wkCopyOnly').onclick = function () { copyText(''); };
    if ($('wkCopyGemini')) $('wkCopyGemini').onclick = function () { copyText('https://gemini.google.com/app'); };
    if ($('wkCopyClaude')) $('wkCopyClaude').onclick = function () { copyText('https://claude.ai/new'); };
  }

  // ---------- Cloudflare版の即時同期: サーバーで確定した差分をそのまま画面へ反映する ----------
  function onLive(m) {
    if (m.type !== 'snapshot' && m.type !== 'patch') return;
    if (m.type === 'patch' && !state.home) return; // 直後に全体像が届く
    if (m.type === 'snapshot') {
      state.home = m.home;
      state.detailCache = {};
      state.recordsLoadedAt = 0;
    } else {
      if (m.seq < state.liveSeq) return;
      applyPatch(m);
    }
    state.liveSeq = m.seq;
    state.homeLoadedAt = Date.now();

    var job = state.inflightJob;
    if (job && m.command_id === job.commandId && job.tmpId) {
      var born = m.events.filter(function (e) { return e.type === 'request.state' && !e.data.from; })[0];
      var made = born && m.home.requests.filter(function (r) { return r.id === born.request_id; })[0];
      if (made) confirmSubmit(job.tmpId, made);
    }
    if (m.detail && m.detail.unit.id === state.selectedUnitId) {
      m.detail._live = true;
      state.detail = m.detail;
      state.detailLoading = false;
      state.detailCache[state.selectedUnitId] = { data: m.detail, at: Date.now(), reqId: state.selectedReqId };
    }
    reapplyPending(m.command_id || '');
    saveHomeCache(state.home);
    renderKeepingInput();

    if (m.type === 'snapshot') {
      if (!state.selectedUnitId && !isMobile() && m.home.requests.length) {
        state.selectedReqId = m.home.requests[0].id;
        state.selectedUnitId = m.home.requests[0].unit_id;
      }
      if (state.selectedUnitId) loadDetail(state.selectedUnitId, state.selectedReqId, { force: true, silent: true });
    }
    if (state.tab === 'records') {
      clearTimeout(state.recordsTimer);
      state.recordsTimer = setTimeout(function () { loadRecordsAndGraph(true, { silent: true }); }, 300);
    }
  }

  function applyPatch(m) {
    var h = state.home, d = m.home;
    ['checked_at', 'stream_seq', 'global_stop', 'pending_approvals_count', 'pending_gates', 'approved_waiting_done'].forEach(function (k) { h[k] = d[k]; });
    function merge(list, changed, removed) {
      var by = {};
      changed.forEach(function (x) { by[x.id] = x; });
      var out = (list || []).filter(function (x) { return (removed || []).indexOf(x.id) < 0; }).map(function (x) {
        var n = by[x.id];
        if (!n) return x;
        delete by[x.id];
        return n;
      });
      return changed.filter(function (x) { return by[x.id]; }).concat(out);
    }
    h.requests = merge(h.requests, d.requests, d.removed_requests);
    h.units = merge(h.units, d.units);
    if (m.touched_units.indexOf('ALL') >= 0) state.detailCache = {};
    else m.touched_units.forEach(function (id) { delete state.detailCache[id]; });
    state.recordsLoadedAt = 0;
  }

  function onRelayEvent() {
    if (state.actionRunning || state.actionQueue.length) {
      state.pendingRelayRefresh = true;
      return;
    }
    state.detailCache = {};
    state.homeLoadedAt = 0;
    state.recordsLoadedAt = 0;
    loadAll(true, { silent: true, fromEvents: true });
  }

  window.WorkLayer = {
    open: function () {
      state.mobileDetailOpen = false;
      setNotice('');
      if (!state.home) {
        var cached = restoreHomeCache();
        if (cached) {
          state.home = cached;
          render();
          loadAll(true, { silent: true });
          return;
        }
      }
      loadAll(false);
    },
    clearCache: clearCache,
    onRelayEvent: onRelayEvent,
    onLive: onLive,
    _computeMachineSummary: computeMachineSummary,
    _setRuleUndoMs: function (ms) { ruleUndoMs = Math.max(0, Number(ms) || 0); }
  };
})();
