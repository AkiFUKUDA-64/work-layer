// 作業層API — 記憶.js
// 役割: Drive「AI管理/作業層/記憶/索引.md」と項目本文の読み書き（ムニン専用・本人承認不要）、
//       各AIからの候補の受付（採否はムニン）、使った記憶の記録、関連記憶最大10行添付、
//       サイドチャット（＝単位。1つの案件）どうしの共有の強さ S(a,b) の計算、記憶グラフ用データ生成。
//       期間つきの事実（補助索引）は 事実.js。

function wkParseMemoryIndex_(text) {
  var lines = String(text || '').split(/\r?\n/);
  var entries = [];
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    var m = line.match(/^-\s*\[([^\]]+)\]\s*\(([^/)]+)\/([^)]+)\)\s*(.+?)\s*\|\s*file:([^\s|]+)\s*\|\s*updated:(\d{4}-\d{2}-\d{2})/);
    if (m) {
      entries.push({
        id: m[1].trim(),
        unit_id: m[2].trim(),
        field: m[3].trim(),
        summary: m[4].trim(),
        file: m[5].trim(),
        updated: m[6].trim(),
        line: line
      });
    }
  }
  return entries;
}

function wkListMemories_(st) {
  var idxFile = wkEnsureMemoryIndex_(st.folders);
  return wkParseMemoryIndex_(idxFile.getBlob().getDataAsString());
}

/**
 * サイドチャットへ渡す記憶。同じサイドチャット → 同じ分野 の順。text（依頼の文）があれば、内容の近いものを先にし、
 * ほかの分野でも近いものは加える。過去のものになった記憶は渡さない。
 */
function wkRelatedMemories_(st, unitId, field, limit, text) {
  var all = wkListMemories_(st), facts = wkReadFacts_(st), past = wkPastMemories_(facts, wkTodayJst_());
  var score = text ? wkSimilarity_(text, wkMemoryDocs_(st, all, facts, false)) : {};
  var rank = {};
  all.forEach(function (m) {
    var near = score[m.id] || 0;
    rank[m.id] = m.unit_id === unitId ? 2 + near : field && m.field === field ? 1 + near : near >= 0.3 ? near : 0;
  });
  return all.filter(function (m) { return rank[m.id] > 0 && !past[m.id]; })
    .sort(function (a, b) { return rank[b.id] - rank[a.id]; }).slice(0, limit || WK_MEMORY_ATTACH_MAX);
}

// ---------- 記憶の候補（各AIが出し、ムニンが採否を決めて書く） ----------
// 候補.md の1行 = 1件: - [C001] (単位id/分野) 要約 | by:AI | req:依頼id | target:記憶id | at:YYYY-MM-DD | detail:"JSON文字列"
// 事実が添えられた候補は、次の行に - facts [C001] JSON配列 が続く（前の版はこの行を読み飛ばすだけで、候補は壊れない）

function wkCandidateFile_(st) {
  var it = st.folders.memory.getFilesByName(WK_CANDIDATE_NAME);
  return it.hasNext() ? it.next() : null;
}

function wkReadCandidates_(st) {
  var f = wkCandidateFile_(st), text = f ? f.getBlob().getDataAsString() : '';
  var next = text.match(/<!-- next:(\d+) -->/);
  var items = [];
  text.split(/\r?\n/).forEach(function (line) {
    var fx = line.match(/^- facts \[(C\d+)\] (\[.*\])$/), owner = fx ? items.filter(function (x) { return x.id === fx[1]; })[0] : null;
    if (owner) { try { owner.facts = JSON.parse(fx[2]); } catch (e) { owner.facts = []; } return; }
    var m = line.match(/^- \[(C\d+)\] \(([^\/)]+)\/([^)]+)\) (.+?) \| by:([^|]*) \| req:(\S*) \| target:(\S*) \| at:(\d{4}-\d{2}-\d{2}) \| detail:(".*")$/);
    if (!m) return;
    var detail = '';
    try { detail = JSON.parse(m[9]); } catch (e) { detail = ''; }
    items.push({ id: m[1], unit_id: m[2], field: m[3], summary: m[4], by: m[5].trim(), request_id: m[6], target_id: m[7], at: m[8], body: detail });
  });
  return { next: next ? Number(next[1]) : 1, items: items };
}

