// 作業層API — 定義.js
// 役割: 定数（シートスキーマ・22単位正本・状態順・承認種別・プロパティ名）と共通ユーティリティ
// ※ このファイルには秘密鍵・個人情報・実Drive/スプレッドシートIDを一切書かない。

var WK_SHEET_NAME = '作業層_台帳';
var WK_ROOT_FOLDER_NAME = '作業層';
var WK_PROGRESS_FOLDER_NAME = '進捗';
var WK_MEMORY_FOLDER_NAME = '記憶';
var WK_MEMORY_INDEX_NAME = '索引.md';

// スクリプトプロパティ名
var WK_PROP_AI_FOLDER_ID = 'AI_FOLDER_ID';
var WK_PROP_SHEET_ID = 'WORK_SHEET_ID';
var WK_PROP_ROOT_FOLDER_ID = 'WORK_ROOT_FOLDER_ID';
var WK_PROP_PROGRESS_FOLDER_ID = 'WORK_PROGRESS_FOLDER_ID';
var WK_PROP_MEMORY_FOLDER_ID = 'WORK_MEMORY_FOLDER_ID';
var WK_PROP_GLOBAL_STOP = 'WORK_GLOBAL_STOP';
var WK_PROP_OVERDUE_NOTIFIED = 'WORK_OVERDUE_NOTIFIED';
var WK_PROP_UNIT_FAILS = 'WORK_UNIT_FAILS';
var WK_PROP_GATE_META_PREFIX = 'WORK_GATE_META_';
var WK_PROP_SESSIONS = 'WORK_SESSIONS';
var WK_PROP_ALLOWED_EMAIL = 'ALLOWED_EMAIL';
var WK_PROP_OAUTH_CLIENT_ID = 'OAUTH_CLIENT_ID';
var WK_PROP_DISCORD_WEBHOOK = 'DISCORD_WEBHOOK_KADAI';
var WK_PROP_DISCORD_WEBHOOK_GENERAL = 'DISCORD_WEBHOOK_WORK_GENERAL';
var WK_PROP_DISCORD_WEBHOOK_APPROVAL = 'DISCORD_WEBHOOK_WORK_APPROVAL';
var WK_PROP_DISCORD_PREFIX = 'WORK_DISCORD_PREFIX';
var WK_PROP_KANRI_API_URL = 'KANRI_API_URL';
var WK_PROP_KANRI_BRIDGE_KEY = 'KANRI_BRIDGE_KEY';

var WK_LOCK_MS = 15000;
var WK_APPROVAL_TTL_MS = 24 * 3600 * 1000;
var WK_STALLED_MS = 24 * 3600 * 1000;
var WK_OVERDUE_ROUTE_MS = 30 * 60 * 1000;
var WK_SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
var WK_MEMORY_ATTACH_MAX = 10;
var WK_CANDIDATE_NAME = '候補.md';   // 各AIが出した記憶の候補。採否はムニンが決める
var WK_CANDIDATE_MAX = 200;
var WK_HALF_LIFE_DAYS = 14;
var WK_OVERDUE_MAX_ENTRIES = 100;

var WK_FIELDS = ['窓口', '学習', '生活', '機械層', '経済', '開発'];
var WK_STATUSES = ['あなた待ち', '停止', '確認中', '作業中', '振り分け待ち', '完了'];
var WK_STATUS_ORDER = {
  'あなた待ち': 0,
  '停止': 1,
  '確認中': 2,
  '作業中': 3,
  '振り分け待ち': 4,
  '完了': 5
};
var WK_GATE_KINDS = ['deploy', 'delete', 'send', 'purchase'];
var WK_GATE_KIND_LABEL = {
  deploy: '本番反映',
  delete: '削除',
  send: '外部送信',
  purchase: '購入'
};

var WK_OWNER_ACTIONS = [
  'wk_home', 'wk_unit', 'wk_submit', 'wk_assign', 'wk_decide',
  'wk_done', 'wk_stop', 'wk_resume', 'wk_graph', 'wk_records', 'wk_memory_open',
  'wk_bridge_ops', 'wk_bridge_rules', 'wk_bridge_rule_decide'
];
var WK_AI_ACTIONS = [
  'wk_next', 'wk_report', 'wk_verify', 'wk_route',
  'wk_memory', 'wk_propose', 'wk_recall', 'wk_fact', 'wk_memory_search', 'wk_memory_check', 'wk_gate', 'wk_claim', 'wk_missing'
];

