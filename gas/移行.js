// 作業層API — 移行.js
// 役割: Cloudflare版（Worker + Durable Object）への台帳移行・件数照合・書き戻し・GAS側の書込凍結。
// ・エディタから引数なしで実行する。秘密値はスクリプトプロパティのみに置き、ログ・書き出しデータへ含めない。
// ・wkLedgerExport_ / wkLedgerDigest_ は Worker 側にも同じコードが取り込まれ、両側の件数と指紋を同じ計算で比べる。

var WK_PROP_WORKER_URL = 'WORKER_API_URL';
var WK_PROP_WORKER_MIGRATION_KEY = 'WORKER_MIGRATION_KEY';
var WK_PROP_FROZEN = 'WORK_LEDGER_FROZEN';
var WK_LEDGER_FORMAT = 'work-layer-ledger/1';
var WK_FROZEN_READ_ACTIONS = ['login', 'logout', 'wk_home', 'wk_unit', 'wk_records', 'wk_graph', 'wk_memory_open', 'wk_bridge_ops', 'wk_bridge_rules'];

/** 凍結中（移行後）に書込系アクションを拒否する。二重台帳を防ぐための入口ガード */
function wkFrozenReject_(action) {
  if (wkProps_().getProperty(WK_PROP_FROZEN) !== '1') return null;
  if (WK_FROZEN_READ_ACTIONS.indexOf(String(action || '')) >= 0) return null;
  return {
    ok: false,
    code: 'LEDGER_MOVED',
    error: '台帳はCloudflare版へ移行済みのため、こちらには書き込めません。画面を再読み込みするか、接続先を新しいAPIへ変更してください'
  };
}

// ---------- 書き出しと指紋（GAS / Worker 共通） ----------

function wkLedgerExport_(st) {
  var sheets = {};
  Object.keys(WK_SHEET_SCHEMAS).forEach(function (name) {
    var cols = WK_SHEET_SCHEMAS[name];
    sheets[name] = wkReadRows_(st.ss, name).map(function (r) {
      return cols.map(function (c) { return r[c]; });
    });
  });
  // 承認の台帳外証明（本人承認の記録・中身の指紋）。未処理のカードだけが持つ。これが無いと移行後に改ざん扱いになる
  var gateMeta = {};
  sheets['承認'].forEach(function (row) {
    var raw = wkProps_().getProperty(WK_PROP_GATE_META_PREFIX + row[0]);
    if (raw) gateMeta[row[0]] = raw;
  });
  var props = {};
  [WK_PROP_GLOBAL_STOP, WK_PROP_OVERDUE_NOTIFIED, WK_PROP_UNIT_FAILS].forEach(function (k) {
    var raw = wkProps_().getProperty(k);
    if (raw) props[k] = raw;
  });
  var memory = {};
  var it = st.folders.memory.getFiles();
  while (it.hasNext()) {
    var f = it.next();
    if (/\.md$/.test(f.getName())) memory[f.getName()] = f.getBlob().getDataAsString();
  }
  return { format: WK_LEDGER_FORMAT, exported_at: wkNowIso_(), sheets: sheets, gate_meta: gateMeta, props: props, memory: memory };
}

/** 件数・状態別件数・内容の指紋。両側で完全一致すれば、行の欠落・重複・順序違い・文字化けが無い */
function wkLedgerDigest_(exp) {
  function sortedPairs(o) { return Object.keys(o).sort().map(function (k) { return [k, o[k]]; }); }
  function tally(name) {
    var idx = WK_SHEET_SCHEMAS[name].indexOf('状態'), out = {};
    exp.sheets[name].forEach(function (r) { out[r[idx]] = (out[r[idx]] || 0) + 1; });
    return out;
  }
  var lines = {};
  Object.keys(WK_SHEET_SCHEMAS).forEach(function (name) {
    // 数式よけの先頭 ' はシートの読み書きで付いたり外れたりするため、付けた形に揃えてから比べる
    var rows = exp.sheets[name].map(function (r) { return r.map(wkSanitizeCell_); });
    lines[name] = { count: rows.length, sha256: wkSha256_(JSON.stringify(rows)) };
    if (WK_SHEET_SCHEMAS[name].indexOf('状態') >= 0) lines[name].by_status = tally(name);
  });
  lines['承認の証明'] = { count: Object.keys(exp.gate_meta).length, sha256: wkSha256_(JSON.stringify(sortedPairs(exp.gate_meta))) };
  lines['停止・通知済み記録'] = { count: Object.keys(exp.props).length, sha256: wkSha256_(JSON.stringify(sortedPairs(exp.props))) };
  lines['記憶ファイル'] = { count: Object.keys(exp.memory).length, sha256: wkSha256_(JSON.stringify(sortedPairs(exp.memory))) };
  return lines;
}

function wkLedgerCompare_(a, b) {
  return Object.keys(a).map(function (name) {
    var x = a[name], y = b[name] || { count: null, sha256: '' };
    return { name: name, from: x.count, to: y.count, same: x.count === y.count && x.sha256 === y.sha256 };
  });
}

// ---------- ここから GAS エディタで本人が実行する関数 ----------