function wkSaveCandidates_(st, c) {
  var text = '# 作業層 記憶の候補（採否はムニン）\n<!-- next:' + c.next + ' -->\n\n' + c.items.map(function (x) {
    return '- [' + x.id + '] (' + x.unit_id + '/' + x.field + ') ' + x.summary + ' | by:' + x.by + ' | req:' + x.request_id + ' | target:' + x.target_id + ' | at:' + x.at + ' | detail:' + JSON.stringify(x.body) +
      (x.facts && x.facts.length ? '\n- facts [' + x.id + '] ' + JSON.stringify(x.facts) : '');
  }).join('\n') + '\n';
  var f = wkCandidateFile_(st);
  if (f) f.setContent(text); else st.folders.memory.createFile(WK_CANDIDATE_NAME, text, 'text/markdown');
}

function wkOneLine_(s, max) {
  return String(s == null ? '' : s).replace(/[\r\n]+/g, ' ').replace(/\|/g, '｜').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** 候補を受け付ける。同じ単位に同じ要約の記憶・候補があれば重ねない。戻り値は受け付けた候補id */
function wkAddCandidates_(st, list, ai, unitId, field, reqId) {
  var c = wkReadCandidates_(st), memories = wkListMemories_(st), added = [];
  (list || []).slice(0, 5).forEach(function (raw) {
    var o = raw && typeof raw === 'object' ? raw : { summary: raw };
    var summary = wkOneLine_(o.summary || o.text || o.body, 200);
    if (!summary || c.items.length >= WK_CANDIDATE_MAX) return;
    var same = function (x) { return x.unit_id === unitId && x.summary === summary; };
    if (c.items.some(same) || memories.some(same)) return;
    var target = String(o.target_id || '').trim();
    if (!memories.some(function (m) { return m.id === target; })) target = '';
    var id = 'C' + ('000' + c.next).slice(-Math.max(3, String(c.next).length));
    c.next++;
    var item = { id: id, unit_id: unitId, field: field, summary: summary, by: ai, request_id: reqId || '', target_id: target, at: wkTodayJst_(), body: String(o.body || o.detail || '').slice(0, 2000) };
    var facts = wkCheckCandidateFacts_(st, o.facts);
    if (facts.length) item.facts = facts;
    c.items.push(item);
    added.push(id);
  });
  if (added.length) wkSaveCandidates_(st, c);
  return added;
}

/** 使った記憶を記録する。索引に無いidは数えない（強さの計算に実在しない記憶が混ざらないように）。形式不正は全体を断る */
function wkRecordMemoryUse_(st, ids, ai, reqId) {
  var known = {}, valid = [], unknown = [], seen = {}, written = 0;
  wkListMemories_(st).forEach(function (m) { known[m.id] = true; });
  (ids || []).forEach(function (raw) {
    var id = String(raw || '').trim();
    if (!id || seen[id]) return;
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) throw wkErr_('INVALID_MEMORY_ID', '記憶idの形式が不正です: ' + id.slice(0, 20));
    seen[id] = true;
    (known[id] ? valid : unknown).push(id);
  });
  var today = wkTodayJst_(), sh = st.ss.getSheetByName('記憶使用'), done = {};
  wkReadRows_(st.ss, '記憶使用').forEach(function (r) { if (r['日付'] === today && r['AI'] === ai && r['依頼id'] === reqId) done[r['記憶id']] = true; });
  valid.forEach(function (id) { if (!done[id]) { wkAppendRow_(sh, [today, ai, id, reqId]); written++; } });
  return { valid: valid, unknown: unknown, written: written };
}

function wkMemoryText_(st, m) {
  var it = st.folders.memory.getFilesByName(m.file);
  return it.hasNext() ? it.next().getBlob().getDataAsString() : m.summary;
}

