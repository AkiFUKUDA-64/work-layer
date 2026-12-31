// Cloudflare Workers の実行環境（workerd）を手元で起動し、画面も配る。Google・Discord・管理APIだけ模擬。すべて架空データ。
// 先に worker/ で npm ci が必要。
'use strict';
const fs = require('fs'), http = require('http'), path = require('path');
const { execFileSync } = require('child_process');
const ROOT = path.join(__dirname, '..'), WORKER = path.join(ROOT, 'worker');
const KEYS = { 'ムニン': 'TEST_MUNIN_' + '1'.repeat(32), 'フギン': 'TEST_HUGIN_' + '2'.repeat(32), 'Claude': 'TEST_CLAUDE_' + '3'.repeat(32), 'Gemini': 'TEST_GEMINI_' + '4'.repeat(32) };
const WATCH_KEY = 'TEST_WATCH_' + '7'.repeat(32);
const HOST_KEY = 'TEST_HOST_' + '8'.repeat(32);
const MIGRATION_KEY = 'TEST_MIGRATION_' + '9'.repeat(32);
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png' };

/** 画面の配信。接続先だけ差し替え、CSP は本番の内容に手元の接続先を足すだけにする */
function servePage({ backend, apiUrl, dir = ROOT, extra, port = 0, entry = 'classic.html' }) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      if (extra && extra(req, res, u)) return;
      const p = u.pathname === '/' ? '/' + entry : u.pathname;
      const fp = path.join(dir, p);
      if (!fp.startsWith(dir) || !fs.existsSync(fp)) { res.writeHead(404); res.end(); return; }
      let data = fs.readFileSync(fp);
      if (p === '/config.js') {
        data = data.toString().replace(/BACKEND: '\w+'/, `BACKEND: '${backend}'`).replace(/WORKER_URL: '[^']+'/, `WORKER_URL: '${apiUrl}'`).replace(/API_URL: '[^']+'/, `API_URL: '${apiUrl}'`).replace(/RELAY_URL: '[^']*'/, "RELAY_URL: '/__relay'");
      }
      if (p.endsWith('.html')) {
        const local = apiUrl.startsWith('http') ? `${apiUrl} ${apiUrl.replace(/^http/, 'ws')}` : '';
        data = data.toString().replace(/<script src="https:\/\/accounts[^>]*><\/script>/, '').replace("connect-src 'self'", `connect-src 'self' ${local}`);
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
      res.end(data);
    });
    server.listen(port, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

async function startWorker({ origin, persist, port = 0 }) {
  if (!startWorker.built) {
    execFileSync(path.join(WORKER, 'node_modules/.bin/wrangler'), ['deploy', '--dry-run', '--env=', '--outdir', '.wrangler/dry'], { cwd: WORKER, stdio: 'ignore', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
    startWorker.built = true;
  }
  const { Miniflare, Response, convertV4MiniflareOptions } = require(path.join(WORKER, 'node_modules/miniflare'));
  const outbound = [];
  const mf = new Miniflare({ ...convertV4MiniflareOptions({
    port, host: '127.0.0.1', modules: true, scriptPath: path.join(WORKER, '.wrangler/dry/index.js'),
    compatibilityDate: '2026-12-01', compatibilityFlags: ['nodejs_compat'],
    durableObjects: { LEDGER: { className: 'WorkLedger', useSQLite: true } },
    bindings: {
      ALLOWED_ORIGINS: origin, ALLOWED_EMAIL: 'owner@example.test', OAUTH_CLIENT_ID: 'fake-client', MIGRATION_KEY,
      WORK_KEY_MUNIN: KEYS['ムニン'], WORK_KEY_HUGIN: KEYS['フギン'], WORK_KEY_CLAUDE: KEYS['Claude'], WORK_KEY_GEMINI: KEYS['Gemini'], WORK_KEY_WATCH: WATCH_KEY, WORK_KEY_HOST: HOST_KEY, DISCORD_WEBHOOK_WORK_APPROVAL: 'https://discord.example.test/approval', DISCORD_WEBHOOK_WORK_GENERAL: 'https://discord.example.test/general',
      KANRI_API_URL: 'https://kanri.example.test/exec', KANRI_BRIDGE_KEY: 'b'.repeat(64)
    },
    outboundService: async (req) => {
      const u = new URL(req.url), body = req.method === 'POST' ? await req.text() : '';
      outbound.push({ url: u.origin + u.pathname, body });
      if (u.hostname === 'oauth2.googleapis.com') {
        if (u.searchParams.get('id_token') !== 'VALID_FAKE_TOKEN') return Response.json({ error: 'invalid' }, { status: 400 });
        return Response.json({ email: 'owner@example.test', email_verified: 'true', aud: 'fake-client', exp: String(Math.floor(Date.now() / 1000) + 3600) });
      }
      if (u.hostname === 'kanri.example.test') return Response.json({ ok: true, data: { rules: [] } });
      return new Response(null, { status: 204 });
    }
  }), ...(persist ? { resourcePersistencePath: persist } : {}) });
  const url = (await mf.ready).href.replace(/\/$/, '');
  const post = async (body, headers) => { const t = await (await fetch(url + '/', { method: 'POST', body: JSON.stringify(body), headers })).text(); return t ? JSON.parse(t) : null; };
  return {
    mf, url, outbound, post,
    ai: (ai, action, params) => post({ action, ai, wkey: KEYS[ai], params: params || {} }),
    admin: (op, body, key = MIGRATION_KEY) => fetch(url + '/admin/' + op, { method: 'POST', body: JSON.stringify(body || {}), headers: { Authorization: 'Bearer ' + key } })
  };
}

/** AI側の常駐接続 */
async function aiSocket(url, ai, key = KEYS[ai]) {
  const ws = new WebSocket(url.replace(/^http/, 'ws') + '/ws');
  const got = [], waiters = [];
  ws.onmessage = (e) => { const m = JSON.parse(e.data); m._at = performance.now(); got.push(m); waiters.splice(0).forEach((f) => f()); };
  const closed = new Promise((r) => { ws.onclose = (e) => r(e.code); });
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  ws.send(JSON.stringify({ type: 'auth', ai, wkey: key }));
  const until = async (fn, ms = 5000) => {
    const end = Date.now() + ms;
    for (;;) { const m = got.find(fn); if (m) return m; if (Date.now() > end) throw new Error('AI側に届きません'); await Promise.race([new Promise((r) => waiters.push(r)), new Promise((r) => setTimeout(r, 100))]); }
  };
  return { ws, got, closed, until };
}
module.exports = { servePage, startWorker, aiSocket, KEYS, WATCH_KEY, HOST_KEY, MIGRATION_KEY };
