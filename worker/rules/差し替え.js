// gas/ の業務ルールのうち、保存・ロック・応答形式に関わる関数だけを Durable Object 用に差し替える。
// 承認・個人情報検知・停止・振り分けの判断ロジックはここに書かない（gas/ が正本）。
// P.store = 台帳の保存層（src/store.js）、P.run = 実行中コマンドの作業領域（src/engine.js）

// Durable Object は1つずつ順番に処理し、全体を1トランザクションで包むため、ロックは不要
function wkWithLock_(fn) { return fn(); }

function wkStorage_() {
  var ss = { getSheetByName: function (n) { return P.store.sheet(n); } };
  wkSeedUnitsIfEmpty_(ss);
  var folders = { progress: P.store.folder('進捗'), memory: P.store.folder('記憶') };
  wkEnsureMemoryIndex_(folders);
  return { ss: ss, folders: folders };
}

function wkSha256_(s) { return P.sha256(s); }

function wkEnsureRowCapacity_() {}

// 依頼を常に1つだけ持つ単位。何度送っても、完了した後でも、同じ1つに続ける
var WK_SINGLE_UNITS = ['u_aitips'];

/** まとめた依頼の行き先 { 元のid: まとめ先のid }。元の行は台帳に残し、一覧・詳細・記録・受け箱には出さない */
function wkUnified_() { return JSON.parse(P.store.getProp('WORK_UNIFIED') || '{}'); }
function wkUnifiedId_(id) { var m = wkUnified_(); return Object.prototype.hasOwnProperty.call(m, id) ? m[id] : id; }

function wkReadRows_(ss, sheetName) {
  var rows = P.store.readRows(sheetName);
  if (sheetName !== '依頼' || P.run.exporting) return rows;
  var m = wkUnified_();
  return rows.filter(function (r) { return !Object.prototype.hasOwnProperty.call(m, r.id); });
}

function wkFindById_(ss, sheetName, id) {
  var row = P.store.findById(sheetName, sheetName === '依頼' ? wkUnifiedId_(String(id)) : String(id));
  return row ? { row: row, rowIndex: row._row } : null;
}

// SQLite に数式実行は無いので、先頭の ' は付けずに原文のまま保存する。
// （シートも先頭の ' を文字列指定として扱い、読み返すと原文になる。承認hashの計算側は gas/ のまま無害化する）
function wkAppendRow_(sh, arr) { return P.store.append(sh.name, arr); }

function wkUpdateRow_(ss, sheetName, rowIndex, rowObj) { P.store.update(sheetName, rowIndex, rowObj); }

// Drive は使わない。進捗本文は wk_unit / wk_next の progress_md で返す
function wkFileUrl_() { return ''; }

function wkJson_(obj) { return obj; }
function wkEmpty_() { return null; }

function wkHome(params) {
  var home = gas_wkHome(params);
  home.requests.forEach(function (r) {
    r.last_event = P.store.lastEventOf(r.id);
    r.ai_received = r.assignee ? P.store.receivedBy(r.id, r.assignee) : null;
    var c = P.chat ? P.chat.summary(r.id) : null;
    if (c) r.chat = c;
  });
  home.units.forEach(function (u) { if (WK_SINGLE_UNITS.indexOf(u.id) >= 0) u.single = true; });
  home.stream_seq = P.store.seq();
  return home;
}

// 1つだけの単位では、2つ目の依頼を作らず、今ある1つへ続きとして送る
function wkSubmit(params) {
  params = params || {};
  var only = P.chat ? P.chat.only(params.unit_id) : '';
  if (!only) return gas_wkSubmit(params);
  wkAssertNoPiiForOwner_([params.unit_id, params.body, params.next_step]);
  if (!String(params.body || '').trim()) throw wkErr_('BODY_REQUIRED', '依頼内容を入力してください');
  P.chat.send({ request_id: only, text: params.body });
  var r = wkFindById_(null, '依頼', only).row;
  return {
    ok: true, joined: true, progress_url: '',
    request: { id: r.id, unit_id: r['単位id'], body: r['本文'], status: r['状態'], assignee: r['担当'], next_step: r['次の一手'], start_count: 0, fail_streak: 0, created_at: r['作成'], updated_at: r['更新'] }
  };
}

