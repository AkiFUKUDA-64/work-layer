// 常駐サーバー（agent-server/）を、本物のworkerdと偽のAIで動かす共通部品。すべて架空データ。
'use strict';
const fs = require('fs'), path = require('path'), os = require('os');
const { spawn } = require('child_process');
const fakeAnthropic = require('./fakes/anthropic');
const { HOST_KEY } = require('./worker_runtime');
const ROOT = path.join(__dirname, '..');

async function startAgents(apiUrl, { key = HOST_KEY, env = {}, api, agents = {}, login = true, conf = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wk-agents-'));
  const ai = api || await fakeAnthropic();
  const claude = { type: 'claude', pass_env: ['ANTHROPIC_BASE_URL', 'DISABLE_TELEMETRY', 'CLAUDE_CONFIG_DIR'] };
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify({
    api: apiUrl, folder: dir, ...conf,
    agents: {
      'フギン': claude, 'Claude': claude, 'Claude Code': claude, 'Antigravity': { type: 'acp', command: path.join(__dirname, 'fakes/agy'), args: ['acp'] }, 'Gemini': { type: 'app' },
      'ムニン': { type: 'board' }, 'Grok': { type: 'acp', command: 'no-such-command' }, ...agents
    }
  }));
  fs.writeFileSync(path.join(dir, 'key'), key);
  // プランのアカウントでログイン済みの状態（架空の札）
  fs.mkdirSync(path.join(dir, '.claude'));
  if (login) fs.writeFileSync(path.join(dir, '.claude/.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fake-token', refreshToken: 'fake-refresh', expiresAt: Date.now() + 86400000, scopes: ['user:inference', 'user:profile'], subscriptionType: 'max' } }));
  let log = '', proc;
  const start = () => {
    proc = spawn(process.execPath, [path.join(ROOT, 'agent-server/server.mjs'), '--config', path.join(dir, 'agents.json'), '--key', path.join(dir, 'key')], {
      env: { PATH: process.env.PATH, HOME: dir, CLAUDE_CONFIG_DIR: path.join(dir, '.claude'), ANTHROPIC_BASE_URL: ai.url, DISABLE_TELEMETRY: '1', SECRET_TOKEN: 'must-not-leak', NO_PROXY: '*', ...env }
    });
    proc.stdout.on('data', (d) => { log += d; }); proc.stderr.on('data', (d) => { log += d; });
    proc.done = new Promise((r) => proc.on('exit', (c) => r(c)));
    return proc;
  };
  start();
  return { dir, ai, log: () => log, start, get proc() { return proc; }, close: async () => { proc.kill('SIGTERM'); await proc.done; if (!api) ai.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

/** 本人の画面と同じ接続。届いた変化から会話を組み立てる */
async function owner(w) {
  const s = (await w.post({ action: 'login', params: { credential: 'VALID_FAKE_TOKEN' } })).data;
  const ws = new WebSocket(w.url.replace(/^http/, 'ws') + '/ws');
  const o = { home: {}, msgs: new Map(), partials: [], agents: null, key: s.key };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    for (const x of m.type === 'batch' ? m.messages : [m]) {
      if (x.type === 'snapshot') o.units = new Map(x.home.units.map((u) => [u.id, u]));
      if (x.type === 'snapshot') o.home = Object.fromEntries(x.home.requests.map((r) => [r.id, r]));
      if (x.type === 'patch') { x.home.requests.forEach((r) => { o.home[r.id] = r; }); (x.chat || []).forEach((c) => o.msgs.set(c.id, { ...c, _t: performance.now() })); o.stop = x.home.global_stop.active; }
      if (x.type === 'partial') o.partials.push({ ...x.message, _t: performance.now() });
      if (x.type === 'agents') o.agents = x;
    }
  };
  await new Promise((r) => { ws.onopen = r; });
  ws.send(JSON.stringify({ type: 'auth', key: s.key }));
  o.raw = (action, params) => w.post({ action, key: s.key, params });
  o.do = async (action, params) => { const r = await o.raw(action, params); if (!r.ok) throw new Error(action + ' ' + JSON.stringify(r)); return r.data; };
  o.of = (id, kind) => [...o.msgs.values()].filter((m) => m.request_id === id && (!kind || m.kind === kind)).sort((a, b) => a.seq - b.seq);
  o.until = async (fn, label, ms = 15000) => { const end = Date.now() + ms; for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error('時間切れ: ' + label + '\n' + JSON.stringify([...o.msgs.values()].slice(-6).map((m) => [m.kind, m.who, m.text, m.data]))); await new Promise((r) => setTimeout(r, 5)); } };
  o.close = () => ws.close();
  return o;
}
module.exports = { startAgents, owner };
