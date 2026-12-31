// 起動したAIに渡す道具（MCP / Streamable HTTP）。このPCの中だけで待ち受け、実行ごとに使い捨ての鍵で区別する。
import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';

const str = (description) => ({ type: 'string', description });
const FACTS = {
  type: 'array', maxItems: 10, description: '後で変わる内容（設定値・期日・担当など）を、期間つきの事実として添える',
  items: {
    type: 'object', required: ['subject', 'predicate', 'object'],
    properties: {
      subject: str('案件の名前、AIの名前、記憶id（M001）、依頼id のどれか'),
      predicate: { type: 'string', enum: ['決まり', '状況', '期日', '受け持つ', '依存する', '置き換える', '関連する'], description: '決まり・状況・期日は同時に1つだけ。関連する は意味まで言えないときだけ' },
      topic: str('項目名（例: 同期の間隔）'), object: str('内容。期日は YYYY-MM-DD'),
      valid_from: str('いつから（YYYY-MM-DD）。省くと今日'), valid_to: str('終わる日（この日にはもう有効でない）。決まっているときだけ'),
      confidence: { type: 'number', description: '確かさ（0より大きく1以下）。推測なら0.5未満' }
    }
  }
};
const SEARCH = {
  query: str('曖昧な言葉・似た記憶を探すとき。近い順に返る'),
  subject: str('構造検索: 案件の名前・AIの名前・記憶id・依頼id'),
  predicate: { type: 'string', enum: ['決まり', '状況', '期日', '受け持つ', '依存する', '置き換える', '関連する'] },
  topic: str('項目名'), object: str('内容が一致するもの'), not_object: str('内容がこれ以外のもの'),
  at: str('その日に有効だった事実（YYYY-MM-DD）。all で終わったものも含む。省くと今日'),
  count: { type: 'boolean', description: '件数だけを返す' }, missing: { type: 'boolean', description: 'predicate の事実が無い案件を返す' }
};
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
  work_route: { description: '担当AIを決めて記録する。', inputSchema: { type: 'object', required: ['assignee'], properties: { assignee: str('担当AIの名前'), code: { type: 'boolean', description: 'コードを作る・直す依頼なら true。コード制作専用の担当を選ぶときは必須' }, next_step: str('次の一手') } } },
  work_recall: { description: '索引にある共有記憶の本文を開く。開いた記憶は「使った」として記録されるので、実際に使うものだけを開く。', inputSchema: { type: 'object', required: ['ids'], properties: { ids: { type: 'array', items: { type: 'string' }, maxItems: 10, description: '記憶id（例: M001）' } } } },
  work_remember: { description: '共有記憶の候補を1件出す。次の作業でも役立つ決まり・事実・教訓だけ。採否と書き込みはムニンが行う。個人情報・鍵は書かない。', inputSchema: { type: 'object', required: ['summary'], properties: { summary: str('1行の要約'), body: str('理由や条件などの詳細'), target_id: str('今ある記憶の書き直しを提案するなら、その記憶id'), facts: FACTS } } },
  work_search: { description: '記憶を探す。言い回しが曖昧なときは query。誰が・何を・いつまで・全部・件数・〜以外・〜が無い・ある時点のことは subject・predicate・at・count・missing を使う（漏れなく返る）。何も付けなければ、いま有効な事実だけが返る。', inputSchema: { type: 'object', properties: SEARCH } }
};
const FOR = { work: ['work_gate', 'work_report', 'work_recall', 'work_search', 'work_remember'], verify: ['work_verify', 'work_recall', 'work_search'], route: ['work_route'] };

export async function startMcp(call) {
  const sessions = new Map();
  const find = (h) => {
    const got = Buffer.from(String(h || '').replace(/^Bearer /, ''));
    for (const [t, s] of sessions) { const w = Buffer.from(t); if (w.length === got.length && timingSafeEqual(w, got)) return s; }
    return null;
  };
  const use = async (s, name, args) => {
    const r = s.runId && s.tools.includes(name) ? await call(s.runId, name, args || {}) : { ok: false, error: '使えない道具です' };
    const text = !r.ok ? '受け付けられませんでした: ' + (r.error || r.code)
      : name === 'work_gate' ? '承認カードを出しました。ここで返答を終えて、本人の判断を待ってください。'
        : name === 'work_search' ? r.data.text
        : r.data && r.data.memories ? r.data.memories.map((x) => `[${x.id}] 更新 ${x.updated}\n${x.text}`).join('\n\n')
          : r.data && r.data.accepted === false ? '受け付けませんでした: ' + r.data.reason : '記録しました。';
    return { text, isError: !r.ok };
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
        const r = await use(s, m.params.name, m.params.arguments);
        return ok({ content: [{ type: 'text', text: r.text }], isError: r.isError });
      }
      return end(200, { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'unknown method' } });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  return {
    open(runId, purpose) {
      const token = randomBytes(24).toString('hex');
      const s = { runId, tools: FOR[purpose] || [] };
      sessions.set(token, s);
      return { url, authorization: 'Bearer ' + token, tools: s.tools.map((name) => ({ name, ...TOOLS[name] })), use: (name, args) => use(s, name, args), attach: (id) => { s.runId = id; }, close: () => sessions.delete(token) };
    },
    close: () => server.close()
  };
}
