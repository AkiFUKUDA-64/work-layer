// 作業層API — 台帳.js
// 役割: LockService 直列化＋finally flush()、スプレッドシート「作業層_台帳」＆Drive「AI管理/作業層/」初期化、
//       1000行上限自動拡張・文字列書式固定の読み書き、出来事追記、進捗/<単位id>.md 自動上書き。

/** 書き込みはすべて LockService で直列化し、例外時も含め finally で必ず SpreadsheetApp.flush() 後にロック解放 */
function wkWithLock_(fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(WK_LOCK_MS)) {
    throw wkErr_('LOCK_BUSY', '他の書き込み処理が実行中です。少し待ってからやり直してください');
  }
  try {
    return fn();
  } finally {
    try {
      if (typeof SpreadsheetApp !== 'undefined' && typeof SpreadsheetApp.flush === 'function') {
        SpreadsheetApp.flush();
      }
    } catch (fe) {}
    try { lock.releaseLock(); } catch (le) {}
  }
}

function wkAiRootFolder_() {
  var propId = wkProps_().getProperty(WK_PROP_AI_FOLDER_ID);
  if (propId) {
    try {
      var pf = DriveApp.getFolderById(propId);
      if (pf && (!pf.isTrashed || !pf.isTrashed())) return pf;
    } catch (e) {}
  }
  if (typeof AI_FOLDER_ID !== 'undefined' && AI_FOLDER_ID) {
    return DriveApp.getFolderById(AI_FOLDER_ID);
  }
  var it = DriveApp.getFoldersByName('AI管理');
  if (it.hasNext()) return it.next();
  throw new Error('AI管理フォルダが見つかりません（スクリプトプロパティ AI_FOLDER_ID を設定するかマイドライブに AI管理 を作成してください）');
}

function wkGetOrCreateSubFolder_(parent, name, propKey) {
  var props = wkProps_();
  var saved = props.getProperty(propKey);
  if (saved) {
    try {
      var f = DriveApp.getFolderById(saved);
      if (f && (!f.isTrashed || !f.isTrashed())) return f;
    } catch (e) {}
  }
  var it = parent.getFoldersByName(name);
  var folder = it.hasNext() ? it.next() : parent.createFolder(name);
  props.setProperty(propKey, folder.getId());
  return folder;
}

function wkFolders_() {
  var aiRoot = wkAiRootFolder_();
  var workRoot = wkGetOrCreateSubFolder_(aiRoot, WK_ROOT_FOLDER_NAME, WK_PROP_ROOT_FOLDER_ID);
  var progress = wkGetOrCreateSubFolder_(workRoot, WK_PROGRESS_FOLDER_NAME, WK_PROP_PROGRESS_FOLDER_ID);
  var memory = wkGetOrCreateSubFolder_(workRoot, WK_MEMORY_FOLDER_NAME, WK_PROP_MEMORY_FOLDER_ID);
  return { aiRoot: aiRoot, root: workRoot, progress: progress, memory: memory };
}

function wkGetOrCreateSpreadsheet_() {
  var props = wkProps_();
  var saved = props.getProperty(WK_PROP_SHEET_ID);
  if (saved) {
    try {
      var ss = SpreadsheetApp.openById(saved);
      if (ss) return ss;
    } catch (e) {}
  }
  var folders = wkFolders_();
  var existing = folders.root.getFilesByName(WK_SHEET_NAME);
  if (existing.hasNext()) {
    var f = existing.next();
    props.setProperty(WK_PROP_SHEET_ID, f.getId());
    return SpreadsheetApp.openById(f.getId());
  }
  var created = SpreadsheetApp.create(WK_SHEET_NAME);
  try {
    var file = DriveApp.getFileById(created.getId());
    if (file && file.moveTo) file.moveTo(folders.root);
  } catch (e) {}
  props.setProperty(WK_PROP_SHEET_ID, created.getId());
  return created;
}

/** 1000行上限を超過しないよう必要行を事前に追加してから文字列固定で書き込む */
function wkEnsureRowCapacity_(sh, neededRow) {
  if (typeof sh.getMaxRows === 'function' && typeof sh.insertRowsAfter === 'function') {
    var maxRows = sh.getMaxRows();
    if (neededRow > maxRows) {
      sh.insertRowsAfter(maxRows, Math.max(100, neededRow - maxRows));
    }
  }
}

function wkAppendRow_(sh, arr) {
  var rowIndex = sh.getLastRow() + 1;
  wkEnsureRowCapacity_(sh, rowIndex);
  var clean = arr.map(wkSanitizeCell_);
  var rng = sh.getRange(rowIndex, 1, 1, clean.length);
  if (typeof rng.setNumberFormat === 'function') rng.setNumberFormat('@');
  rng.setValues([clean]);
  return rowIndex;
}