var WK_AI_PROP_ALIASES = {
  'ムニン': ['WORK_KEY_ムニン', 'WORK_KEY_MUNIN'],
  'フギン': ['WORK_KEY_フギン', 'WORK_KEY_HUGIN'],
  'Claude': ['WORK_KEY_CLAUDE', 'WORK_KEY_Claude'],
  'Claude Code': ['WORK_KEY_CLAUDE_CODE', 'WORK_KEY_Claude_Code'],
  'Gemini': ['WORK_KEY_GEMINI', 'WORK_KEY_Gemini'],
  'Antigravity': ['WORK_KEY_ANTIGRAVITY', 'WORK_KEY_Antigravity'],
  'Grok': ['WORK_KEY_GROK', 'WORK_KEY_Grok']
};

// 席の区別。どの席として頼んだかで、減る使用量が決まる。Claude席とClaude Code、Gemini席とAntigravityは互いに代用しない。
// code_only: コード制作だけに使う。動くのは、本人が名指ししたときか、ムニンがコード制作と判断して振り分けたときだけ。
// as_is: Gemini／Claudeとしての仕事（調査・文案・相談など）をする席。使えないときは代用せず、使えないと表示する。
// pair: コード制作の席がいる単位に必ず加える相手の席（wkParseAssignees_）。
// via: 常駐サーバーから起動しない席。board = 掲示板で呼ぶ（別アカウントのMuse）、app = 本人のアプリ（Claude・Gemini）が答える
var WK_AI_SEATS = {
  'ムニン': { label: 'ムニン', via: 'board', role: '振り分けと相談' },
  'フギン': { label: 'フギン', role: '実行と検証' },
  'Claude': { label: 'Claude席', via: 'app', as_is: true, role: 'Claudeとしての調査・文案・相談' },
  'Claude Code': { label: 'Claude Code', code_only: true, pair: 'Claude', role: 'コード制作専用' },
  'Gemini': { label: 'Gemini席', via: 'app', as_is: true, role: 'Geminiとしての調査・文案・相談' },
  'Antigravity': { label: 'Antigravity', code_only: true, pair: 'Gemini', role: 'コード制作専用' },
  'Grok': { label: 'Grok Build（無料枠）', role: '調べものと相談' }
};
function wkSeat_(ai) { return WK_AI_SEATS[ai] || { label: String(ai || ''), role: '' }; }

var WK_SHEET_SCHEMAS = {
  '単位': ['id', '分野', '名前', '担当', '状態', '停止理由'],
  '依頼': ['id', '単位id', '本文', '状態', '担当', '次の一手', '開始回数', '不合格連続数', '作成', '更新'],
  '承認': ['id', '依頼id', '種類', '対象', '何が変わるか', '監査結果', '戻し方', 'hash', '状態', '期限', '使用時刻'],
  '記憶使用': ['日付', 'AI', '記憶id', '依頼id'],
  '出来事': ['時刻', '単位id', '依頼id', '誰が', '何を']
};

// 確定正本 22単位（複数所属には必ずムニンを含む。論文調査は削除済み）
var WK_INITIAL_UNITS = [
  // 窓口 (6)
  { id: 'u_work_layer', field: '窓口', name: '作業層', assignees: ['Claude', 'Antigravity', 'フギン', 'ムニン'] },
  { id: 'u_ikkatsu', field: '窓口', name: '一括管理', assignees: ['Antigravity', 'フギン', 'ムニン'] },
  { id: 'u_board', field: '窓口', name: '掲示板', assignees: ['フギン', 'ムニン'] },
  { id: 'u_meeting', field: '窓口', name: '3者AI会議', assignees: ['Claude', 'Gemini', 'ムニン'] },
  { id: 'u_aitips', field: '窓口', name: 'AI活用カード', assignees: ['ムニン', 'Gemini', 'Grok'] },
  { id: 'u_daily', field: '窓口', name: '日次報告・進捗共有', assignees: ['ムニン', 'フギン'] },
  // 学習 (7)
  { id: 'u_lms', field: '学習', name: 'LMS同期・課題管理', assignees: ['フギン'] },
  { id: 'u_materials', field: '学習', name: '授業資料の自動保存', assignees: ['フギン'] },
  { id: 'u_report', field: '学習', name: 'レポート作成', assignees: ['Claude', 'Gemini', 'ムニン'] },
  { id: 'u_notes', field: '学習', name: 'オリジナルノート・テスト対策', assignees: ['Claude', 'Gemini', 'フギン', 'ムニン'] },
  { id: 'u_exam', field: '学習', name: '予想問題・ノートに吸収', assignees: ['Gemini', 'フギン', 'ムニン'] },
  { id: 'u_textbook', field: '学習', name: '教科書読み取り', assignees: ['フギン'] },
  { id: 'u_grad', field: '学習', name: '院試勉強', assignees: ['ムニン', 'Claude'] },
  // 生活 (3)
  { id: 'u_focus', field: '生活', name: '集中ガード', assignees: ['フギン', 'Claude Code', 'ムニン'] },
  { id: 'u_sweep', field: '生活', name: '懸賞', assignees: ['フギン', 'ムニン'] },
  { id: 'u_meal', field: '生活', name: '献立・買い物リスト', assignees: ['Gemini', 'フギン', 'ムニン'] },
  // 機械層 (2)
  { id: 'u_mech_gas', field: '機械層', name: '承認・収集GAS #064', assignees: ['フギン', 'Claude Code', 'Antigravity', 'ムニン'] },
  { id: 'u_monitor', field: '機械層', name: '自動復旧・監視', assignees: ['フギン', 'Antigravity', 'ムニン'] },
  // 経済 (2)
  { id: 'u_stock', field: '経済', name: '株価予測実験', assignees: ['ムニン', 'Antigravity'], optional_assignees: ['Claude'] },
  { id: 'u_shanfro', field: '経済', name: 'シャンフロYouTube動画', assignees: ['ムニン', 'Claude'] },
  // 開発 (2)
  { id: 'u_hakosuu', field: '開発', name: '数式キーボード「はこすう」', assignees: ['Antigravity', 'Claude Code', 'ムニン'] },
  { id: 'u_latency', field: '開発', name: '遅延計測ツール', assignees: ['Antigravity', 'Claude Code', 'ムニン'] }
];

