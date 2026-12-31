// 作業層API — 連携.js
// 役割: 管理API（旧: 一括管理API）との最小限の橋渡し連携。
// ・許可する連携は「機械層稼働の読み取り」「未処理ルール提案の読み取り」「既存ルール提案判断の実行委譲」の3種のみ。
// ・本人ログイン済みリクエストからのみ呼出可（AI鍵からは認証.jsで必ず拒否）。
// ・KANRI_API_URL / KANRI_BRIDGE_KEY が未設定の場合は未連携として安全にフォールバックし、作業層単体で動作継続する。
// ・機械層GAS（#064）には一切アクセスしない。

function wkBridgeConfig_() {
  var props = wkProps_();
  var url = String(props.getProperty(WK_PROP_KANRI_API_URL) || '').trim();
  var key = String(props.getProperty(WK_PROP_KANRI_BRIDGE_KEY) || '').trim();
  if (!url || !/^https:\/\//.test(url) || key.length < 32) {
    return null;
  }
  return { url: url, key: key };
}

function wkBridgeCall_(bridgeAction, params) {
  var cfg = wkBridgeConfig_();
  if (!cfg) {
    return { connected: false, ok: false, error: '管理API連携が未設定です（KANRI_API_URL / KANRI_BRIDGE_KEY）' };
  }
  var res = UrlFetchApp.fetch(cfg.url, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({
      bridge_key: cfg.key,
      action: bridgeAction,
      params: params || {}
    }),
    muteHttpExceptions: true,
    followRedirects: true
  });
  var code = res.getResponseCode();
  var text = res.getContentText();
  if (code < 200 || code >= 300 || !text) {
    throw wkErr_('BRIDGE_HTTP_ERROR', '管理API連携の通信に失敗しました (HTTP ' + code + ')');
  }
  var parsed;
  try { parsed = JSON.parse(text); } catch (e) {
    throw wkErr_('BRIDGE_PARSE_ERROR', '管理API連携の応答を読めませんでした');
  }
  if (!parsed || parsed.ok === false) {
    throw wkErr_('BRIDGE_ERROR', (parsed && parsed.error) || '管理API連携でエラーが返されました');
  }
  return { connected: true, ok: true, data: parsed.data };
}

/**
 * 機械層稼働データを管理APIから書き込みなしの最小読み取り専用で取得。
 * （管理API側は ACTIONS.ops_view ではなく wkBridgeReadOpsView_() で ops_ledger.json / ops_observed.json を直接読み、OPS_VIEW_COUNTS 等へ一切書き込まない）
 */
function wkBridgeOps(params) {
  var cfg = wkBridgeConfig_();
  if (!cfg) return { connected: false, ops: null, reason: '管理API未連携' };
  var r = wkBridgeCall_('bridge_ops_view', {});
  return { connected: true, ops: r.data || null };
}

/** 未処理の既存ルール提案一覧を管理APIから読み取り専用で取得（X投稿承認は対象外） */
function wkBridgeRules(params) {
  var cfg = wkBridgeConfig_();
  if (!cfg) return { connected: false, rules: [], reason: '管理API未連携' };
  var r = wkBridgeCall_('bridge_rules', {});
  var rules = (r.data && Array.isArray(r.data.rules)) ? r.data.rules : (Array.isArray(r.data) ? r.data : []);
  return { connected: true, rules: rules };
}

/** 既存ルール提案の承認／却下を管理API側の既存処理へそのまま委譲（本人専用） */
function wkBridgeRuleDecide(params) {
  params = params || {};
  var id = String(params.id || '').trim();
  if (!id) throw wkErr_('INVALID_PARAMS', 'ルール提案 id が必要です');
  var cfg = wkBridgeConfig_();
  if (!cfg) throw wkErr_('BRIDGE_NOT_CONFIGURED', '管理API連携が未設定のためルール提案を送信できません');
  var r = wkBridgeCall_('bridge_rule_decide', { id: id, yes: params.yes === true });
  return r.data || { ok: true, id: id, yes: params.yes === true };
}

/** 引数なしヘルパ: 連携鍵 KANRI_BRIDGE_KEY を生成（鍵本体はログに出さない） */
function wkSetupBridgeKey() {
  var props = wkProps_();
  if (props.getProperty(WK_PROP_KANRI_BRIDGE_KEY)) {
    throw new Error(WK_PROP_KANRI_BRIDGE_KEY + ' は既に設定されています（上書きしません。入れ替える場合は wkRotateBridgeKey を実行してください）');
  }
  var raw = wkRandomHex_(64);
  props.setProperty(WK_PROP_KANRI_BRIDGE_KEY, raw);
  console.log(WK_PROP_KANRI_BRIDGE_KEY + ' を設定しました（末尾4文字: ' + raw.slice(-4) + '）');
  return { ok: true, prop: WK_PROP_KANRI_BRIDGE_KEY, tail: raw.slice(-4) };
}

/** 引数なしヘルパ: 連携鍵 KANRI_BRIDGE_KEY を新しい値へローテーション（鍵本体はログに出さない） */
function wkRotateBridgeKey() {
  var props = wkProps_();
  var raw = wkRandomHex_(64);
  props.setProperty(WK_PROP_KANRI_BRIDGE_KEY, raw);
  console.log(WK_PROP_KANRI_BRIDGE_KEY + ' をローテーションしました（末尾4文字: ' + raw.slice(-4) + '）。管理APIの WORK_BRIDGE_KEY も更新してください');
  return { ok: true, prop: WK_PROP_KANRI_BRIDGE_KEY, tail: raw.slice(-4), rotated: true };
}

/** 引数なしヘルパ: 連携鍵 KANRI_BRIDGE_KEY を即時失効（削除） */
function wkRevokeBridgeKey() {
  var props = wkProps_();
  props.deleteProperty(WK_PROP_KANRI_BRIDGE_KEY);
  console.log(WK_PROP_KANRI_BRIDGE_KEY + ' を失効（削除）しました。管理API側の WORK_BRIDGE_KEY も削除してください');
  return { ok: true, prop: WK_PROP_KANRI_BRIDGE_KEY, revoked: true };
}
