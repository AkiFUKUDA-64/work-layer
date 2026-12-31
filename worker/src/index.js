// 作業層API（Cloudflare Workers 入口）
// POST /        … GAS版と同じ形式の API（{action, key|wkey, params, command_id?}）
// POST /mcp    … Claude・Geminiアプリのコネクタ（リモートMCP）。/oauth/* と /.well-known/* はそのサインイン
// GET  /ws      … 変化の即時配信（WebSocket）。鍵はURLに載せず、接続後の最初のメッセージで送る
// POST /admin/* … 移行専用（MIGRATION_KEY 登録中だけ有効）
import { WorkLedger } from './ledger.js';
import { mcp } from './mcp.js';
import { oauth } from './oauth.js';
export { WorkLedger };

const MAX_API_BYTES = 5 * 1024 * 1024;
const MAX_MCP_BYTES = 1024 * 1024;
const MAX_IMPORT_BYTES = 30 * 1024 * 1024;

const allowedOrigin = (req, env) => {
  const o = req.headers.get('Origin');
  if (!o) return ''; // ブラウザ以外（AI・GAS）は Origin を送らない。認証は鍵で行う
  return String(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).includes(o) ? o : null;
};

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (/^\/(?:mcp$|oauth\/|\.well-known\/oauth-)/.test(url.pathname)) {
      const big = () => new Response(null, { status: 413 });
      if (Number(req.headers.get('Content-Length') || 0) > MAX_MCP_BYTES) return big();
      const body = req.method === 'POST' ? await req.text() : '';
      if (body.length > MAX_MCP_BYTES) return big();
      const main = env.LEDGER.get(env.LEDGER.idFromName('main'), { locationHint: 'apac' });
      if (url.pathname === '/mcp') return mcp(req, body, main, url.origin);
      return (await oauth(req, url, body, main)) || new Response(null, { status: 404 });
    }
    const origin = allowedOrigin(req, env);
    const headers = { 'Cache-Control': 'no-store', Vary: 'Origin' };
    if (origin) headers['Access-Control-Allow-Origin'] = origin;
    const json = (o, status = 200) => new Response(o === null ? '' : JSON.stringify(o), {
      status, headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' }
    });

    if (origin === null) return json({ ok: false, code: 'FORBIDDEN_ORIGIN', error: '許可されていない画面からの接続です' }, 403);
    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...headers, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' } });
    }

    // 台帳は1つの Durable Object に集約（書込順が一意に決まる）。本人・AIとも日本が中心なので近くに置く
    const ledger = () => env.LEDGER.get(env.LEDGER.idFromName('main'), { locationHint: 'apac' });

    if (url.pathname === '/ws') {
      if (req.headers.get('Upgrade') !== 'websocket') return json({ ok: false, code: 'UPGRADE_REQUIRED', error: 'WebSocketで接続してください' }, 426);
      return ledger().fetch(req);
    }

    if (req.method === 'GET' && url.pathname === '/') return json({ ok: true, service: 'work-layer-api', backend: 'cloudflare' });
    if (req.method !== 'POST') return json({ ok: false, code: 'NOT_FOUND', error: 'not found' }, 404);

    const admin = url.pathname.startsWith('/admin/');
    if (!admin && url.pathname !== '/') return json({ ok: false, code: 'NOT_FOUND', error: 'not found' }, 404);
    const limit = admin ? MAX_IMPORT_BYTES : MAX_API_BYTES;
    if (Number(req.headers.get('Content-Length') || 0) > limit) return json({ ok: false, code: 'TOO_LARGE', error: '本文が大きすぎます' }, 413);
    const text = await req.text();
    if (text.length > limit) return json({ ok: false, code: 'TOO_LARGE', error: '本文が大きすぎます' }, 413);
    let body;
    try { body = JSON.parse(text || '{}'); } catch { return json({ ok: false, code: 'BAD_JSON', error: 'JSONを解析できませんでした' }); }

    if (admin) {
      const r = await ledger().admin(url.pathname.slice('/admin/'.length), (req.headers.get('Authorization') || '').replace(/^Bearer /, ''), body);
      return json(r.body, r.status);
    }
    return json(await ledger().command(body));
  }
};
