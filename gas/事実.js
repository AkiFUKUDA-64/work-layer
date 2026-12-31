// 作業層API — 事実.js
// 役割: 記憶の補助索引。正本は 記憶.js が扱う自由文（索引.md と M001.md）で、ここは正本を書き換えない。
//       「誰が・何を・いつからいつまで」を、根拠と信頼度つきの1行として 記憶/事実.md に持つ。
// 決まり: 事実は消さない。終わったら valid_to で閉じる。期間は [valid_from, valid_to)（valid_to の日にはもう有効でない）。
//         書けるのはムニンだけ。ほかのAIは候補に添えて出す。

var WK_FACT_NAME = '事実.md';
var WK_FACT_MAX = 4000;
var WK_FACT_RESULT_MAX = 200;
var WK_FACT_DEFAULT_CONFIDENCE = 0.8;
var WK_MEMORY_CHECK_DAYS = 7;
var WK_PROP_MEMORY_CHECK = 'WORK_MEMORY_CHECK';

// 述語の語彙。増やすときはここへ1行足す。
// domain / range = 主語・目的語に置ける種類、one = 同じ主語・述語・項目で同時に1つだけ、weak = 弱い関係（求められたときだけ返す）
var WK_PREDICATES = {
  '決まり': { domain: ['単位', 'AI'], range: '値', one: true, note: '設定値・方針。topic に項目名（例: 同期の間隔）' },
  '状況': { domain: ['単位', '依頼', 'AI'], range: '値', one: true, note: '今どうなっているか。topic に項目名' },
  '期日': { domain: ['単位', '依頼'], range: '日付', one: true, note: 'object は YYYY-MM-DD。topic に何の日か' },
  '受け持つ': { domain: ['AI'], range: '単位', note: 'topic に受け持ちの中身' },
  '依存する': { domain: ['単位', '依頼'], range: ['単位', '依頼'], note: '相手が止まると進められない' },
  '置き換える': { domain: ['記憶'], range: ['記憶'], note: '主語の記憶が新しく、目的語の記憶は過去のもの' },
  '関連する': { domain: ['単位', '記憶', '依頼'], range: ['単位', '記憶', '依頼'], weak: true, symmetric: true, note: '近い話題。意味までは言えないときだけ' }
};

// ---------- 読み書き（1行 = 1件。読めない行も捨てずに残す） ----------

function wkFactFile_(st) {
  var it = st.folders.memory.getFilesByName(WK_FACT_NAME);
  return it.hasNext() ? it.next() : null;
}

function wkReadFacts_(st) {
  var f = wkFactFile_(st), text = f ? f.getBlob().getDataAsString() : '', out = { items: [], broken: [] };
  text.split(/\r?\n/).forEach(function (line) {
    if (line.indexOf('- ') !== 0) return;
    var x = null;
    try { x = JSON.parse(line.slice(2)); } catch (e) { x = null; }
    var ok = x && /^F\d+$/.test(x.id) && typeof x.subject === 'string' && typeof x.object === 'string' && WK_PREDICATES[x.predicate] &&
      wkIsDate_(x.valid_from) && (!x.valid_to || wkIsDate_(x.valid_to)) && Array.isArray(x.source);
    if (ok) out.items.push(x); else out.broken.push(line);
  });
  return out;
}

function wkSaveFacts_(st, facts) {
  var text = '# 作業層 記憶の補助索引（事実）\n<!-- 正本は 索引.md と各記憶の本文。終わった事実は消さずに valid_to で閉じる -->\n\n' +
    facts.items.map(function (x) { return '- ' + JSON.stringify(x); }).concat(facts.broken).join('\n') + '\n';
  var f = wkFactFile_(st);
  if (f) f.setContent(text); else st.folders.memory.createFile(WK_FACT_NAME, text, 'text/markdown');
}

// ---------- 検証 ----------

