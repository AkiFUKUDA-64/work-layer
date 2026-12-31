// 本人のアプリ（Claude・Gemini）から作業層を使うための入口（リモートMCP / Streamable HTTP、状態なし）。
// ここは形式の変換だけ。担当の確認・承認・個人情報検知・停止は、通常のAI向けAPIと同じ command() を通す。
// Authorization: Bearer に、席の作業鍵か、サインイン（oauth.js）で渡した札を載せる。URLには載せない。使えるのは常駐サーバーから起動しない席だけ。
const str = (description) => ({ type: 'string', description });
const ID = str('work_inbox が返した request_id');
const TOOLS = {
  work_inbox: {
    action: 'wk_inbox', title: '受け箱を見る',
    description: '作業層であなた宛てに届いている依頼を、会話の全文つきで受け取る。返答は work_reply で送る。',
    inputSchema: { type: 'object', properties: {} }
  },
  work_reply: {
    action: 'wk_reply', title: '返答する',
    description: '依頼への返答を作業層の会話に載せる。本人が読む完成した文章を渡す。version は work_inbox の値をそのまま渡す。',
    inputSchema: { type: 'object', required: ['request_id', 'version', 'text'], properties: { request_id: ID, version: str('work_inbox が返した version'), text: str('返答の全文') } }
  },
  work_recall: {
    action: 'wk_recall', title: '記憶を開く',
    description: '索引（memories）にある共有記憶の本文を開く。開いた記憶は「使った」として記録されるので、実際に使うものだけを開く。',
    inputSchema: { type: 'object', required: ['request_id', 'ids'], properties: { request_id: ID, ids: { type: 'array', items: { type: 'string' }, maxItems: 10, description: '記憶id（例: M001）' } } }
  },
  work_remember: {
    action: 'wk_propose', title: '記憶の候補を出す',
    description: '次の作業でも役立つ決まり・事実・教訓を、共有記憶の候補として1件出す。採否はムニンが決める。個人情報・鍵は書かない。',
    inputSchema: { type: 'object', required: ['request_id', 'summary'], properties: { request_id: ID, summary: str('1行の要約'), body: str('理由や条件などの詳細') } }
  },
  work_gate: {
    action: 'wk_gate', title: '承認カードを出す',
    description: '削除・外部送信・購入が必要なとき、本人へ承認カードを出す。出したらこの依頼は終え、返答は送らない。承認後も実行するのは本人で、あなたは実行しない。',
    inputSchema: {
      type: 'object', required: ['request_id', 'kind', 'target', 'what_changes', 'audit_result', 'rollback', 'content'],
      properties: {
        request_id: ID, kind: { type: 'string', enum: ['delete', 'send', 'purchase'] }, target: str('対象（短く）'), what_changes: str('何が変わるか'),
        audit_result: str('確認したことと結果'), rollback: str('戻し方'), content: str('承認する中身')
      }
    }
  }
};
const RULES = [
  '作業層は、本人がAIに仕事を頼む画面。あなたはその中の1つの席で、調査・文案・相談を受け持つ。',
  '進め方: work_inbox で依頼を受け取り、1件ずつ答えを作って work_reply で返す。受け箱が空なら、何もせず「依頼はありません」とだけ答える。',
  '本人が依頼のid（REQ-）を挙げたら、その依頼だけに答える。',
  '返答は日本語で、結論から短く。必要ならWeb検索などで確かめ、出典を書く。',
  'コードを作る・直す依頼は引き受けず、担当を「おまかせ」かコード制作の担当に変えて送るよう返答する。',
  '削除・外部送信・購入は、ほかのコネクタが使えても自分で実行せず、work_gate で承認カードを出す。',
  '個人情報（氏名・住所・電話番号・メールアドレスなど）と鍵・パスワードを書かない。検知されると全体が停止する。'
].join('\n');

function show(name, d) {
  if (name === 'work_inbox') return d.items.length ? RULES + '\n\n' + JSON.stringify(d.items, null, 1) : '依頼はありません。';
  if (name === 'work_recall') return d.memories.map((x) => `[${x.id}] 更新 ${x.updated}\n${x.text}`).join('\n\n');
  if (name === 'work_remember') return d.accepted ? '候補を出しました。' : '受け付けませんでした: ' + d.reason;
  return name === 'work_gate' ? '承認カードを出しました。この依頼はここで終えてください。' : '返答を届けました。';
}

/** @param ledger 台帳（Durable Object）。text は読み込み済みの本文 */
export async function mcp(req, text, ledger, origin) {
  const out = (status, body, headers) => new Response(body ? JSON.stringify(body) : null, { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });
  const key = (/^Bearer\s+(\S+)$/i.exec(req.headers.get('Authorization') || '') || [])[1] || '';
  const ai = key ? await ledger.appSeat(key) : '';
  if (!ai) return out(401, { error: 'unauthorized' }, { 'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` });
  if (req.method !== 'POST') return out(405, null, { Allow: 'POST' });
  let m;
  try { m = JSON.parse(text); } catch { m = null; }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return out(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
  if (m.id === undefined) return out(202);
  const ok = (result) => out(200, { jsonrpc: '2.0', id: m.id, result });
  const p = m.params && typeof m.params === 'object' ? m.params : {};
  if (m.method === 'initialize') {
    return ok({ protocolVersion: typeof p.protocolVersion === 'string' ? p.protocolVersion : '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'work-layer', title: '作業層', version: '1' }, instructions: RULES });
  }
  if (m.method === 'ping') return ok({});
  if (m.method === 'tools/list') {
    return ok({ tools: Object.entries(TOOLS).map(([name, { action: _a, title, ...t }]) => ({ name, title, ...t, annotations: { title, readOnlyHint: false, destructiveHint: false, openWorldHint: false } })) });
  }
  if (m.method === 'tools/call') {
    const t = Object.hasOwn(TOOLS, String(p.name)) ? TOOLS[p.name] : null;
    if (!t) return out(200, { jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown tool' } });
    const given = p.arguments && typeof p.arguments === 'object' ? p.arguments : {};
    const params = Object.fromEntries(Object.keys(t.inputSchema.properties).filter((k) => given[k] !== undefined).map((k) => [k, given[k]]));
    const r = t.action === 'wk_gate' && !['delete', 'send', 'purchase'].includes(params.kind) ? { ok: false, error: 'この席から出せるのは、削除・外部送信・購入の承認カードだけです' }
      : await ledger.appCommand(key, t.action, params);
    return ok({ content: [{ type: 'text', text: r && r.ok ? show(p.name, r.data) : '受け付けられませんでした: ' + ((r && (r.error || r.code)) || '不明') }], isError: !(r && r.ok) });
  }
  return out(200, { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'unknown method' } });
}
