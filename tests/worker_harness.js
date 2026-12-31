// Worker版エンジン（worker/src/engine.js）を Node の SQLite 上で動かす試験台。
// tests/work_layer_test.js の makeWorkHarness と同じ窓口を持ち、GAS版と同じ試験をそのまま流せる。すべて架空データ。
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
process.removeAllListeners('warning');
const { DatabaseSync } = require('node:sqlite');

const WORKER = path.join(__dirname, '..', 'worker');
execFileSync(process.execPath, [path.join(WORKER, 'build.mjs')], { stdio: ['ignore', 'ignore', 'inherit'] });
const { Engine } = require(path.join(WORKER, 'src', 'engine.js'));

function makeDb() {
  const sql = new DatabaseSync(':memory:');
  let depth = 0;
  return {
    sql,
    db: { all: (q, ...p) => sql.prepare(q).all(...p), run: (q, ...p) => { sql.prepare(q).run(...p); } },
    tx(fn) {
      if (depth) throw new Error('トランザクションが入れ子です');
      depth++; sql.exec('BEGIN');
      try { const v = fn(); sql.exec('COMMIT'); return v; } catch (e) { sql.exec('ROLLBACK'); throw e; } finally { depth--; }
    }
  };
}

const OWNER_KEY = 'a'.repeat(96);
const KEYS = {
  'ムニン': 'TEST_KEY_MUNIN_' + '1'.repeat(24),
  'フギン': 'TEST_KEY_HUGIN_' + '2'.repeat(24),
  'Claude': 'TEST_KEY_CLAUDE_' + '3'.repeat(24),
  'Gemini': 'TEST_KEY_GEMINI_' + '4'.repeat(24),
  'Antigravity': 'TEST_KEY_ANTIGRAVITY_' + '5'.repeat(20)
};
const ENV_KEYS = /^(?:ALLOWED_EMAIL|OAUTH_CLIENT_ID|WORK_DISCORD_PREFIX|KANRI_|DISCORD_|WORK_KEY_)/;

