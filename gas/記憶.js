// 作業層API — 記憶.js
// 役割: Drive「AI管理/作業層/記憶/索引.md」と項目本文の読み書き（ムニン専用・本人承認不要）、
//       関連記憶最大10行添付、記憶共有強さ S(a,b) の計算、2D記憶グラフ用データ生成。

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

function wkRelatedMemories_(st, unitId, field, limit) {
  limit = limit || WK_MEMORY_ATTACH_MAX;
  var all = wkListMemories_(st);
  var exact = [];
  var sameField = [];
  for (var i = 0; i < all.length; i++) {
    var m = all[i];
    if (m.unit_id === unitId) exact.push(m);
    else if (field && m.field === field) sameField.push(m);
  }
  return exact.concat(sameField).slice(0, limit);
}

// ---------- 記憶共有グラフの強さ計算 ----------

function wkDateDiffDays_(todayYmd, pastYmd) {
  var t = Date.parse(String(todayYmd) + 'T00:00:00+09:00');
  var p = Date.parse(String(pastYmd) + 'T00:00:00+09:00');
  if (isNaN(t) || isNaN(p)) return 0;
  return Math.max(0, Math.round((t - p) / 86400000));
}

function wkComputeMemoryStrength_(usageRows, todayYmd) {
  todayYmd = todayYmd || wkTodayJst_();
  var seen = {};
  var u = {};
  var memAis = {};
  var aiSet = {};
  for (var i = 0; i < usageRows.length; i++) {
    var row = usageRows[i];
    var day = String(row['日付'] || row.date || '').slice(0, 10);
    var ai = String(row['AI'] || row.ai || '').trim();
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

function wkGraph(params) {
  params = params || {};
  var st = wkStorage_();
  var units = wkReadRows_(st.ss, '単位');
  var usage = wkReadRows_(st.ss, '記憶使用');
  var memories = wkListMemories_(st);
  var todayYmd = String(params.today || '') || wkTodayJst_();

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
    summary_label: hasUsage ? ('使用記録 ' + usage.length + '件') : '未計測（配布関係を表示中）',
    ais: aiNames.map(function (a) {
      return { id: a, name: a, units: aiMap[a].units, fields: Object.keys(aiMap[a].fields), usage_total: aiMap[a].usage_total };
    }),
    memories: memNodes,
    ai_edges: aiEdges,
    ai_memory_edges: aiMemEdges
  };
}

function wkMemory(params, ai) {
  if (ai !== 'ムニン') throw wkErr_('FORBIDDEN_ROLE', 'wk_memory はムニンのみ実行できます');
  return wkWithLock_(function () {
    params = params || {};
    var st = wkStorage_();
    var unitId = String(params.unit_id || '').trim();
    var summary = String(params.summary || '').replace(/[\r\n]+/g, ' ').trim();
    var body = String(params.body || '').trim();
    var rawField = String(params.field || '').trim();
    var rawMemId = String(params.id || '').trim();
    var reqId = String(params.request_id || '').trim();

    // id・request_id・field・unitId を含む全欄 PII 検査（オブジェクト含め生入力を検査し記憶ファイル名・出来事へ生値を残さない）
    var piiStop = wkGuardPiiOrStop_(st, [params.summary, params.body, params.field, params.unit_id, params.id, params.request_id], ai, unitId, reqId);
    if (piiStop) return piiStop;

    var gs = wkGetGlobalStop_();
    if (gs.active) throw wkErr_('GLOBAL_STOPPED', '全体停止中のため記憶を書き込めません');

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

    wkAppendEvent_(st.ss, unitId, wkSafeEventId_(reqId, ''), ai, '記憶更新: ' + memId + ' (' + summary.slice(0, 60) + ')');
    return { ok: true, id: memId, unit_id: unitId, field: field, line: newLine };
  });
}
