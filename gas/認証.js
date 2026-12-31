// 作業層API — 認証.js
// 役割: 本人Googleログイン（IDトークン検証＋セッション鍵管理）、AI鍵認証（WORK_KEY_<名前>）、
//       本人専用操作のAI鍵拒否、およびGASエディタから引数なしで実行できるAI鍵発行ヘルパ。

function wkVerifyGoogleIdToken_(credential) {
  var token = String(credential || '').trim();
  if (!token) throw wkErr_('LOGIN_FAILED', 'login failed');
  var allowedEmail = String(wkProps_().getProperty(WK_PROP_ALLOWED_EMAIL) || '').trim().toLowerCase();
  var clientId = String(wkProps_().getProperty(WK_PROP_OAUTH_CLIENT_ID) || '').trim();
  if (!allowedEmail || !clientId) {
    throw wkErr_('AUTH_NOT_CONFIGURED', 'スクリプトプロパティ ALLOWED_EMAIL と OAUTH_CLIENT_ID を設定してください');
  }
  var res = UrlFetchApp.fetch(
    'https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(token),
    { muteHttpExceptions: true }
  );
  if (res.getResponseCode() !== 200) throw wkErr_('LOGIN_FAILED', 'login failed');
  var info;
  try { info = JSON.parse(res.getContentText()); } catch (e) { throw wkErr_('LOGIN_FAILED', 'login failed'); }
  var email = String(info.email || '').trim().toLowerCase();
  var verified = info.email_verified === true || info.email_verified === 'true';
  var audOk = wkConstEq_(String(info.aud || ''), clientId);
  var expMs = Number(info.exp || 0) * 1000;
  if (!verified || !audOk || !wkConstEq_(email, allowedEmail) || (expMs && wkNowMs_() > expMs)) {
    throw wkErr_('LOGIN_FAILED', 'login failed');
  }
  return { email: email };
}

function wkPruneSessions_(map, nowMs) {
  var out = {};
  var keys = Object.keys(map || {});
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i];
    if (map[k] && Number(map[k].exp) > nowMs) out[k] = map[k];
  }
  return out;
}

function wkLogin(params) {
  return wkWithLock_(function () {
    params = params || {};
    wkVerifyGoogleIdToken_(params.credential);
    var nowMs = wkNowMs_();
    var exp = nowMs + WK_SESSION_TTL_MS;
    var key = wkRandomHex_(96);
    var keyHash = wkSha256_(key);
    var sessions = wkPruneSessions_(wkReadJsonProp_(WK_PROP_SESSIONS, {}), nowMs);
    sessions[keyHash] = { exp: exp, created: wkNowIso_() };
    // セッション数上限（最大10端末）
    var allKeys = Object.keys(sessions);
    if (allKeys.length > 10) {
      allKeys.sort(function (a, b) { return Number(sessions[a].exp) - Number(sessions[b].exp); });
      while (allKeys.length > 10) {
        delete sessions[allKeys.shift()];
      }
    }
    wkWriteJsonProp_(WK_PROP_SESSIONS, sessions);
    return { key: key, exp: exp };
  });
}

function wkLogout(sessionKey) {
  if (!sessionKey) return { ok: true };
  return wkWithLock_(function () {
    var nowMs = wkNowMs_();
    var sessions = wkPruneSessions_(wkReadJsonProp_(WK_PROP_SESSIONS, {}), nowMs);
    var h = wkSha256_(String(sessionKey));
    if (sessions[h]) {
      delete sessions[h];
      wkWriteJsonProp_(WK_PROP_SESSIONS, sessions);
    }
    return { ok: true };
  });
}

function wkCheckOwnerSession_(sessionKey) {
  var key = String(sessionKey || '');
  if (!/^[0-9a-f]{96}$/.test(key)) return false;
  var nowMs = wkNowMs_();
  var sessions = wkReadJsonProp_(WK_PROP_SESSIONS, {});
  var h = wkSha256_(key);
  var keys = Object.keys(sessions || {});
  for (var i = 0; i < keys.length; i++) {
    if (wkConstEq_(keys[i], h)) {
      return Number(sessions[keys[i]].exp) > nowMs;
    }
  }
  return false;
}

