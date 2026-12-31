// 起動したAIに渡す道具（MCP / Streamable HTTP）。このPCの中だけで待ち受け、実行ごとに使い捨ての鍵で区別する。
import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';

const str = (description) => ({ type: 'string', description });
const TOOLS = {
  work_gate: {
    description: '本番反映・削除・外部送信・購入の前に、本人へ承認カードを出す。出したらそこで返答を終え、承認を待つ。本番反映は承認後に改めて呼び出される。削除・外部送信・購入は本人が実行する。',
    inputSchema: {
      type: 'object', required: ['kind', 'target', 'what_changes', 'audit_result', 'rollback', 'content'],
      properties: {
        kind: { type: 'string', enum: ['deploy', 'delete', 'send', 'purchase'] }, target: str('対象（短く）'), what_changes: str('何が変わるか'),
        audit_result: str('確認したことと結果'), rollback: str('戻し方'), content: str('承認する中身。本番反映は、承認後に実行するコマンドを1行でそのまま書く')
      }
    }
  },
  work_report: { description: '成果をフギンの検証へ提出する。検証を求められたときだけ使う。', inputSchema: { type: 'object', required: ['result'], properties: { result: str('成果の要約') } } },
  work_verify: { description: '検証結果を記録する。', inputSchema: { type: 'object', required: ['pass', 'reason'], properties: { pass: { type: 'boolean' }, reason: str('根拠'), needs_owner: { type: 'boolean', description: '本人の確認が必要なら true' } } } },
  work_route: { description: '担当AIを決めて記録する。', inputSchema: { type: 'object', required: ['assignee'], properties: { assignee: str('担当AIの名前'), code: { type: 'boolean', description: 'コードを作る・直す依頼なら true。コード制作専用の担当を選ぶときは必須' }, next_step: str('次の一手') } } }
};
const FOR = { work: ['work_gate', 'work_report'], verify: ['work_verify'], route: ['work_route'] };

export async function startMcp(call) {
  const sessions = new Map();
  const find = (h) => {
    const got = Buffer.from(String(h || '').replace(/^Bearer /, ''));
    for (const [t, s] of sessions) { const w = Buffer.from(t); if (w.length === got.length && timingSafeEqual(w, got)) return s; }
    return null;
  };
  const server = createServer((req, res) => {
    const end = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(body ? JSON.stringify(body) : ''); };
    const s = find(req.headers.authorization);
    if (!s || req.headers.origin) return end(401);
    if (req.method !== 'POST') return end(405);
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { raw += c; if (raw.length > 1e6) req.destroy(); });
    req.on('end', async () => {
      let m;
      try { m = JSON.parse(raw); } catch { return end(400); }
      if (!m || m.id === undefined) return end(202);
      const ok = (result) => end(200, { jsonrpc: '2.0', id: m.id, result });
      if (m.method === 'initialize') return ok({ protocolVersion: (m.params && m.params.protocolVersion) || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'work', version: '1' } });
      if (m.method === 'ping') return ok({});
      if (m.method === 'tools/list') return ok({ tools: s.tools.map((name) => ({ name, ...TOOLS[name] })) });
      if (m.method === 'tools/call' && s.tools.includes(m.params && m.params.name)) {
        const r = await call(s.runId, m.params.name, m.params.arguments || {});
        const text = r.ok ? (m.params.name === 'work_gate' ? '承認カードを出しました。ここで返答を終えて、本人の判断を待ってください。' : '記録しました。') : '受け付けられませんでした: ' + (r.error || r.code);
        return ok({ content: [{ type: 'text', text }], isError: !r.ok });
      }
      return end(200, { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'unknown method' } });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  return {
    open(runId, purpose) {
      const token = randomBytes(24).toString('hex');
      sessions.set(token, { runId, tools: FOR[purpose] || [] });
      return { url, authorization: 'Bearer ' + token, close: () => sessions.delete(token) };
    },
    close: () => server.close()
  };
}
