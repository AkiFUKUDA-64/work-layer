// 本人のアプリ（Claude・Gemini）が /mcp につなぐときのサインイン（OAuth 2.1・PKCE必須・公開クライアント）。
// 本人がその席の作業鍵を1回入力して許可する。アプリへ渡すのは期限つきの札だけで、作業鍵は渡さない。
// 札は作業鍵に結び付く。作業鍵を変える・消すと、発行済みの札もすべて使えなくなる。
import { createHash, randomBytes } from 'node:crypto';

const CODE_MS = 60000, ACCESS_MS = 3600000, REFRESH_MS = 180 * 86400000, GRACE_MS = 60000;
// 戻り先はこの2社のアプリだけ。席も取り違えない（GeminiのアプリをClaudeの席にはつなげない）
const APPS = [
  { ai: 'Claude', name: 'Claude', to: /^https:\/\/claude\.(?:ai|com)\/api\/mcp\/auth_callback$/ },
  { ai: 'Gemini', name: 'Gemini', to: /^https:\/\/oauth-redirect(?:-sandbox|-test)?\.googleusercontent\.com\/[ra]\/[\w.~-]+$/ }
];
const appOf = (uri) => APPS.find((a) => a.to.test(String(uri || ''))) || null;
const hash = (s) => createHash('sha256').update(String(s)).digest('hex');
const token = (p) => p + randomBytes(32).toString('base64url');

/** 札の保存（台帳の中）。値そのものは保存せず、ハッシュだけを置く */
export class Grants {
  constructor(db, now, seatKey) {
    Object.assign(this, { db, now, seatKey });
    db.run('CREATE TABLE IF NOT EXISTS app_grants (hash TEXT PRIMARY KEY, kind TEXT NOT NULL, ai TEXT NOT NULL, bind TEXT NOT NULL, client TEXT NOT NULL, redirect TEXT NOT NULL, challenge TEXT NOT NULL, exp INTEGER NOT NULL)');
  }
  put(kind, prefix, ms, g) {
    const t = token(prefix);
    this.db.run('DELETE FROM app_grants WHERE exp < ?', this.now());
    this.db.run('INSERT INTO app_grants (hash, kind, ai, bind, client, redirect, challenge, exp) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', hash(t), kind, g.ai, g.bind, g.client, g.redirect, g.challenge, this.now() + ms);
    return t;
  }
  get(kind, t) {
    const g = this.db.all('SELECT * FROM app_grants WHERE hash = ? AND kind = ? AND exp >= ?', hash(t), kind, this.now())[0];
    const key = g && this.seatKey(g.ai);
    return key && hash(key) === g.bind ? g : null;
  }
  seatOf(t) { const g = this.get('access', t); return g ? g.ai : ''; }