function wkIsDate_(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  var d = new Date(s + 'T00:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** 実在する記録か。memIds は、これから書く記憶のidを含めた一覧 */
function wkNodeExists_(st, kind, id, memIds) {
  if (kind === '記憶') return memIds.indexOf(id) >= 0;
  if (kind === 'AI') return Object.prototype.hasOwnProperty.call(WK_AI_SEATS, id);
  return !!(id && wkFindById_(st.ss, kind, id));
}

/** 案件は名前でも指せる（会話中のAIは id を知らないため） */
function wkUnitIdOf_(st, s) {
  s = String(s === undefined || s === null ? '' : s).trim();
  var u = s && !wkFindById_(st.ss, '単位', s) ? wkReadRows_(st.ss, '単位').filter(function (x) { return x['名前'] === s; })[0] : null;
  return u ? u.id : s;
}

function wkNodeKind_(st, kinds, id, memIds) {
  return [].concat(kinds).filter(function (k) { return wkNodeExists_(st, k, id, memIds); })[0] || '';
}

/** 形・語彙・端点・日付・信頼度・根拠を確かめ、保存する形にそろえる。1つでも合わなければ書かずに理由を返す */
function wkCheckFact_(st, raw, memIds, needSource) {
  var bad = function (code, msg) { throw wkErr_(code, msg); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) bad('INVALID_FACT', '事実は subject・predicate・object を持つ形で渡してください');
  var name = String(raw.predicate || '').trim();
  if (!Object.prototype.hasOwnProperty.call(WK_PREDICATES, name)) bad('UNKNOWN_PREDICATE', 'predicate は ' + Object.keys(WK_PREDICATES).join('・') + ' のいずれかです');
  var rule = WK_PREDICATES[name], subject = wkUnitIdOf_(st, raw.subject), object = wkOneLine_(raw.object, 200);
  var sk = wkNodeKind_(st, rule.domain, subject, memIds);
  if (!sk) bad('SUBJECT_NOT_FOUND', '「' + name + '」の subject は、実在する' + rule.domain.join('・') + 'のidにしてください');
  if (!object) bad('INVALID_FACT', 'object は必須です');
  var ok = rule.range;
  if (rule.range === '日付') { if (!wkIsDate_(object)) bad('INVALID_DATE', '「' + name + '」の object は実在する日付（YYYY-MM-DD）にしてください'); }
  else if (rule.range !== '値') {
    object = wkUnitIdOf_(st, object);
    ok = wkNodeKind_(st, rule.range, object, memIds);
    if (!ok) bad('OBJECT_NOT_FOUND', '「' + name + '」の object は、実在する' + [].concat(rule.range).join('・') + 'のidにしてください');
    if (object === subject) bad('INVALID_FACT', 'subject と object が同じです');
  }
  var from = raw.valid_from === undefined || raw.valid_from === '' ? wkTodayJst_() : raw.valid_from, to = raw.valid_to || '';
  if (!wkIsDate_(from)) bad('INVALID_DATE', 'valid_from は実在する日付（YYYY-MM-DD）にしてください');
  if (to && !wkIsDate_(to)) bad('INVALID_DATE', 'valid_to は実在する日付（YYYY-MM-DD）にしてください');
  if (to && to <= from) bad('INVALID_DATE', 'valid_to は valid_from より後の日付にしてください');
  var conf = raw.confidence === undefined ? WK_FACT_DEFAULT_CONFIDENCE : raw.confidence;
  if (typeof conf !== 'number' || !(conf > 0 && conf <= 1)) bad('INVALID_CONFIDENCE', 'confidence は 0 より大きく 1 以下の数にしてください');
  var source = [];
  [].concat(raw.source || []).forEach(function (s) {
    s = String(s || '').trim();
    if (!s || source.indexOf(s) >= 0) return;
    if (!wkNodeKind_(st, ['記憶', '依頼', '承認'], s, memIds)) bad('SOURCE_NOT_FOUND', '根拠は、実在する記憶・依頼・承認のidにしてください');
    source.push(s);
  });
  if (needSource && !source.length) bad('SOURCE_REQUIRED', '根拠（source）に、記憶・依頼・承認のidを1つ以上付けてください');
  if (rule.symmetric && object < subject) { var t = subject; subject = object; object = t; t = sk; sk = ok; ok = t; }
  return { subject: subject, subject_kind: sk, predicate: name, topic: wkOneLine_(raw.topic, 40), object: object, object_kind: ok, valid_from: from, valid_to: to, source: source, confidence: conf };
}

/** 候補に添えた事実。保存するのはムニンが採用したときなので、根拠はその記憶になる */
function wkCheckCandidateFacts_(st, facts) {
  if (facts === undefined || facts === null) return [];
  if (!Array.isArray(facts) || facts.length > 10) throw wkErr_('INVALID_FACT', 'facts は10件までの配列にしてください');
  var ids = wkListMemories_(st).map(function (m) { return m.id; });
  return facts.map(function (x) {
    var f = wkCheckFact_(st, x, ids, false);
    return { subject: f.subject, predicate: f.predicate, topic: f.topic, object: f.object, valid_from: f.valid_from, valid_to: f.valid_to, confidence: f.confidence, source: f.source };
  });
}

// ---------- 書き込み（足す・閉じる。消す操作は無い） ----------

function wkOverlaps_(a, b) {
  return (!a.valid_to || b.valid_from < a.valid_to) && (!b.valid_to || a.valid_from < b.valid_to) && a.valid_from !== a.valid_to && b.valid_from !== b.valid_to;
}

/**
 * 検証済みの事実を一覧へ足す（一覧だけを書き換え、保存は呼び出し側）。
 * ・同じ内容が同じ時期にあれば、根拠だけを足して重ねない。
 * ・同時に1つだけの述語で違う内容が来たら、古い方を新しい方の開始日で閉じる。
 */
function wkAddFact_(facts, f, ai) {
  var rule = WK_PREDICATES[f.predicate], closed = [];
  var key = facts.items.filter(function (x) { return x.subject === f.subject && x.predicate === f.predicate && x.topic === f.topic; });
  var same = key.filter(function (x) { return x.object === f.object && wkOverlaps_(x, f); })[0];
  if (same) {
    if (f.valid_to && f.valid_to !== same.valid_to) throw wkErr_('FACT_OVERLAP', '同じ事実 ' + same.id + ' があります。終わりを決めるときは close を使ってください');
    f.source.forEach(function (s) { if (same.source.indexOf(s) < 0) same.source.push(s); });
    return { id: same.id, duplicate: true, closed: [] };
  }
  if (facts.items.length >= WK_FACT_MAX) throw wkErr_('FACT_FULL', '事実が上限（' + WK_FACT_MAX + '件）に達しています');
  var id = 'F' + ('000' + (facts.items.reduce(function (n, x) { return Math.max(n, Number(x.id.slice(1))); }, 0) + 1)).replace(/^0+(?=\d{3})/, '');
  if (rule.one) {
    // 後から分かった昔の事実は、次の事実が始まる日で終える
    var later = key.filter(function (x) { return x.valid_from > f.valid_from && x.valid_from !== x.valid_to; }).map(function (x) { return x.valid_from; }).sort()[0];
    if (later && !f.valid_to) f.valid_to = later;
    var hit = key.filter(function (x) { return wkOverlaps_(x, f); });
    hit.forEach(function (x) {
      if (x.valid_from > f.valid_from || (f.valid_to && (!x.valid_to || x.valid_to > f.valid_to))) {
        throw wkErr_('FACT_OVERLAP', x.id + ' と期間が重なります。期間限定の変更は、' + x.id + ' を先に close してから、期間中と期間後の事実を順に足してください');
      }
    });
    hit.forEach(function (x) {
      x.valid_to = f.valid_from;
      x.closed = { at: wkNowIso_(), by: ai, reason: x.valid_from === f.valid_from ? '同じ日に訂正' : '新しい事実に交代', next: id };
      closed.push(x.id);
    });
  }
  facts.items.push({ id: id, subject: f.subject, subject_kind: f.subject_kind, predicate: f.predicate, topic: f.topic, object: f.object, object_kind: f.object_kind,
    valid_from: f.valid_from, valid_to: f.valid_to, recorded_at: wkNowIso_(), source: f.source, confidence: f.confidence, by: ai });
  return { id: id, duplicate: false, closed: closed };
}

/** ムニンだけが使う。op: add（既定。facts で複数も可）／ close（id・valid_to・reason） */
function wkFact(params, ai) {
  if (ai !== 'ムニン') throw wkErr_('FORBIDDEN_ROLE', 'wk_fact はムニンのみ実行できます');
  return wkWithLock_(function () {
    params = params || {};
    var st = wkStorage_(), reqId = String(params.request_id || '').trim();
    var piiStop = wkGuardPiiOrStop_(st, [params], ai, '', reqId);
    if (piiStop) return piiStop;
    if (wkGetGlobalStop_().active) throw wkErr_('GLOBAL_STOPPED', '全体停止中のため事実を書き込めません');
    var facts = wkReadFacts_(st), op = String(params.op || 'add'), touched, note, res;
    if (op === 'close') {
      var x = facts.items.filter(function (y) { return y.id === String(params.id || '').trim(); })[0];
      var to = params.valid_to || wkTodayJst_(), reason = wkOneLine_(params.reason, 100);
      if (!x) throw wkErr_('FACT_NOT_FOUND', 'その事実は見つかりません');
      if (!wkIsDate_(to) || to < x.valid_from) throw wkErr_('INVALID_DATE', 'valid_to は、' + x.valid_from + ' 以後の実在する日付にしてください');
      if (x.valid_to && x.valid_to <= to) throw wkErr_('FACT_CLOSED', x.id + ' は ' + x.valid_to + ' で終わっています');
      if (!reason) throw wkErr_('REASON_REQUIRED', '閉じる理由（reason）を書いてください');
      x.valid_to = to;
      x.closed = { at: wkNowIso_(), by: ai, reason: reason, next: '' };
      touched = [x]; note = '事実を閉じる: ' + x.id + '（' + to + '） ' + reason;
      res = { ok: true, closed: [x.id], fact: wkFactView_(st, x, wkTodayJst_()) };
    } else if (op === 'add') {
      var list = params.facts === undefined ? [params] : params.facts;
      if (!Array.isArray(list) || !list.length || list.length > 20) throw wkErr_('INVALID_FACT', 'facts は1〜20件の配列にしてください');
      var ids = wkListMemories_(st).map(function (m) { return m.id; });
      touched = list.map(function (raw) { return wkCheckFact_(st, raw, ids, true); });
      var added = touched.map(function (f) { return wkAddFact_(facts, f, ai); });
      note = wkFactNote_(added);
      res = { ok: true, results: added };
    } else throw wkErr_('INVALID_PARAMS', 'op は add か close です（事実は消せません）');
    touched.forEach(function (f) { wkAssertFactUnit_(st, f); });
    wkSaveFacts_(st, facts);
    wkAppendEvent_(st.ss, touched[0].subject_kind === '単位' ? touched[0].subject : 'ALL', wkSafeEventId_(reqId, ''), ai, note);
    return res;
  });
}

function wkAssertFactUnit_(st, f) {
  var uf = f.subject_kind === '単位' ? wkFindById_(st.ss, '単位', f.subject) : null;
  if (uf && uf.row['状態'] === '停止') throw wkErr_('UNIT_STOPPED', '単位停止中のため事実を書き込めません');
}

function wkFactNote_(results) {
  return '事実: ' + results.map(function (r) { return r.id + (r.duplicate ? '（既にあり、根拠を追加）' : r.closed.length ? '（' + r.closed.join('・') + ' を閉じる）' : ''); }).join('、');
}

// ---------- 時点 ----------

/** その日に有効か。'今' ＝有効、'過去' ＝終わった、'未来' ＝まだ始まっていない、'訂正' ＝有効だった日が無い */
function wkFactTense_(x, day) {
  if (x.valid_from === x.valid_to) return '訂正';
  if (x.valid_from > day) return '未来';
  return x.valid_to && x.valid_to <= day ? '過去' : '今';
}

/** 終わった事実を現在形で書かない1文 */
function wkFactText_(st, x, tense) {
  var show = function (kind, id) {
    var r = kind === '単位' ? wkFindById_(st.ss, '単位', id) : null;
    return r ? r.row['名前'] : id;
  };
  var body = show(x.subject_kind, x.subject) + ' ― ' + x.predicate + (x.topic ? '（' + x.topic + '）' : '') + ': ' + show(x.object_kind, x.object);
  var span = x.valid_from + '〜' + (x.valid_to ? x.valid_to + 'の前日' : '');
  var head = tense === '過去' ? '【終了】' : tense === '未来' ? '【これから】' : tense === '訂正' ? '【訂正済み】' : '';
  return head + body + '（' + (tense === '過去' ? '有効だった期間 ' : '') + span + '）' + (x.confidence < 0.5 ? '［未確認］' : '');
}

function wkFactView_(st, x, day) {
  var tense = wkFactTense_(x, day), out = {};
  Object.keys(x).forEach(function (k) { out[k] = x[k]; });
  out.tense = tense;
  out.weak = !!WK_PREDICATES[x.predicate].weak;
  out.text = wkFactText_(st, x, tense);
  return out;
}

/** その日に「過去のもの」になっている記憶 { 記憶id: 理由 }。置き換えられたか、その記憶を根拠にした事実がすべて終わったもの */
function wkPastMemories_(facts, day) {
  var past = {}, live = {}, ended = {};
  facts.items.forEach(function (x) {
    var t = wkFactTense_(x, day);
    if (x.predicate === '置き換える') { if (t === '今') past[x.object] = x.subject + ' に置き換え'; return; }
    if (WK_PREDICATES[x.predicate].weak) return;
    x.source.forEach(function (s) { if (t === '今' || t === '未来') live[s] = true; else ended[s] = true; });
  });
  Object.keys(ended).forEach(function (id) { if (!live[id] && !past[id]) past[id] = '書かれている事実がすべて終了'; });
  return past;
}

/** 記憶の本文の後ろへ付ける、いまの状態の注記。正本の文章は変えない */
function wkMemoryStateNote_(st, facts, memId, day) {
  var past = wkPastMemories_(facts, day)[memId];
  var mine = facts.items.filter(function (x) { return x.source.indexOf(memId) >= 0 && !WK_PREDICATES[x.predicate].weak && x.predicate !== '置き換える'; });
  if (!past && !mine.length) return '';
  var of = function (t) { return mine.filter(function (x) { return wkFactTense_(x, day) === t; }).map(function (x) { return '- ' + wkFactText_(st, x, t); }); };
  return '\n\n---\n' + (past ? '注意: この記憶は過去のものです（' + past + '）。いまの前提に使わないでください。\n' : '') +
    [['いま有効な事実', of('今')], ['これからの事実', of('未来')], ['終わった事実（いまの前提に使わない）', of('過去')]]
      .filter(function (g) { return g[1].length; }).map(function (g) { return g[0] + ':\n' + g[1].join('\n'); }).join('\n');
}

// ---------- 意味検索（文字の重なり。学習済みモデルは使わず、費用もかからない） ----------

function wkGrams_(text) {
  var s = String(text || '').toLowerCase();
  if (s.normalize) s = s.normalize('NFKC');
  var out = {};
  s.split(/[^0-9a-z\u3040-\u30ff\u3400-\u9fff]+/).forEach(function (w) {
    if (/^[0-9a-z]+$/.test(w)) { if (w) out[w] = 1; return; }
    for (var i = 0; i + 1 < w.length; i++) {
      var g = w.slice(i, i + 2);
      if (!/^[\u3040-\u309f]{2}$/.test(g)) out[g] = 1; // ひらがなだけの2文字は、どの文にもあるので数えない
    }
    if (w.length === 1) out[w] = 1;
  });
  return out;
}

/** docs: [{ id, text }] → { id: 0〜1 }。珍しい言葉の一致ほど重い。質問の言葉のうち、どれだけ含まれるかを見る */
function wkSimilarity_(query, docs) {
  var q = Object.keys(wkGrams_(query)), df = {}, sets = docs.map(function (d) { var g = wkGrams_(d.text); q.forEach(function (k) { if (g[k]) df[k] = (df[k] || 0) + 1; }); return g; });
  var w = function (k) { return Math.log(1 + docs.length / (df[k] || 0.5)); };
  var all = q.reduce(function (n, k) { return n + w(k); }, 0), out = {};
  docs.forEach(function (d, i) {
    out[d.id] = all ? q.reduce(function (n, k) { return n + (sets[i][k] ? w(k) : 0); }, 0) / all : 0;
  });
  return out;
}

function wkMemoryDocs_(st, memories, facts, withBody) {
  var add = {};
  facts.items.forEach(function (x) { x.source.forEach(function (s) { add[s] = (add[s] || '') + ' ' + x.topic + ' ' + x.object; }); });
  return memories.map(function (m) { return { id: m.id, text: m.summary + ' ' + (add[m.id] || '') + (withBody ? ' ' + wkMemoryBody_(st, m) : '') }; });
}

// ---------- 検索の入口 ----------

/**
 * どのAIも使える。
 * ・query …… 曖昧な言葉・似た記憶（意味検索）。正本の記憶を近い順に返す。
 * ・subject / predicate / topic / object / not_object / missing / count / at …… 誰が・何を・いつ・全部・件数・否定（構造検索）。事実を全件返す。
 * at を省くと今日。'all' で終わったものも含む。終わった事実には必ず tense が付く。
 */
function wkMemorySearch(params, ai) {
  params = params || {};
  var st = wkStorage_();
  var piiStop = wkGuardPiiOrStop_(st, [params], ai, '', String(params.request_id || ''));
  if (piiStop) return piiStop;
  if (wkGetGlobalStop_().active) throw wkErr_('GLOBAL_STOPPED', '全体停止中です');
  var get = function (k) { return String(params[k] === undefined || params[k] === null ? '' : params[k]).trim(); };
  var at = get('at') || wkTodayJst_(), history = at === 'all', day = history ? wkTodayJst_() : at, query = get('query');
  if (!wkIsDate_(day)) throw wkErr_('INVALID_DATE', 'at は実在する日付（YYYY-MM-DD）か all にしてください');
  var keys = ['subject', 'predicate', 'topic', 'object', 'not_object'].filter(function (k) { return get(k); });
  var structured = keys.length > 0 || params.count === true || params.missing === true || (!query && !!get('at'));
  if (!structured && !query) throw wkErr_('INVALID_PARAMS', 'query か、subject・predicate・topic・object・at のいずれかを指定してください');
  var name = get('predicate');
  if (name && !Object.prototype.hasOwnProperty.call(WK_PREDICATES, name)) throw wkErr_('UNKNOWN_PREDICATE', 'predicate は ' + Object.keys(WK_PREDICATES).join('・') + ' のいずれかです');
  var facts = wkReadFacts_(st), out = { ok: true, at: at };

  if (structured) {
    var rule = name ? WK_PREDICATES[name] : null, subject = wkUnitIdOf_(st, get('subject')), object = get('object'), not = get('not_object');
    if (!rule || (rule.range !== '値' && rule.range !== '日付')) { object = wkUnitIdOf_(st, object); not = wkUnitIdOf_(st, not); }
    var active = facts.items.filter(function (x) {
      var t = wkFactTense_(x, day);
      if (history ? t === '訂正' : t !== '今') return false;
      if (WK_PREDICATES[x.predicate].weak && name !== x.predicate) return false;
      if (name && x.predicate !== name) return false;
      if (get('topic') && x.topic !== get('topic')) return false;
      var flip = WK_PREDICATES[x.predicate].symmetric;
      var fits = function (s, o) { return (!subject || s === subject) && (!object || o === object) && (!not || o !== not); };
      return fits(x.subject, x.object) || (flip && fits(x.object, x.subject));
    });
    if (params.missing === true) {
      // 「〜が無いもの」。1つの種類に決まる述語だけ数え上げる（単位）
      if (!rule || rule.domain.indexOf('単位') < 0) throw wkErr_('INVALID_PARAMS', 'missing には、単位を主語にできる predicate を指定してください');
      if (history) throw wkErr_('INVALID_PARAMS', 'missing と at: all は一緒に使えません');
      var has = {};
      active.forEach(function (x) { has[x.subject] = true; if (rule.symmetric) has[x.object] = true; });
      out.missing = wkReadRows_(st.ss, '単位').filter(function (u) { return !has[u.id] && (!subject || u.id === subject); }).map(function (u) { return { id: u.id, name: u['名前'] }; });
      out.total = out.missing.length;
    } else {
      out.total = active.length;
      if (params.count === true) {
        out.by_predicate = {}; out.by_subject = {};
        active.forEach(function (x) { out.by_predicate[x.predicate] = (out.by_predicate[x.predicate] || 0) + 1; out.by_subject[x.subject] = (out.by_subject[x.subject] || 0) + 1; });
      } else {
        active.sort(function (a, b) { return a.valid_from < b.valid_from ? -1 : a.valid_from > b.valid_from ? 1 : 0; });
        out.facts = active.slice(0, WK_FACT_RESULT_MAX).map(function (x) { return wkFactView_(st, x, day); });
        out.truncated = active.length > WK_FACT_RESULT_MAX;
      }
    }
  }
  if (query) {
    var past = wkPastMemories_(facts, day), list = wkListMemories_(st), score = wkSimilarity_(query, wkMemoryDocs_(st, list, facts, true));
    var hits = list.filter(function (m) { return score[m.id] >= 0.12 && (history || !past[m.id]); }).sort(function (a, b) { return score[b.id] - score[a.id]; });
    out.memories = hits.slice(0, WK_MEMORY_ATTACH_MAX).map(function (m) {
      return { id: m.id, summary: m.summary, unit_id: m.unit_id, updated: m.updated, score: Number(score[m.id].toFixed(3)), past: past[m.id] || '' };
    });
    if (!structured && /全部|すべて|一覧|何件|いくつ|いつまで|いつから|時点|以外|ではない|がない|無いもの|未設定/.test(query)) {
      out.hint = '全部・件数・期間・否定・時点を確かめるときは、predicate・at・count・missing を使ってください（近い順の検索では漏れます）';
    }
  }
  out.text = wkSearchText_(out);
  return out;
}

/** AIが読む形。終わった事実・過去の記憶は、そうと分かる印を必ず付ける */
function wkSearchText_(r) {
  var parts = [], when = r.at === 'all' ? '終わったものを含む全期間' : r.at + ' の時点';
  if (r.missing) parts.push('当てはまる事実が無いもの（' + when + '）: ' + r.total + '件' + r.missing.map(function (u) { return '\n- ' + u.name; }).join(''));
  else if (r.by_predicate) parts.push('件数（' + when + '）: ' + r.total + '件' + Object.keys(r.by_predicate).map(function (k) { return '\n- ' + k + ': ' + r.by_predicate[k]; }).join(''));
  else if (r.facts) parts.push('事実（' + when + '）: ' + r.total + '件' + (r.truncated ? '（先頭' + r.facts.length + '件だけを表示）' : '') + r.facts.map(function (x) { return '\n- [' + x.id + '] ' + x.text + ' 根拠 ' + x.source.join('・') + '／信頼度 ' + x.confidence; }).join(''));
  if (r.memories) parts.push('近い記憶: ' + (r.memories.length ? '' : 'ありません') + r.memories.map(function (m) { return '\n- [' + m.id + '] ' + (m.past ? '【過去: ' + m.past + '】' : '') + m.summary; }).join(''));
  if (r.hint) parts.push(r.hint);
  return parts.join('\n\n');
}

// ---------- 点検（取りこぼし・未接続・空白・重複・矛盾） ----------

function wkMemoryHealth_(st, day) {
  var facts = wkReadFacts_(st), list = wkListMemories_(st), ids = list.map(function (m) { return m.id; }), past = wkPastMemories_(facts, day), issues = [];
  var add = function (kind, id, text) { issues.push({ kind: kind, id: id, text: text }); };
  wkReadCandidates_(st).items.forEach(function (c) { if (wkDateDiffDays_(day, c.at) >= 2) add('取りこぼし', c.id, '候補の採否が決まっていません: ' + c.summary); });
  var used = {}, keys = {};
  facts.items.forEach(function (x) {
    x.source.concat([x.subject, x.object]).forEach(function (s) { used[s] = true; });
    var lost = x.source.filter(function (s) { return !wkNodeKind_(st, ['記憶', '依頼', '承認'], s, ids); });
    if (lost.length) add('根拠切れ', x.id, '根拠が見つかりません: ' + lost.join('・'));
    var kind = function (k, id) { return k === '値' || k === '日付' || wkNodeExists_(st, k, id, ids); };
    if (!kind(x.subject_kind, x.subject) || !kind(x.object_kind, x.object)) add('根拠切れ', x.id, '主語か目的語の記録が見つかりません');
    if (WK_PREDICATES[x.predicate].one && x.valid_from !== x.valid_to) { var k = [x.subject, x.predicate, x.topic].join('\u0000'); (keys[k] = keys[k] || []).push(x); }
  });
  list.forEach(function (m) { if (!used[m.id]) add('未接続', m.id, '事実にも他の記憶にもつながっていません: ' + m.summary); });
  Object.keys(keys).forEach(function (k) {
    var g = keys[k].sort(function (a, b) { return a.valid_from < b.valid_from ? -1 : 1; }), last = g[g.length - 1];
    for (var i = 1; i < g.length; i++) if (wkOverlaps_(g[i - 1], g[i])) add('矛盾', g[i].id, g[i - 1].id + ' と同じ時期に違う内容になっています');
    // 終わりを決めてあった事実が終わり、後が書かれていない（理由つきで閉じたものは除く）
    if (last.valid_to && last.valid_to <= day && !last.closed) add('空白', last.id, '期間が終わり、その後が書かれていません: ' + wkFactText_(st, last, '過去'));
  });
  var done = {}, have = {};
  list.forEach(function (m) { have[m.unit_id] = true; });
  wkReadRows_(st.ss, '依頼').forEach(function (r) { if (r['状態'] === '完了') done[r['単位id']] = (done[r['単位id']] || 0) + 1; });
  wkReadRows_(st.ss, '単位').forEach(function (u) { if (done[u.id] >= 3 && !have[u.id]) add('空白', u.id, u['名前'] + ': 完了した依頼が' + done[u.id] + '件ありますが、記憶が1件もありません'); });
  var now = list.filter(function (m) { return !past[m.id]; }).map(function (m) { var g = wkGrams_(m.summary); return { id: m.id, set: g, words: Object.keys(g) }; });
  now.forEach(function (p, i) {
    now.slice(i + 1).forEach(function (q) {
      var both = p.words.filter(function (w) { return q.set[w]; }).length;
      if (both && both / (p.words.length + q.words.length - both) >= 0.7) add('重複', p.id, q.id + ' とほぼ同じ内容です');
    });
  });
  facts.broken.forEach(function (_, i) { add('読めない行', 'L' + (i + 1), '事実.md に形式の合わない行があります（消さずに残しています）'); });
  return { day: day, issues: issues };
}

/** ムニンが点検の結果を受け取る。直した後にもう一度呼ぶと、残りだけが出る */
function wkMemoryCheck(params, ai) {
  if (ai !== 'ムニン') throw wkErr_('FORBIDDEN_ROLE', 'wk_memory_check はムニンのみ実行できます');
  return wkWithLock_(function () {
    var st = wkStorage_(), h = wkMemoryHealth_(st, wkTodayJst_()), counts = {};
    wkSaveMemoryCheck_(h, false);
    h.issues.forEach(function (x) { counts[x.kind] = (counts[x.kind] || 0) + 1; });
    return { ok: true, day: h.day, total: h.issues.length, counts: counts, issues: h.issues.slice(0, 50), predicates: WK_PREDICATES };
  });
}

function wkReadMemoryCheck_() {
  try { return JSON.parse(wkProps_().getProperty(WK_PROP_MEMORY_CHECK) || 'null'); } catch (e) { return null; }
}

/** 点検日と、知らせる必要があるか（notice）を残す。前と同じ中身なら知らせ直さない */
function wkSaveMemoryCheck_(h, scheduled) {
  var old = wkReadMemoryCheck_() || {}, sig = wkSha256_(JSON.stringify(h.issues.map(function (x) { return [x.kind, x.id]; }))).slice(0, 16);
  var notice = !h.issues.length ? '' : scheduled ? (old.sig === sig ? '' : 'MEM-K' + h.day.replace(/-/g, '')) : '';
  wkProps_().setProperty(WK_PROP_MEMORY_CHECK, JSON.stringify({ day: scheduled || !old.day ? h.day : old.day, sig: sig, count: h.issues.length, notice: notice }));
}

/** 次に点検する時刻（日本時間の4:30、7日おき）。記憶が無い間は点検しない */
function wkMemoryCheckDueMs_(st) {
  if (!wkListMemories_(st).length && !wkReadCandidates_(st).items.length) return null;
  var c = wkReadMemoryCheck_();
  if (c && wkIsDate_(c.day)) return Date.parse(c.day + 'T04:30:00+09:00') + WK_MEMORY_CHECK_DAYS * 86400000;
  var today = Date.parse(wkTodayJst_() + 'T04:30:00+09:00');
  return today > wkNowDate_().getTime() ? today : today + 86400000;
}

/** 定期点検。時刻が来ていなければ何もしない */
function wkMemoryCheckTick_(st) {
  var due = wkMemoryCheckDueMs_(st), c = wkReadMemoryCheck_();
  if (due === null) return false;
  if (c ? wkNowDate_().getTime() < due : Number(wkNowIso_().slice(11, 13)) !== 4) return false;
  wkSaveMemoryCheck_(wkMemoryHealth_(st, wkTodayJst_()), true);
  return true;
}