function wkEnsureSheets_(ss) {
  var names = Object.keys(WK_SHEET_SCHEMAS);
  for (var i = 0; i < names.length; i++) {
    var name = names[i];
    var cols = WK_SHEET_SCHEMAS[name];
    var sh = ss.getSheetByName(name);
    if (!sh) sh = ss.insertSheet(name);
    if (sh.getLastRow() === 0) {
      wkAppendRow_(sh, cols);
    }
  }
  var all = ss.getSheets();
  if (all.length > names.length) {
    for (var j = 0; j < all.length; j++) {
      var sname = all[j].getName();
      if (names.indexOf(sname) < 0 && all[j].getLastRow() === 0) {
        try { ss.deleteSheet(all[j]); } catch (e) {}
      }
    }
  }
}

function wkValidateUnit_(u) {
  if (!u || !u.id || !u.name) throw wkErr_('INVALID_UNIT', '単位の id と 名前 は必須です');
  if (WK_FIELDS.indexOf(u.field) < 0) {
    throw wkErr_('INVALID_FIELD', '分野は ' + WK_FIELDS.join('・') + ' のいずれかにしてください: ' + u.field);
  }
  var assignees = wkParseAssignees_(u.assignees);
  if (!assignees.length) throw wkErr_('INVALID_ASSIGNEES', '担当AIを1名以上指定してください');
  if (assignees.length >= 2 && assignees.indexOf('ムニン') < 0) {
    throw wkErr_('MUNIN_REQUIRED', '複数所属の単位にはムニンを含める必要があります: ' + u.name);
  }
  return assignees;
}

function wkSeedUnitsIfEmpty_(ss) {
  var sh = ss.getSheetByName('単位');
  if (sh.getLastRow() > 1) return;
  for (var i = 0; i < WK_INITIAL_UNITS.length; i++) {
    var u = WK_INITIAL_UNITS[i];
    var assignees = wkValidateUnit_(u);
    wkAppendRow_(sh, [u.id, u.field, u.name, wkFormatAssignees_(assignees), '稼働', '']);
  }
}

function wkEnsureMemoryIndex_(folders) {
  var it = folders.memory.getFilesByName(WK_MEMORY_INDEX_NAME);
  if (it.hasNext()) return it.next();
  var header = '# 作業層 共有記憶 索引\n\n<!-- 1行索引: - [M001] (単位id/分野) 要約 | file:M001.md | updated:YYYY-MM-DD -->\n';
  return folders.memory.createFile(WK_MEMORY_INDEX_NAME, header, 'text/markdown');
}

function wkStorage_() {
  var ss = wkGetOrCreateSpreadsheet_();
  wkEnsureSheets_(ss);
  wkSeedUnitsIfEmpty_(ss);
  var folders = wkFolders_();
  wkEnsureMemoryIndex_(folders);
  return { ss: ss, folders: folders };
}

function wkInit() {
  return wkWithLock_(function () {
    var st = wkStorage_();
    var units = wkReadRows_(st.ss, '単位');
    for (var i = 0; i < units.length; i++) {
      wkWriteProgressFile_(st, units[i].id);
    }
    return {
      ok: true,
      sheet_id: st.ss.getId(),
      unit_count: units.length,
      progress_folder_id: st.folders.progress.getId(),
      memory_folder_id: st.folders.memory.getId()
    };
  });
}

function wkRegisterUnit(params) {
  return wkWithLock_(function () {
    var st = wkStorage_();
    wkAssertNoPiiForOwner_([params && params.id, params && params.field, params && params.name, params && params.assignees]);
    var u = {
      id: String((params && params.id) || '').trim(),
      field: String((params && params.field) || '').trim(),
      name: String((params && params.name) || '').trim(),
      assignees: wkParseAssignees_(params && params.assignees)
    };
    var assignees = wkValidateUnit_(u);
    var existing = wkFindById_(st.ss, '単位', u.id);
    if (existing) throw wkErr_('DUPLICATE_UNIT', '既に同じ単位idが存在します: ' + u.id);
    wkAppendRow_(st.ss.getSheetByName('単位'), [u.id, u.field, u.name, wkFormatAssignees_(assignees), '稼働', '']);
    wkAppendEvent_(st.ss, u.id, '', '本人', '単位を登録: ' + u.name);
    wkWriteProgressFile_(st, u.id);
    return { ok: true, unit: wkFindById_(st.ss, '単位', u.id).row };
  });
}

// ---------- シート読み書きヘルパ ----------

function wkReadRows_(ss, sheetName) {
  var sh = ss.getSheetByName(sheetName);
  if (!sh) return [];
  var lastRow = sh.getLastRow();
  var cols = WK_SHEET_SCHEMAS[sheetName];
  if (lastRow <= 1) return [];
  var values = sh.getRange(2, 1, lastRow - 1, cols.length).getValues();
  var rows = [];
  for (var i = 0; i < values.length; i++) {
    var obj = {};
    for (var j = 0; j < cols.length; j++) {
      var val = values[i][j];
      if (val instanceof Date) {
        val = Utilities.formatDate(val, 'Asia/Tokyo', cols[j] === '日付' ? 'yyyy-MM-dd' : "yyyy-MM-dd'T'HH:mm:ssXXX");
      }
      obj[cols[j]] = val == null ? '' : String(val);
    }
    obj._row = i + 2;
    rows.push(obj);
  }
  return rows;
}