function makeWorkHarness(initialNowIso) {
  let nowMs = Date.parse(initialNowIso || '2026-12-31T10:00:00+09:00');
  class FakeDate extends Date {
    constructor(...a) { if (a.length) super(...a); else super(nowMs); }
    static now() { return nowMs; }
  }
  const env = {
    ALLOWED_EMAIL: 'owner@example.test',
    OAUTH_CLIENT_ID: 'fake-client-id.apps.googleusercontent.com',
    'WORK_KEY_ムニン': KEYS['ムニン'], 'WORK_KEY_フギン': KEYS['フギン'],
    WORK_KEY_CLAUDE: KEYS['Claude'], WORK_KEY_GEMINI: KEYS['Gemini'], WORK_KEY_ANTIGRAVITY: KEYS['Antigravity'],
    DISCORD_WEBHOOK_KADAI: 'https://discord.example.test/webhook/dummy'
  };
  const { sql, db, tx } = makeDb();
  const engine = new Engine({ db, tx, env, Date: FakeDate });
  // 鍵発行の補助関数（GAS専用）も試験できるよう、試験台だけ環境変数への書込を許す。本体は拒否する
  const strict = engine.properties.bind(engine);
  engine.properties = () => ({
    ...strict(),
    setProperty: (k, v) => { if (ENV_KEYS.test(k)) env[k] = String(v); else strict().setProperty(k, v); },
    deleteProperty: (k) => { if (ENV_KEYS.test(k)) delete env[k]; else strict().deleteProperty(k); }
  });
  const discordPosts = [], bridgeRequests = [];

  function flush() {
    for (const m of engine.dueOutbox()) {
      discordPosts.push({ url: m.url, payload: JSON.parse(m.payload) });
      engine.settleOutbox(m, true);
    }
  }

  function remote(p) {
    const json = (o) => ({ status: 200, text: JSON.stringify(o) });
    if (p.url.startsWith('https://oauth2.googleapis.com/tokeninfo?id_token=')) {
      if (decodeURIComponent(p.url.split('id_token=')[1]) !== 'VALID_FAKE_TOKEN') return { status: 400, text: '{"error":"invalid_token"}' };
      return json({ email: 'owner@example.test', email_verified: true, aud: env.OAUTH_CLIENT_ID, exp: Math.floor(nowMs / 1000) + 3600 });
    }
    const b = JSON.parse(p.payload);
    bridgeRequests.push({ url: p.url, body: b });
    if (b.bridge_key !== env.KANRI_BRIDGE_KEY) return json({ ok: false, error: 'invalid bridge_key' });
    if (b.action === 'bridge_ops_view') return json({ ok: true, data: { ledger: { rev: 1 }, observed: { generated_at: '2026-12-31T09:58:00+09:00' }, items: [] } });
    if (b.action === 'bridge_rules') return json({ ok: true, data: { rules: [{ id: 'rp_1', tabName: 'LMS除外', row: 2, before: ['A'], after: ['B'], reason: '架空' }] } });
    if (b.action === 'bridge_rule_decide') return json({ ok: true, data: { ok: true, id: b.params.id, yes: b.params.yes } });
    return json({ ok: false, error: 'forbidden bridge action' });
  }

  /** Durable Object と同じ手順（通信待ちなら通信してから再実行） */
  function execute(body) {
    const fetched = new Map();
    let r = engine.execute(body, fetched);
    while (r.pending) { fetched.set(r.pending.id, remote(r.pending)); r = engine.execute(body, fetched); }
    flush();
    return r;
  }
  function post(body) {
    const r = execute(body);
    return r.response ? JSON.parse(JSON.stringify(r.response)) : { ok: false, code: 'UNAUTHORIZED', error: 'ログインが必要です' };
  }

  // 試験が業務関数を直接呼ぶための窓口
  const ctx = {};
  for (const [k, v] of Object.entries(engine.rules)) {
    ctx[k] = typeof v !== 'function' ? v : (...a) => {
      engine.run_ = { fetched: new Map(), events: [], pending: null };
      try { return v(...a); } finally { engine.run_ = null; flush(); }
    };
  }
  ctx.doPost = (e) => {
    let body;
    try { body = JSON.parse(e.postData.contents); } catch { return { text: JSON.stringify({ ok: false, code: 'BAD_JSON', error: 'JSONを解析できませんでした' }) }; }
    const r = execute(body);
    return { text: r.response ? JSON.stringify(r.response) : '' };
  };
  ctx.wkInit = () => {
    const st = ctx.wkStorage_();
    const units = ctx.wkReadRows_(st.ss, '単位');
    units.forEach((u) => ctx.wkWriteProgressFile_(st, u.id));
    return { ok: true, unit_count: units.length };
  };
  ctx.doGet = () => ({ text: JSON.stringify(engine.rules.doGet()) });
  ctx.DriveApp = { getFolderById: () => engine.store.folder('記憶') };

  const props = new Proxy({}, {
    get: (_, k) => { const v = ENV_KEYS.test(k) ? env[k] : engine.store.getProp(k); return v == null ? undefined : v; },
    set: (_, k, v) => { if (ENV_KEYS.test(k)) env[k] = v; else engine.store.setProp(k, v); return true; },
    deleteProperty: (_, k) => { if (ENV_KEYS.test(k)) delete env[k]; else engine.store.deleteProp(k); return true; }
  });
  props.WORK_SESSIONS = JSON.stringify({ [ctx.wkSha256_(OWNER_KEY)]: { exp: nowMs + 30 * 86400000, created: '2026-12-31T00:00:00+09:00' } });

  const ss = {
    getSheetByName: (name) => ({
      get _rows() { return engine.store.sheets[name]; },
      appendRow: (arr) => { engine.store.append(name, arr); },
      getLastRow: () => engine.store.sheets[name].length,
      getRange: (r, c) => ({
        getValues: () => [[engine.store.sheets[name][r - 1][c - 1]]],
        setValues: (v) => { engine.store.sheets[name][r - 1][c - 1] = v[0][0]; }
      })
    })
  };
  return {
    isWorker: true, engine, sql, env, execute, strictProperties: strict, g: { props, folders: {} }, ctx, post, OWNER_KEY, KEYS, discordPosts, bridgeRequests,
    lockEvents: [], formatCalls: [], insertRowsCalls: [],
    setNow: (iso) => { nowMs = Date.parse(iso); },
    advanceMin: (m) => { nowMs += m * 60000; },
    getSpreadsheet: () => ss, ss: () => ss,
    rows: (name) => engine.store.readRows(name),
    progressContent: (unitId) => engine.store.files.get('進捗/' + unitId + '.md') || '',
    owner: (action, params) => post({ action, key: OWNER_KEY, params: params || {} }),
    ai: (aiName, action, params) => post({ action, wkey: KEYS[aiName], ai: aiName, params: params || {} })
  };
}

/** GAS版の試験台（tests/work_layer_test.js の makeWorkHarness）を、試験本体を走らせずに借りる */
function gasHarness() {
  const file = path.join(__dirname, 'work_layer_test.js');
  const src = fs.readFileSync(file, 'utf8').split('// WK_BACKEND=worker で')[0];
  return new Function('require', '__dirname', src + '\nreturn makeWorkHarness;')((m) => require(m.startsWith('./') ? path.join(__dirname, m) : m), __dirname);
}

module.exports = { makeWorkHarness, gasHarness, OWNER_KEY, KEYS };