/** 引数なしヘルパ: 緊急時に全本人セッションを即時失効 */
function wkRevokeAllSessions() {
  return wkWithLock_(function () {
    wkProps_().deleteProperty(WK_PROP_SESSIONS);
    console.log('WORK_SESSIONS を全失効しました');
    return { ok: true, revoked: true };
  });
}

// ---------- AI鍵認証（WORK_KEY_<名前>） ----------

function wkKnownAiNames_() {
  var set = {};
  Object.keys(WK_AI_PROP_ALIASES).forEach(function (k) { set[k] = true; });
  WK_INITIAL_UNITS.forEach(function (u) {
    u.assignees.forEach(function (a) { set[a] = true; });
    (u.optional_assignees || []).forEach(function (a) { set[a] = true; });
  });
  return Object.keys(set);
}

function wkPropNamesForAi_(aiName) {
  var name = String(aiName || '').trim();
  if (!name) return [];
  if (WK_AI_PROP_ALIASES[name]) return WK_AI_PROP_ALIASES[name];
  var norm = name.replace(/\s+/g, '_');
  return ['WORK_KEY_' + norm, 'WORK_KEY_' + norm.toUpperCase()];
}

function wkCheckAiKey_(aiName, key) {
  key = String(key || '');
  if (key.length < 32) return '';
  var props = wkProps_();
  var candidates = aiName ? [String(aiName).trim()] : wkKnownAiNames_();
  if (aiName) {
    var lower = String(aiName).trim().toLowerCase();
    var known = wkKnownAiNames_();
    for (var k = 0; k < known.length; k++) {
      if (known[k].toLowerCase() === lower) { candidates = [known[k]]; break; }
    }
  }
  for (var i = 0; i < candidates.length; i++) {
    var name = candidates[i];
    var pnames = wkPropNamesForAi_(name);
    for (var j = 0; j < pnames.length; j++) {
      var want = props.getProperty(pnames[j]) || '';
      if (want.length >= 32 && wkConstEq_(key, want)) return name;
    }
  }
  return '';
}

function wkIsOwnerAction_(action) {
  return WK_OWNER_ACTIONS.indexOf(String(action || '')) >= 0;
}

function wkIsAiAction_(action) {
  return WK_AI_ACTIONS.indexOf(String(action || '')) >= 0;
}