/** 先頭の見出しと属性を除いた本文 */
function wkMemoryBody_(st, m) {
  return wkMemoryText_(st, m).replace(/^# .*\n+(?:- .*\n)*\n*/, '').trim();
}

/** どのAIも使える。候補を1件出す（記憶には書かない） */
function wkPropose(params, ai) {
  return wkWithLock_(function () {
    params = params || {};
    var st = wkStorage_();
    var reqId = String(params.request_id || '').trim(), unitId = String(params.unit_id || '').trim();
    var rf = reqId ? wkFindById_(st.ss, '依頼', reqId) : null;
    if (rf) unitId = rf.row['単位id'];
    var piiStop = wkGuardPiiOrStop_(st, [params.summary, params.body, params.target_id, params.unit_id, params.request_id, params.facts], ai, unitId, reqId);
    if (piiStop) return piiStop;
    if (wkGetGlobalStop_().active) throw wkErr_('GLOBAL_STOPPED', '全体停止中のため候補を受け付けられません');
    if (reqId && !rf) throw wkErr_('REQUEST_NOT_FOUND', '依頼が見つかりません');
    var uf = wkFindById_(st.ss, '単位', unitId);
    if (!uf) throw wkErr_('UNIT_NOT_FOUND', '単位が見つかりません');
    if (!wkOneLine_(params.summary, 200)) throw wkErr_('INVALID_PARAMS', 'summary は必須です');
    var added = wkAddCandidates_(st, [params], ai, unitId, uf.row['分野'], reqId);
    if (added.length) wkAppendEvent_(st.ss, unitId, reqId, ai, '記憶の候補: ' + added[0] + ' (' + wkOneLine_(params.summary, 60) + ')');
    return { ok: true, candidate_id: added[0] || '', accepted: added.length > 0, reason: added.length ? '' : '同じ内容が既にあるか、候補がいっぱいです' };
  });
}

/** どのAIも使える。記憶の本文を開き、使った記憶として記録する */
function wkRecall(params, ai) {
  return wkWithLock_(function () {
    params = params || {};
    var st = wkStorage_(), reqId = String(params.request_id || '').trim();
    var ids = (Array.isArray(params.ids) ? params.ids : [params.id]).slice(0, WK_MEMORY_ATTACH_MAX);
    var piiStop = wkGuardPiiOrStop_(st, [params.ids, params.id, params.request_id], ai, '', reqId);
    if (piiStop) return piiStop;
    if (wkGetGlobalStop_().active) throw wkErr_('GLOBAL_STOPPED', '全体停止中です');
    var peek = params.peek === true && ai === 'ムニン'; // 整理のための読み取りは「使った」に数えない
    if (!peek && !wkFindById_(st.ss, '依頼', reqId)) throw wkErr_('REQUEST_NOT_FOUND', '依頼が見つかりません');
    if (!peek) ids = wkRecordMemoryUse_(st, ids, ai, reqId).valid;
    var facts = wkReadFacts_(st), today = wkTodayJst_(), past = wkPastMemories_(facts, today);
    var out = wkListMemories_(st).filter(function (m) { return ids.indexOf(m.id) >= 0; }).map(function (m) {
      return { id: m.id, summary: m.summary, updated: m.updated, past: past[m.id] || '', text: wkMemoryText_(st, m).trim() + wkMemoryStateNote_(st, facts, m.id, today) };
    });
    if (!out.length) throw wkErr_('MEMORY_NOT_FOUND', 'その記憶は索引にありません');
    return { ok: true, memories: out };
  });
}

/** 本人が記憶・候補の中身を読む */
function wkMemoryOpen(params) {
  var st = wkStorage_(), id = String((params && params.id) || '').trim();
  var c = wkReadCandidates_(st).items.filter(function (x) { return x.id === id; })[0];
  if (c) return { id: c.id, summary: c.summary, text: c.body || c.summary, facts: c.facts || [] };
  var m = wkListMemories_(st).filter(function (x) { return x.id === id; })[0];
  if (!m) throw wkErr_('MEMORY_NOT_FOUND', '記憶が見つかりません');
  return { id: m.id, summary: m.summary, text: wkMemoryBody_(st, m) + wkMemoryStateNote_(st, wkReadFacts_(st), m.id, wkTodayJst_()) };
}

// ---------- 記憶共有グラフの強さ計算 ----------

function wkDateDiffDays_(todayYmd, pastYmd) {
  var t = Date.parse(String(todayYmd) + 'T00:00:00+09:00');
  var p = Date.parse(String(pastYmd) + 'T00:00:00+09:00');
  if (isNaN(t) || isNaN(p)) return 0;
  return Math.max(0, Math.round((t - p) / 86400000));
}

/** keyOf(row) = 数える主体。サイドチャットごとに数えるときは依頼の単位idを返す。省くと使ったAIの名前 */
function wkComputeMemoryStrength_(usageRows, todayYmd, keyOf) {
  todayYmd = todayYmd || wkTodayJst_();
  var seen = {};
  var u = {};
  var memAis = {};
  var aiSet = {};
  for (var i = 0; i < usageRows.length; i++) {
    var row = usageRows[i];
    var day = String(row['日付'] || row.date || '').slice(0, 10);
    var ai = keyOf ? keyOf(row) : String(row['AI'] || row.ai || '').trim();
    var mem = String(row['記憶id'] || row.memory_id || '').trim();
    if (!day || !ai || !mem) continue;
    var dedupKey = ai + '\u0000' + mem + '\u0000' + day;
    if (seen[dedupKey]) continue;
    seen[dedupKey] = true;
    var days = wkDateDiffDays_(todayYmd, day);
    var w = Math.pow(0.5, days / WK_HALF_LIFE_DAYS);
    if (!u[ai]) u[ai] = {};
    u[ai][mem] = (u[ai][mem] || 0) + w;
    if (!memAis[mem]) memAis[mem] = {};
    memAis[mem][ai] = true;
    aiSet[ai] = true;
  }

  function pairStrength(a, b) {
    var ua = u[a] || {};
    var ub = u[b] || {};
    var mems = {};
    Object.keys(ua).forEach(function (m) { mems[m] = true; });
    Object.keys(ub).forEach(function (m) { mems[m] = true; });
    var keys = Object.keys(mems);
    if (!keys.length) return { measured: false, strength: null, label: '未計測' };
    var num = 0, den = 0;
    for (var j = 0; j < keys.length; j++) {
      var m = keys[j];
      var va = ua[m] || 0;
      var vb = ub[m] || 0;
      num += Math.min(va, vb);
      den += Math.max(va, vb);
    }
    if (den <= 0) return { measured: false, strength: null, label: '未計測' };
    var raw = num / den;
    return {
      measured: true,
      strength: Number(raw.toFixed(3)),
      raw: raw,
      label: raw.toFixed(3)
    };
  }

  return { u: u, memAis: memAis, ais: Object.keys(aiSet), pairStrength: pairStrength };
}

/** 使用記録の行 → サイドチャット（依頼の単位id）。依頼が見つからない古い行は '' */
function wkUsageUnitOf_(st) {
  var cache = {};
  return function (row) {
    var id = String(row['依頼id'] || '').trim();
    if (!Object.prototype.hasOwnProperty.call(cache, id)) { var rf = id ? wkFindById_(st.ss, '依頼', id) : null; cache[id] = rf ? rf.row['単位id'] : ''; }
    return cache[id];
  };
}

/**
 * サイドチャットどうしの共有。strength = 両方が同じ記憶を使った（強さ0〜1）。
 * handoff = 片方で書かれた記憶を、もう片方が使った（両方で使うまでは強さを出さない）。
 */
function wkChatGraph_(st, units, usage, memories, todayYmd) {
  var unitOf = wkUsageUnitOf_(st), calc = wkComputeMemoryStrength_(usage, todayYmd, unitOf), edges = [], home = {};
  memories.forEach(function (m) { home[m.id] = m.unit_id; });
  var usedIn = function (mid) { return Object.keys(calc.memAis[mid] || {}); };
  for (var i = 0; i < units.length; i++) {
    for (var j = i + 1; j < units.length; j++) {
      var a = units[i].id, b = units[j].id, ua = calc.u[a] || {}, ub = calc.u[b] || {};
      var shared = Object.keys(ua).filter(function (m) { return ub[m]; });
      var handed = Object.keys(ub).filter(function (m) { return !ua[m] && home[m] === a; }).concat(Object.keys(ua).filter(function (m) { return !ub[m] && home[m] === b; }));
      if (!shared.length && !handed.length) continue;
      var s = shared.length ? calc.pairStrength(a, b) : { measured: false, strength: null, label: '受け渡しのみ' };
      edges.push({ a: a, b: b, measured: s.measured, strength: s.strength, label: s.label, kind: shared.length ? 'strength' : 'handoff', shared_memories: shared.sort(), handed_memories: handed.sort() });
    }
  }
  return {
    usedIn: usedIn, edges: edges,
    unplaced: usage.filter(function (r) { return !unitOf(r); }).length,
    chats: units.map(function (u) {
      return {
        id: u.id, name: u['名前'], field: u['分野'], assignees: wkParseAssignees_(u['担当']),
        written: memories.filter(function (m) { return m.unit_id === u.id; }).length, used: Object.keys(calc.u[u.id] || {}).sort(),
        usage_total: Number(Object.keys(calc.u[u.id] || {}).reduce(function (n, m) { return n + calc.u[u.id][m]; }, 0).toFixed(3))
      };
    })
  };
}

function wkGraph(params) {
  params = params || {};
  var st = wkStorage_();
  var units = wkReadRows_(st.ss, '単位');
  var usage = wkReadRows_(st.ss, '記憶使用');
  var memories = wkListMemories_(st);
  var todayYmd = String(params.today || '') || wkTodayJst_();

  var chat = wkChatGraph_(st, units, usage, memories, todayYmd);
  var facts = wkReadFacts_(st), past = wkPastMemories_(facts, todayYmd);

  // ここから ais / ai_edges / ai_memory_edges まで: 前の版の画面が読む項目（AIごとの集計）。前の版が使われなくなったら外す
  var calc = wkComputeMemoryStrength_(usage, todayYmd);

  var aiMap = {};
  for (var i = 0; i < units.length; i++) {
    var u = units[i];
    var list = wkParseAssignees_(u['担当']);
    for (var j = 0; j < list.length; j++) {
      var a = list[j];
      if (!aiMap[a]) aiMap[a] = { id: a, name: a, units: [], fields: {}, usage_total: 0 };
      aiMap[a].units.push(u.id);
      aiMap[a].fields[u['分野']] = true;
    }
  }
  calc.ais.forEach(function (a) {
    if (!aiMap[a]) aiMap[a] = { id: a, name: a, units: [], fields: {}, usage_total: 0 };
  });
  Object.keys(calc.u).forEach(function (a) {
    var sum = 0;
    Object.keys(calc.u[a]).forEach(function (m) { sum += calc.u[a][m]; });
    aiMap[a].usage_total = Number(sum.toFixed(3));
  });
  var aiNames = Object.keys(aiMap).sort();

  var memMap = {};
  memories.forEach(function (m) {
    memMap[m.id] = {
      id: m.id,
      summary: m.summary,
      unit_id: m.unit_id,
      field: m.field,
      updated: m.updated,
      used_in: chat.usedIn(m.id),
      past: past[m.id] || '',
      used_by: Object.keys(calc.memAis[m.id] || {}),
      ai_count: Object.keys(calc.memAis[m.id] || {}).length
    };
  });
  Object.keys(calc.memAis).forEach(function (mid) {
    if (!memMap[mid]) {
      memMap[mid] = {
        id: mid,
        summary: mid,
        unit_id: '',
        field: '窓口',
        updated: '',
        used_in: chat.usedIn(mid),
        past: '',
        used_by: Object.keys(calc.memAis[mid]),
        ai_count: Object.keys(calc.memAis[mid]).length
      };
    }
  });
  var memNodes = Object.keys(memMap).map(function (k) { return memMap[k]; });

  var distPairs = {};
  for (var ui = 0; ui < units.length; ui++) {
    var as = wkParseAssignees_(units[ui]['担当']);
    for (var x = 0; x < as.length; x++) {
      for (var y = x + 1; y < as.length; y++) {
        var pair = [as[x], as[y]].sort();
        var pk = pair[0] + '::' + pair[1];
        if (!distPairs[pk]) distPairs[pk] = { a: pair[0], b: pair[1], shared_units: [] };
        distPairs[pk].shared_units.push(units[ui].id);
      }
    }
  }

  var hasUsage = usage.length > 0;
  var aiEdges = [];
  for (var p = 0; p < aiNames.length; p++) {
    for (var q = p + 1; q < aiNames.length; q++) {
      var aName = aiNames[p], bName = aiNames[q];
      var s = calc.pairStrength(aName, bName);
      var dp = distPairs[aName + '::' + bName];
      if (s.measured && s.strength > 0) {
        aiEdges.push({
          a: aName, b: bName,
          measured: true, strength: s.strength, label: s.label,
          kind: 'strength', shared_units: dp ? dp.shared_units : []
        });
      } else if (dp) {
        aiEdges.push({
          a: aName, b: bName,
          measured: false, strength: null, label: '未計測',
          kind: 'distribution', shared_units: dp.shared_units
        });
      }
    }
  }

  var aiMemEdges = [];
  memNodes.forEach(function (mn) {
    if (mn.used_by.length) {
      mn.used_by.forEach(function (aName) {
        aiMemEdges.push({
          ai: aName, memory_id: mn.id,
          measured: true, weight: Number(((calc.u[aName] && calc.u[aName][mn.id]) || 0).toFixed(3))
        });
      });
    } else if (mn.unit_id) {
      var uf = units.filter(function (x) { return x.id === mn.unit_id; })[0];
      if (uf) {
        wkParseAssignees_(uf['担当']).forEach(function (aName) {
          aiMemEdges.push({ ai: aName, memory_id: mn.id, measured: false, weight: null });
        });
      }
    }
  });

  return {
    today: todayYmd,
    measured: hasUsage,
    summary_label: hasUsage ? ('使用記録 ' + usage.length + '件') : '未計測',
    chats: chat.chats,
    chat_edges: chat.edges,
    unplaced_usage: chat.unplaced,
    facts: facts.items.map(function (x) { return wkFactView_(st, x, todayYmd); }),
    memories: memNodes,
    candidates: wkReadCandidates_(st).items,
    ais: aiNames.map(function (a) {
      return { id: a, name: a, units: aiMap[a].units, fields: Object.keys(aiMap[a].fields), usage_total: aiMap[a].usage_total };
    }),
    ai_edges: aiEdges,
    ai_memory_edges: aiMemEdges
  };
}

function wkMemory(params, ai) {
  if (ai !== 'ムニン') throw wkErr_('FORBIDDEN_ROLE', 'wk_memory はムニンのみ実行できます');
  return wkWithLock_(function () {
    params = params || {};
    var st = wkStorage_();
    // 候補から書くときは、指定のない欄を候補の内容で補う
    var candId = String(params.candidate_id || '').trim();
    var cands = candId ? wkReadCandidates_(st) : null;
    var cand = cands ? cands.items.filter(function (x) { return x.id === candId; })[0] : null;
    var from = cand || {};
    var unitId = String(params.unit_id || from.unit_id || '').trim();
    var summary = wkOneLine_(params.summary || from.summary, 200);
    var body = String(params.body || '').trim();
    var rawField = String(params.field || (params.unit_id ? '' : from.field) || '').trim();
    var rawMemId = String(params.id || from.target_id || '').trim();
    var reqId = String(params.request_id || '').trim();

    // id・request_id・field・unitId を含む全欄 PII 検査（オブジェクト含め生入力を検査し記憶ファイル名・出来事へ生値を残さない）
    var piiStop = wkGuardPiiOrStop_(st, [params.summary, params.body, params.field, params.unit_id, params.id, params.request_id, params.candidate_id, params.reason, params.facts], ai, unitId, reqId);
    if (piiStop) return piiStop;

    var gs = wkGetGlobalStop_();
    if (gs.active) throw wkErr_('GLOBAL_STOPPED', '全体停止中のため記憶を書き込めません');
    if (candId && !cand) throw wkErr_('CANDIDATE_NOT_FOUND', 'その候補は処理済みか、見つかりません');
    var dropCandidate = function () { cands.items = cands.items.filter(function (x) { return x.id !== candId; }); wkSaveCandidates_(st, cands); };
    if (params.reject === true) {
      if (!cand) throw wkErr_('INVALID_PARAMS', '見送るには candidate_id が必要です');
      dropCandidate();
      wkAppendEvent_(st.ss, cand.unit_id, cand.request_id, ai, '記憶の候補を見送り: ' + candId + '（' + cand.by + '）' + (params.reason ? ' ' + wkOneLine_(params.reason, 100) : ''));
      return { ok: true, candidate_id: candId, rejected: true };
    }

    if (!unitId || !summary) throw wkErr_('INVALID_PARAMS', 'unit_id と summary は必須です');
    if (rawMemId && !/^[A-Za-z0-9_-]{1,32}$/.test(rawMemId)) {
      throw wkErr_('INVALID_MEMORY_ID', '記憶idは英数字・ハイフン・アンダースコア（32文字以内）で指定してください');
    }
    if (reqId && !/^[A-Za-z0-9_-]{1,48}$/.test(reqId)) {
      throw wkErr_('INVALID_REQUEST_ID', 'request_id の形式が不正です');
    }
    var uf = wkFindById_(st.ss, '単位', unitId);
    if (uf && uf.row['状態'] === '停止') {
      throw wkErr_('UNIT_STOPPED', '単位停止中のため記憶を書き込めません');
    }
    var field = rawField || (uf ? uf.row['分野'] : '') || '窓口';
    if (WK_FIELDS.indexOf(field) < 0) {
      throw wkErr_('INVALID_FIELD', '分野は ' + WK_FIELDS.join('・') + ' のいずれかにしてください');
    }

    var idxFile = wkEnsureMemoryIndex_(st.folders);
    var entries = wkParseMemoryIndex_(idxFile.getBlob().getDataAsString());

    var memId = rawMemId;
    if (!memId) {
      var maxN = 0;
      entries.forEach(function (e) {
        var m = e.id.match(/^M(\d+)$/);
        if (m) maxN = Math.max(maxN, Number(m[1]));
      });
      memId = 'M' + ('000' + (maxN + 1)).slice(-3);
    }

    // 事実は、記憶を書く前に全件を確かめる（1つでも合わなければ何も書かない）。根拠にはこの記憶自身を加える
    var rawFacts = params.facts === undefined ? (from.facts || []) : params.facts;
    if (!Array.isArray(rawFacts) || rawFacts.length > 20) throw wkErr_('INVALID_FACT', 'facts は20件までの配列にしてください');
    var facts = wkReadFacts_(st), memIds = entries.map(function (e) { return e.id; }).concat(memId);
    var added = rawFacts.map(function (raw) {
      var f = wkCheckFact_(st, raw, memIds, false);
      wkAssertFactUnit_(st, f);
      [memId].concat(from.request_id && wkFindById_(st.ss, '依頼', from.request_id) ? [from.request_id] : []).forEach(function (s) { if (f.source.indexOf(s) < 0) f.source.push(s); });
      return wkAddFact_(facts, f, ai);
    });

    // 本文の指定がなければ、今の本文を残して候補の内容を書き足す（要約だけの書き直しで本文を失わない）
    var existing = entries.filter(function (e) { return e.id === memId; })[0];
    if (!body) body = [existing ? wkMemoryBody_(st, existing) : '', from.body || (existing && cand ? cand.summary : '')].filter(Boolean).join('\n\n');

    var fileName = memId + '.md';
    var today = wkTodayJst_();
    var bodyContent = '# ' + memId + ': ' + summary + '\n\n- 単位: ' + unitId + '\n- 分野: ' + field + '\n- 更新: ' + today + '\n\n' + (body || summary) + '\n';
    var it = st.folders.memory.getFilesByName(fileName);
    if (it.hasNext()) it.next().setContent(bodyContent);
    else st.folders.memory.createFile(fileName, bodyContent, 'text/markdown');

    var newLine = '- [' + memId + '] (' + unitId + '/' + field + ') ' + summary + ' | file:' + fileName + ' | updated:' + today;
    var updated = false;
    var outLines = ['# 作業層 共有記憶 索引', '', '<!-- 1行索引: - [M001] (単位id/分野) 要約 | file:M001.md | updated:YYYY-MM-DD -->'];
    for (var i = 0; i < entries.length; i++) {
      if (entries[i].id === memId) {
        outLines.push(newLine);
        updated = true;
      } else {
        outLines.push(entries[i].line);
      }
    }
    if (!updated) outLines.push(newLine);
    idxFile.setContent(outLines.join('\n') + '\n');

    if (added.length) wkSaveFacts_(st, facts);

    if (cand) dropCandidate();
    wkAppendEvent_(st.ss, unitId, wkSafeEventId_(reqId, ''), ai, '記憶更新: ' + memId + ' (' + summary.slice(0, 60) + ')' + (cand ? '（候補 ' + candId + '・' + cand.by + '）' : '') + (added.length ? '　' + wkFactNote_(added) : ''));
    // 書き直しで古くなった事実を閉じ忘れないよう、この記憶を根拠にした今の事実を返す
    var still = facts.items.filter(function (x) { return x.source.indexOf(memId) >= 0 && wkFactTense_(x, today) === '今' && !added.some(function (r) { return r.id === x.id; }); });
    return { ok: true, id: memId, unit_id: unitId, field: field, line: newLine, facts: added, facts_still_active: still.map(function (x) { return { id: x.id, text: wkFactText_(st, x, '今') }; }) };
  });
}
