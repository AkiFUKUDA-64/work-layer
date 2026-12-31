// 作業層API — API.js
// 役割: 新規 Apps Script プロジェクト「作業層API」の Web アプリ入口（doGet / doPost）。
// ・本人認証（Googleログイン → セッション鍵）と AI鍵認証（WORK_KEY_<名前>）を分離。
// ・本人専用アクション（管理API連携を含む）は AI鍵で必ず拒否する。

var WK_OWNER_DISPATCH = {
  wk_home: function (p) { return wkHome(p); },
  wk_unit: function (p) { return wkUnit(p); },
  wk_submit: function (p) { return wkSubmit(p); },
  wk_assign: function (p) { return wkAssign(p); },
  wk_decide: function (p) { return wkDecide(p); },
  wk_done: function (p) { return wkDone(p); },
  wk_stop: function (p) { return wkStop(p); },
  wk_resume: function (p) { return wkResume(p); },
  wk_graph: function (p) { return wkGraph(p); },
  wk_records: function (p) { return wkRecords(p); },
  wk_memory_open: function (p) { return wkMemoryOpen(p); },
  wk_bridge_ops: function (p) { return wkBridgeOps(p); },
  wk_bridge_rules: function (p) { return wkBridgeRules(p); },
  wk_bridge_rule_decide: function (p) { return wkBridgeRuleDecide(p); }
};

function wkJson_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function wkEmpty_() {
  return ContentService.createTextOutput('').setMimeType(ContentService.MimeType.TEXT);
}

function doGet() {
  return wkJson_({ ok: true, service: 'work-layer-api', checked_at: wkNowIso_() });
}

function doPost(e) {
  var body = null;
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return wkJson_({ ok: false, code: 'BAD_JSON', error: 'JSONを解析できませんでした' });
  }
  if (!wkIsPlainObject_(body)) {
    return wkJson_({ ok: false, code: 'BAD_REQUEST', error: 'リクエスト本体はJSONオブジェクトで指定してください' });
  }

  var action = String(body.action || '');
  var hasParams = Object.prototype.hasOwnProperty.call(body, 'params') && body.params !== undefined;

  // 0. Cloudflare版へ移行済み（凍結中）なら書込を拒否（二重台帳の防止。gas/移行.js）
  if (typeof wkFrozenReject_ === 'function') {
    var frozen = wkFrozenReject_(action);
    if (frozen) return wkJson_(frozen);
  }

  // 1. 本人ログイン／ログアウト
  if (action === 'login') {
    if (hasParams && !wkIsPlainObject_(body.params)) {
      return wkJson_({ ok: false, code: 'INVALID_PARAMS', error: 'params はJSONオブジェクトで指定してください' });
    }
    try {
      return wkJson_({ ok: true, data: wkLogin(body.params || {}) });
    } catch (le) {
      return wkJson_({ ok: false, code: (le && le.code) || 'LOGIN_FAILED', error: String(le && le.message || 'login failed') });
    }
  }
  if (action === 'logout') {
    try {
      wkLogout(body.key);
    } catch (oe) {}
    return wkJson_({ ok: true, data: { ok: true } });
  }

  // 2. AI鍵入口（AI専用8アクション＋本人専用操作のAI鍵拒否＋却下時監査記録）
  var aiRes = wkHandlePost_(body);
  if (aiRes !== null) return wkJson_(aiRes);

  // 3. 本人セッション鍵の検証（無効時は空文字応答でPWA側が再ログイン画面へ遷移）
  if (!wkCheckOwnerSession_(body.key)) {
    return wkEmpty_();
  }
  if (hasParams && !wkIsPlainObject_(body.params)) {
    return wkJson_({ ok: false, code: 'INVALID_PARAMS', error: 'params はJSONオブジェクトで指定してください' });
  }

  var params = body.params || {};
  var fn = WK_OWNER_DISPATCH[action];
  if (!fn) {
    return wkJson_({ ok: false, code: 'UNKNOWN_ACTION', error: '不明なアクションです: ' + action });
  }
  try {
    var data = fn(params);
    if (data && data.ok === false) return wkJson_(data);
    return wkJson_({ ok: true, data: data });
  } catch (ex) {
    return wkJson_({ ok: false, code: (ex && ex.code) || 'ERROR', error: String(ex && ex.message || ex) });
  }
}