function wkFindById_(ss, sheetName, id) {
  var rows = wkReadRows_(ss, sheetName);
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].id === String(id)) return { row: rows[i], rowIndex: rows[i]._row };
  }
  return null;
}

function wkUpdateRow_(ss, sheetName, rowIndex, rowObj) {
  var sh = ss.getSheetByName(sheetName);
  var cols = WK_SHEET_SCHEMAS[sheetName];
  wkEnsureRowCapacity_(sh, rowIndex);
  var arr = [];
  for (var i = 0; i < cols.length; i++) {
    var v = rowObj[cols[i]];
    arr.push(wkSanitizeCell_(v));
  }
  var rng = sh.getRange(rowIndex, 1, 1, cols.length);
  if (typeof rng.setNumberFormat === 'function') rng.setNumberFormat('@');
  rng.setValues([arr]);
}

function wkAppendEvent_(ss, unitId, reqId, actor, what) {
  wkAppendRow_(ss.getSheetByName('出来事'), [wkNowIso_(), String(unitId || ''), String(reqId || ''), String(actor || ''), String(what || '')]);
}

// ---------- Drive 進捗ファイル更新 ----------

function wkFileUrl_(file) {
  if (!file) return '';
  if (typeof file.getUrl === 'function') {
    var u = file.getUrl();
    if (u) return u;
  }
  return 'https://drive.google.com/file/d/' + file.getId() + '/view';
}

function wkWaitingPartner_(req, unit, globalStop) {
  if (globalStop && globalStop.active) return '本人（全体停止中）';
  if (unit && unit['状態'] === '停止') return '本人（単位停止中）';
  if (!req) return 'なし';
  var st = req['状態'];
  if (st === 'あなた待ち' || st === '停止') return '本人';
  if (st === '振り分け待ち') return 'ムニン';
  if (st === '確認中') return 'フギン';
  if (st === '作業中') return req['担当'] || '担当AI';
  return 'なし（完了）';
}

function wkWriteProgressFile_(st, unitId) {
  var uFound = wkFindById_(st.ss, '単位', unitId);
  if (!uFound) return null;
  var u = uFound.row;
  var gs = wkGetGlobalStop_();
  var reqs = wkReadRows_(st.ss, '依頼').filter(function (r) { return r['単位id'] === unitId; });
  reqs.sort(function (a, b) {
    var oa = WK_STATUS_ORDER[a['状態']] != null ? WK_STATUS_ORDER[a['状態']] : 9;
    var ob = WK_STATUS_ORDER[b['状態']] != null ? WK_STATUS_ORDER[b['状態']] : 9;
    if (oa !== ob) return oa - ob;
    return (wkParseMs_(b['更新']) || 0) - (wkParseMs_(a['更新']) || 0);
  });
  var latestReq = reqs[0] || null;
  var events = wkReadRows_(st.ss, '出来事').filter(function (e) {
    return e['単位id'] === unitId || e['単位id'] === 'ALL';
  });
  var recent5 = events.slice(-5).reverse();

  var curStatus = gs.active ? ('全体停止（' + gs.reason + '）')
    : (u['状態'] === '停止' ? ('停止（' + (u['停止理由'] || '理由なし') + '）')
      : (latestReq ? latestReq['状態'] : '待機（稼働）'));
  var nextStep = gs.active ? '本人が原因確認後に全体再開'
    : (u['状態'] === '停止' ? '本人が原因確認後に再開'
      : (latestReq ? (latestReq['次の一手'] || '未設定') : '依頼待ち'));
  var waiting = wkWaitingPartner_(latestReq, u, gs);
  var updated = wkNowIso_();

  var lines = [
    '# 進捗: ' + u['名前'] + ' (' + u.id + ')',
    '',
    '- 分野: ' + u['分野'],
    '- 担当: ' + u['担当'],
    '- 現在の状態: ' + curStatus,
    '- 次の一手: ' + nextStep,
    '- 待っている相手: ' + waiting,
    '- 更新時刻: ' + updated,
    '',
    '## 直近5件の出来事'
  ];
  if (!recent5.length) {
    lines.push('- （まだ出来事はありません）');
  } else {
    for (var i = 0; i < recent5.length; i++) {
      var ev = recent5[i];
      lines.push((i + 1) + '. [' + ev['時刻'] + '] ' + ev['誰が'] + ': ' + ev['何を'] + (ev['依頼id'] ? ' (' + ev['依頼id'] + ')' : ''));
    }
  }
  var content = wkRedactPiiLines_(lines).join('\n') + '\n';
  var fileName = unitId + '.md';
  var it = st.folders.progress.getFilesByName(fileName);
  var file;
  if (it.hasNext()) {
    file = it.next();
    file.setContent(content);
  } else {
    file = st.folders.progress.createFile(fileName, content, 'text/markdown');
  }
  return { file: file, url: wkFileUrl_(file), content: content };
}

function wkReadProgressFile_(st, unitId) {
  var it = st.folders.progress.getFilesByName(unitId + '.md');
  if (!it.hasNext()) return { url: '', content: '' };
  var f = it.next();
  return { url: wkFileUrl_(f), content: f.getBlob().getDataAsString() };
}