// ---------- 共通ユーティリティ ----------

function wkProps_() {
  return PropertiesService.getScriptProperties();
}

function wkNowDate_() {
  return new Date();
}

function wkNowMs_() {
  return wkNowDate_().getTime();
}

function wkNowIso_() {
  if (typeof aitNowIso_ === 'function') return aitNowIso_();
  return Utilities.formatDate(wkNowDate_(), 'Asia/Tokyo', "yyyy-MM-dd'T'HH:mm:ssXXX");
}

function wkTodayJst_() {
  return Utilities.formatDate(wkNowDate_(), 'Asia/Tokyo', 'yyyy-MM-dd');
}

function wkParseMs_(iso) {
  if (!iso) return NaN;
  var s = String(iso).trim().replace(' ', 'T');
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s += 'T00:00:00+09:00';
  else if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(s)) s += '+09:00';
  return Date.parse(s);
}

function wkSha256_(s) {
  if (typeof sha256Hex_ === 'function') return sha256Hex_(String(s));
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(s), Utilities.Charset.UTF_8);
  var out = '';
  for (var i = 0; i < bytes.length; i++) {
    var v = bytes[i] < 0 ? bytes[i] + 256 : bytes[i];
    out += ('0' + v.toString(16)).slice(-2);
  }
  return out;
}

function wkConstEq_(a, b) {
  a = String(a || '');
  b = String(b || '');
  if (!a || a.length !== b.length) return false;
  var ha = wkSha256_(a), hb = wkSha256_(b), diff = 0;
  for (var i = 0; i < ha.length; i++) diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  return diff === 0;
}

function wkRandomHex_(len) {
  var out = '';
  while (out.length < len) {
    out += Utilities.getUuid().replace(/-/g, '').toLowerCase();
  }
  return out.slice(0, len);
}

function wkErr_(code, message) {
  var e = new Error(message);
  e.code = code;
  return e;
}

/** 数式インジェクション対策（= / + / @ / 数式風の先頭 - を無害化）。文字列固定書式と併用する */
function wkSanitizeCell_(v) {
  var s = v == null ? '' : String(v);
  if (/^[\t\r\n ]*=/.test(s) || /^[\t\r\n ]*[+@]/.test(s) || /^[\t\r\n ]*-\s*[A-Za-z0-9_(]/.test(s)) {
    return "'" + s;
  }
  return s;
}

function wkParseAssignees_(v) {
  var list = (Array.isArray(v) ? v : String(v || '').split(/[,、・]/)).map(function (x) { return String(x || '').trim(); }).filter(Boolean);
  var out = [];
  list.forEach(function (a) {
    var pair = wkSeat_(a).pair;
    if (pair && list.indexOf(pair) < 0) out.push(pair);
    out.push(a);
  });
  return out;
}

function wkFormatAssignees_(list) {
  return wkParseAssignees_(list).join(',');
}

function wkShortId_(prefix) {
  var u = Utilities.getUuid().replace(/-/g, '').slice(0, 8).toUpperCase();
  var ts = Utilities.formatDate(wkNowDate_(), 'Asia/Tokyo', 'yyyyMMddHHmmss');
  return prefix + '-' + ts + '-' + u;
}

function wkReadJsonProp_(key, fallback) {
  var raw = wkProps_().getProperty(key);
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch (e) { return fallback; }
}

function wkWriteJsonProp_(key, obj) {
  wkProps_().setProperty(key, JSON.stringify(obj));
}