function wkMigrateCall_(path, payload) {
  var url = String(wkProps_().getProperty(WK_PROP_WORKER_URL) || '').replace(/\/+$/, '');
  var key = String(wkProps_().getProperty(WK_PROP_WORKER_MIGRATION_KEY) || '');
  if (!/^https:\/\//.test(url) || key.length < 32) {
    throw new Error('スクリプトプロパティ ' + WK_PROP_WORKER_URL + ' と ' + WK_PROP_WORKER_MIGRATION_KEY + '（32文字以上）を設定してください');
  }
  var res = UrlFetchApp.fetch(url + path, {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + key },
    payload: JSON.stringify(payload || {}),
    muteHttpExceptions: true
  });
  var body;
  try { body = JSON.parse(res.getContentText()); } catch (e) { body = null; }
  if (res.getResponseCode() !== 200 || !body || !body.ok) {
    throw new Error('Worker応答エラー (HTTP ' + res.getResponseCode() + '): ' + ((body && body.error) || '応答を読めません'));
  }
  return body.data;
}

function wkMigrateLog_(title, rows) {
  var allSame = rows.every(function (r) { return r.same; });
  console.log(title + ': ' + (allSame ? '全項目一致' : '不一致あり（切り替えないでください）') + '\n' +
    rows.map(function (r) { return (r.same ? 'OK ' : 'NG ') + r.name + ': ' + r.from + ' → ' + r.to; }).join('\n'));
  return { ok: allSame, rows: rows };
}

/** 手順1: GAS側の書込を止める（閲覧は可能） */
function wkMigrateFreeze() { wkProps_().setProperty(WK_PROP_FROZEN, '1'); console.log('GAS台帳を書込凍結しました'); return { ok: true, frozen: true }; }
/** 戻すとき: GAS側の書込を再開する */
function wkMigrateUnfreeze() { wkProps_().deleteProperty(WK_PROP_FROZEN); console.log('GAS台帳の書込を再開しました'); return { ok: true, frozen: false }; }

/** 手順2: 台帳をWorkerへ送り、続けて照合する。Worker側に既に書込があれば拒否される */
function wkMigratePush() { return wkMigratePush_(false); }
/** リハーサルのやり直し用: Worker側の内容を捨てて入れ直す */
function wkMigratePushReplace() { return wkMigratePush_(true); }

function wkMigratePush_(replace) {
  var exp = wkWithLock_(function () { return wkLedgerExport_(wkStorage_()); });
  wkMigrateCall_('/admin/import', { ledger: exp, replace: replace === true });
  return wkMigrateVerify();
}

/** 手順3: 件数と指紋の照合（何度実行してもよい。書込なし） */
function wkMigrateVerify() {
  var local = wkWithLock_(function () { return wkLedgerDigest_(wkLedgerExport_(wkStorage_())); });
  return wkMigrateLog_('照合（GAS → Worker）', wkLedgerCompare_(local, wkMigrateCall_('/admin/digest')));
}

/** 切り戻し: Workerで増えた分をスプレッドシートへ書き戻す（実行前に台帳の控えを自動作成） */
function wkMigratePullBack() {
  var exp = wkMigrateCall_('/admin/export');
  if (!exp || exp.format !== WK_LEDGER_FORMAT) throw new Error('書き出し形式が違います');
  // シートの1セル上限を超える文章があると途中で失敗するため、消す前に確かめる
  Object.keys(WK_SHEET_SCHEMAS).forEach(function (name) {
    exp.sheets[name].forEach(function (r, i) {
      if (r.some(function (v) { return String(v).length > 49000; })) throw new Error(name + ' の ' + (i + 2) + ' 行目が1セルの上限を超えるため、書き戻しを中止しました（シートは変更していません）');
    });
  });
  return wkWithLock_(function () {
    var st = wkStorage_();
    DriveApp.getFileById(st.ss.getId()).makeCopy(WK_SHEET_NAME + '_控え_' + wkNowIso_().replace(/[:+]/g, ''), st.folders.root);
    var oldGates = wkReadRows_(st.ss, '承認');
    Object.keys(WK_SHEET_SCHEMAS).forEach(function (name) {
      var sh = st.ss.getSheetByName(name);
      var width = WK_SHEET_SCHEMAS[name].length;
      var last = sh.getLastRow();
      if (last > 1) sh.getRange(2, 1, last - 1, width).clearContent();
      var rows = exp.sheets[name];
      if (!rows.length) return;
      wkEnsureRowCapacity_(sh, rows.length + 1);
      var rng = sh.getRange(2, 1, rows.length, width);
      rng.setNumberFormat('@');
      rng.setValues(rows.map(function (r) { return r.map(wkSanitizeCell_); }));
    });
    oldGates.forEach(function (g) { wkCleanupGateMeta_(g.id); });
    Object.keys(exp.gate_meta).forEach(function (id) { wkProps_().setProperty(wkGateMetaKey_(id), exp.gate_meta[id]); });
    [WK_PROP_GLOBAL_STOP, WK_PROP_OVERDUE_NOTIFIED, WK_PROP_UNIT_FAILS].forEach(function (k) {
      if (exp.props[k]) wkProps_().setProperty(k, exp.props[k]);
      else wkProps_().deleteProperty(k);
    });
    Object.keys(exp.memory).forEach(function (name) {
      var it = st.folders.memory.getFilesByName(name);
      if (it.hasNext()) it.next().setContent(exp.memory[name]);
      else st.folders.memory.createFile(name, exp.memory[name], 'text/markdown');
    });
    SpreadsheetApp.flush();
    var units = wkReadRows_(st.ss, '単位');
    for (var i = 0; i < units.length; i++) wkWriteProgressFile_(st, units[i].id);
    return wkMigrateLog_('照合（Worker → GAS）', wkLedgerCompare_(wkLedgerDigest_(exp), wkLedgerDigest_(wkLedgerExport_(st))));
  });
}