  /** 本人が入力した作業鍵を確かめた後に呼ぶ */
  code(ai, q) {
    return this.put('code', 'wlc_', CODE_MS, { ai, bind: hash(this.seatKey(ai)), client: q.client_id, redirect: q.redirect_uri, challenge: q.code_challenge });
  }
  exchange(p) {
    const bad = { status: 400, body: { error: 'invalid_grant' } };
    let g = null;
    if (p.grant_type === 'authorization_code') {
      g = this.get('code', p.code);
      if (g) this.db.run('DELETE FROM app_grants WHERE hash = ?', g.hash); // 1回だけ
      if (!g || g.redirect !== p.redirect_uri || createHash('sha256').update(String(p.code_verifier || '')).digest('base64url') !== g.challenge) return bad;
    } else if (p.grant_type === 'refresh_token') {
      g = this.get('refresh', p.refresh_token);
      if (g) this.db.run('UPDATE app_grants SET exp = MIN(exp, ?) WHERE hash = ?', this.now() + GRACE_MS, g.hash); // 応答を取りこぼした再送だけは許す
    } else return { status: 400, body: { error: 'unsupported_grant_type' } };
    if (!g || g.client !== p.client_id) return bad;
    return { status: 200, body: { access_token: this.put('access', 'wla_', ACCESS_MS, g), token_type: 'Bearer', expires_in: ACCESS_MS / 1000, refresh_token: this.put('refresh', 'wlr_', REFRESH_MS, g), scope: 'work' } };
  }
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const FIELDS = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'];

function page(status, body, action = '') {
  return new Response(`<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>作業層につなぐ</title><style>body{font:16px/1.7 system-ui,sans-serif;max-width:30rem;margin:12vh auto;padding:0 20px;color-scheme:light dark}input,button{font:inherit;width:100%;box-sizing:border-box;padding:10px 12px;margin:6px 0 12px;border-radius:10px;border:1px solid #8888}button{background:#1a66d0;color:#fff;border:0}.bad{color:#c22}</style><h1>作業層につなぐ</h1>${body}</html>`, {
    status, headers: {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action ${action || "'none'"}`
    }
  });
}

/** OAuthの入口。対象外のURLなら null。text は読み込み済みの本文 */
export async function oauth(req, url, text, ledger) {
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  const at = url.origin, path = url.pathname, post = req.method === 'POST';
  if (/^\/\.well-known\/oauth-protected-resource(?:\/mcp)?$/.test(path)) return json({ resource: at + '/mcp', authorization_servers: [at], bearer_methods_supported: ['header'], scopes_supported: ['work'] });
  if (/^\/\.well-known\/oauth-authorization-server(?:\/mcp)?$/.test(path)) {
    return json({
      issuer: at, authorization_endpoint: at + '/oauth/authorize', token_endpoint: at + '/oauth/token', registration_endpoint: at + '/oauth/register', scopes_supported: ['work'],
      response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'], authorization_response_iss_parameter_supported: true
    });
  }
  if (path === '/oauth/register' && post) {
    let b;
    try { b = JSON.parse(text); } catch { b = null; }
    const uris = b && Array.isArray(b.redirect_uris) ? b.redirect_uris.slice(0, 20).map(String) : [];
    if (!uris.length || !uris.every(appOf)) return json({ error: 'invalid_redirect_uri', error_description: 'ClaudeとGeminiのアプリだけが登録できます' }, 400);
    // 登録は保存しない。戻り先は許可の画面とコードの引き換えで毎回確かめる
    return json({ client_id: 'work-' + randomBytes(12).toString('hex'), client_id_issued_at: Math.floor(Date.now() / 1000), client_name: String(b.client_name || '').slice(0, 80), redirect_uris: uris, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', scope: 'work' }, 201);
  }
  if (path === '/oauth/token' && post) {
    const r = await ledger.appExchange(Object.fromEntries(new URLSearchParams(text)));
    return json(r.body, r.status);
  }
  if (path === '/oauth/authorize' && (post || req.method === 'GET')) {
    const src = post ? new URLSearchParams(text) : url.searchParams;
    const q = Object.fromEntries(FIELDS.map((k) => [k, String(src.get(k) || '')]));
    const app = appOf(q.redirect_uri);
    if (!app || !q.client_id || q.client_id.length > 200) return page(400, '<p class="bad">つなげるのは、ClaudeとGeminiのアプリだけです。</p>');
    const back = (o) => { const u = new URL(q.redirect_uri); for (const [k, v] of Object.entries({ ...o, state: q.state, iss: at })) if (v) u.searchParams.set(k, v); return new Response(null, { status: 303, headers: { Location: u.href, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } }); };
    if (q.response_type !== 'code') return back({ error: 'unsupported_response_type' });
    if (q.code_challenge_method !== 'S256' || !/^[\w-]{43}$/.test(q.code_challenge)) return back({ error: 'invalid_request' });
    if (q.resource && q.resource.replace(/\/$/, '') !== at + '/mcp') return back({ error: 'invalid_target' });
    let note = '';
    if (post) {
      const code = await ledger.appAllow(app.ai, String(src.get('key') || '').trim(), q);
      if (code) return back({ code });
      note = `<p class="bad">鍵が違います。${esc(app.name)}席の作業鍵を入れてください。</p>`;
    }
    return page(note ? 403 : 200, `<p><b>${esc(app.name)}アプリ</b>が、作業層の${esc(app.name)}席あての依頼を読み、返答できるようにします。</p>${note}<form method="post" action="/oauth/authorize">${FIELDS.map((k) => `<input type="hidden" name="${k}" value="${esc(q[k])}">`).join('')}<label>${esc(app.name)}席の作業鍵<input type="password" name="key" autocomplete="off" required autofocus></label><button>許可してつなぐ</button></form><p>自分でつなごうとした覚えがなければ、入力せずに閉じてください。</p><p style="font-size:13px;word-break:break-all">つなぐ先: ${esc(q.redirect_uri)}</p>`,
      `'self' ${new URL(q.redirect_uri).origin}`);
  }
  return null;
}