// 画面の組み立てのたびに30分超通知を判定しない（本人が一覧を開いた時と、予約した時刻だけ判定する）
function wkCheckOverdueRouting_(ss) { return P.run.projecting ? [] : gas_wkCheckOverdueRouting_(ss); }

function wkNext(params, ai) {
  // 会話は常駐サーバーだけが起動する。従来の受け箱からも始めると二重に作業するため渡さない（掲示板で呼ぶ席だけは渡す）
  var board = wkSeat_(ai).via === 'board';
  if (P.chat && !board && P.chat.threads.has(String((params && params.request_id) || '').trim())) throw wkErr_('CHAT_THREAD', 'この依頼は常駐サーバーが直接起動します');
  var res = gas_wkNext(params, ai);
  res.items = (res.items || []).filter(function (it) { return !P.chat || !P.chat.threads.has(it.id) || (board && !P.chat.runOf(it.id)); }); // 直接動かしている最中の会話は渡さない
  var st = wkStorage_();
  (res.items || []).forEach(function (it) {
    var talk = P.chat ? P.chat.boardBody(it.id) : '';
    if (talk) { it.body = talk; it.chat = true; it.version = P.chat.version(it.id); it.reply_note = it.status === '作業中' ? '会話の返答は wk_reply に request_id・version・text を渡す' : ''; }
    it.progress_md = wkReadProgressFile_(st, it.unit_id).content;
    P.store.markReceived(it.id, ai, wkNowIso_());
  });
  return res;
}

// ---------- 追加: 作業中の進捗報告（状態・担当・更新時刻は変えない。停滞判定や30分超判定を延ばさないため） ----------
WK_AI_ACTIONS.push('wk_progress', 'wk_inbox', 'wk_reply');
WK_OWNER_ACTIONS.push('wk_chat_send', 'wk_chat_stop', 'wk_chat_answer', 'wk_chat_open', 'wk_chat_paste');

function wkDispatchAi_(action, params, ai) {
  if (action === 'wk_progress') return wkProgress(params, ai);
  // 常駐サーバーを通らない席だけが使う（会話の受け取りと返答）
  if (action === 'wk_inbox' || action === 'wk_reply') {
    if (!wkSeat_(ai).via) throw wkErr_('FORBIDDEN_ROLE', 'この席では使えません');
    return action === 'wk_inbox' ? P.chat.inbox(ai) : P.chat.reply(params || {}, ai);
  }
  return gas_wkDispatchAi_(action, params, ai);
}

function wkProgress(params, ai) {
  params = params || {};
  var st = wkStorage_();
  var reqId = String(params.request_id || '').trim();
  var text = String(params.text || '').replace(/\s+/g, ' ').trim();
  var rf = reqId ? wkFindById_(st.ss, '依頼', reqId) : null;
  var piiStop = wkGuardPiiOrStop_(st, [params.request_id, params.text], ai, rf ? rf.row['単位id'] : '', reqId);
  if (piiStop) return piiStop;
  if (wkGetGlobalStop_().active) throw wkErr_('GLOBAL_STOPPED', '全体停止中のため進捗を受け付けられません');
  if (!reqId) throw wkErr_('REQUEST_REQUIRED', 'request_id が必要です');
  if (!text) throw wkErr_('INVALID_PARAMS', 'text が必要です');
  if (!rf) throw wkErr_('REQUEST_NOT_FOUND', '依頼が見つかりません');
  var r = rf.row;
  if (r['担当'] !== ai) throw wkErr_('FORBIDDEN_ASSIGNEE', 'この依頼の担当AI（' + r['担当'] + '）のみ進捗を報告できます');
  if (['作業中', '確認中', '振り分け待ち'].indexOf(r['状態']) < 0) {
    throw wkErr_('INVALID_STATE', '進行中の依頼のみ進捗を報告できます（現在の状態: ' + r['状態'] + '）');
  }
  var uf = wkFindById_(st.ss, '単位', r['単位id']);
  if (uf && uf.row['状態'] === '停止') throw wkErr_('UNIT_STOPPED', '単位が停止中のため進捗を受け付けられません');
  wkAppendEvent_(st.ss, r['単位id'], reqId, ai, '進捗: ' + text.slice(0, 300));
  return { ok: true, request_id: reqId };
}