function wkIsPlainObject_(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** 認証済みAIの入力不備・権限拒否・状態拒否を出来事シートへ安全に監査記録（生PIIは一切書かない） */
function wkAuditAiReject_(ai, action, params, code) {
  if (!ai || code === 'LOCK_BUSY' || code === 'PII_DETECTED') return;
  try {
    wkWithLock_(function () {
      var st = wkStorage_();
      var rawUnit = wkIsPlainObject_(params) ? (params.unit_id || '') : '';
      var rawReq = wkIsPlainObject_(params) ? (params.request_id || params.approval_id || params.meeting_id || '') : '';
      var safeUnit = wkSafeEventId_(rawUnit, '');
      if (safeUnit === '[REDACTED]') safeUnit = '';
      var safeReq = wkSafeEventId_(rawReq, '');
      wkAppendEvent_(st.ss, safeUnit, safeReq, ai, '拒否(' + String(action || '') + ' / ' + String(code || 'ERROR') + ')');
    });
  } catch (ae) {}
}

function wkHandlePost_(body) {
  if (!wkIsPlainObject_(body)) return null;
  var action = String(body.action || '');
  var hasParams = Object.prototype.hasOwnProperty.call(body, 'params') && body.params !== undefined;
  var paramsValid = !hasParams || wkIsPlainObject_(body.params);
  var params = (hasParams && wkIsPlainObject_(body.params)) ? body.params : {};
  var aiKey = typeof body.wkey === 'string' ? body.wkey
    : (typeof body.ai_key === 'string' ? body.ai_key
      : (typeof body.work_key === 'string' ? body.work_key : ''));

  // 本人専用操作（管理API連携を含む）はAIの鍵で必ず拒否
  if (wkIsOwnerAction_(action) && aiKey) {
    var badAi = wkCheckAiKey_(params.ai || body.ai || '', aiKey);
    if (badAi) wkAuditAiReject_(badAi, action, params, 'FORBIDDEN_AI_KEY');
    return { ok: false, code: 'FORBIDDEN_AI_KEY', error: '本人専用操作はAIの鍵では実行できません' };
  }

  if (wkIsAiAction_(action)) {
    if (!aiKey) {
      return { ok: false, code: 'AI_KEY_REQUIRED', error: 'AI鍵が必要です' };
    }
    var ai = wkCheckAiKey_(params.ai || body.ai || '', aiKey);
    if (!ai) {
      return { ok: false, code: 'INVALID_AI_KEY', error: 'AI鍵が正しくありません' };
    }
    if (!paramsValid) {
      wkAuditAiReject_(ai, action, null, 'INVALID_PARAMS');
      return { ok: false, code: 'INVALID_PARAMS', error: 'params はJSONオブジェクトで指定してください' };
    }
    try {
      var data = wkDispatchAi_(action, params, ai);
      if (data && data.ok === false) {
        wkAuditAiReject_(ai, action, params, data.code || 'REJECTED');
        return data;
      }
      return { ok: true, data: data };
    } catch (e) {
      var code = (e && e.code) || 'ERROR';
      wkAuditAiReject_(ai, action, params, code);
      return { ok: false, code: code, error: String(e && e.message || e) };
    }
  }

  return null;
}

function wkDispatchAi_(action, params, ai) {
  params = params || {};
  if (action === 'wk_next') return wkNext(params, ai);
  if (action === 'wk_report') return wkReport(params, ai);
  if (action === 'wk_verify') return wkVerify(params, ai);
  if (action === 'wk_route') return wkRoute(params, ai);
  if (action === 'wk_memory') return wkMemory(params, ai);
  if (action === 'wk_propose') return wkPropose(params, ai);
  if (action === 'wk_recall') return wkRecall(params, ai);
  if (action === 'wk_fact') return wkFact(params, ai);
  if (action === 'wk_memory_search') return wkMemorySearch(params, ai);
  if (action === 'wk_memory_check') return wkMemoryCheck(params, ai);
  if (action === 'wk_gate') return wkGate(params, ai);
  if (action === 'wk_claim') return wkClaim(params, ai);
  if (action === 'wk_missing') return wkMissing(params, ai);
  throw wkErr_('UNKNOWN_ACTION', '不明なAIアクションです: ' + action);
}

// ---------- AI鍵発行ヘルパ（GASエディタから引数なしで実行可能。鍵はログに出さない） ----------

function wkSetupAiKey_(aiName) {
  var name = String(aiName || '').trim();
  if (!name) throw new Error('AI名が未指定です');
  var propKey = wkPropNamesForAi_(name)[0];
  var props = wkProps_();
  if (props.getProperty(propKey)) {
    throw new Error(propKey + ' は既に設定されています（上書きしません）');
  }
  var raw = wkRandomHex_(64);
  props.setProperty(propKey, raw);
  console.log(propKey + ' を設定しました（末尾4文字: ' + raw.slice(-4) + '）');
  return { ok: true, prop: propKey, tail: raw.slice(-4) };
}

function wkSetupAiKeyMunin() { return wkSetupAiKey_('ムニン'); }
function wkSetupAiKeyHugin() { return wkSetupAiKey_('フギン'); }
function wkSetupAiKeyClaude() { return wkSetupAiKey_('Claude'); }
function wkSetupAiKeyClaudeCode() { return wkSetupAiKey_('Claude Code'); }
function wkSetupAiKeyGemini() { return wkSetupAiKey_('Gemini'); }
function wkSetupAiKeyAntigravity() { return wkSetupAiKey_('Antigravity'); }
function wkSetupAiKeyGrok() { return wkSetupAiKey_('Grok'); }
