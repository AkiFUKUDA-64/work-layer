// 本人のアプリ（Claude・Gemini）から作業層を使うための入口（リモートMCP / Streamable HTTP、状態なし）。
// ここは形式の変換だけ。担当の確認・承認・個人情報検知・停止は、通常のAI向けAPIと同じ command() を通す。
// Authorization: Bearer に、席の作業鍵か、サインイン（oauth.js）で渡した札を載せる。URLには載せない。使えるのは常駐サーバーから起動しない席だけ。
// 通信の版は2通り。2026-07-28（毎回の _meta に版と能力が載る。待機＝MCP Tasks はこちらだけ）と、それ以前（initialize から始まる）。
import { WAIT_POLL_MS } from './wait.js';

const MODERN = '2026-07-28';
const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const TASKS = 'io.modelcontextprotocol/tasks';
const META = 'io.modelcontextprotocol/';
const str = (description) => ({ type: 'string', description });
const ID = str('work_inbox が返した request_id');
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
  work_inbox: {
    action: 'wk_inbox', title: '受け箱を見る',
    description: '作業層であなた宛てに届いている依頼を、会話の全文つきで受け取る。返答は work_reply で送る。',
    inputSchema: { type: 'object', properties: {} }
  },
  work_wait: {
    only: 'Claude', title: '次の依頼を待つ',
    description: '次の依頼が届くまで待つ。本人が「待って」「続けて」と頼んだときだけ使う。届いたら1件ずつ work_reply で返し、終わったらもう一度 work_wait を呼ぶ。',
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
    inputSchema: { type: 'object', required: ['request_id', 'summary'], properties: { request_id: ID, summary: str('1行の要約'), body: str('理由や条件などの詳細'), facts: FACTS } }
  },
  work_search: {
    action: 'wk_memory_search', title: '記憶を探す',
    description: '記憶を探す。言い回しが曖昧なときは query。誰が・何を・いつまで・全部・件数・〜以外・〜が無い・ある時点のことは subject・predicate・at・count・missing を使う（漏れなく返る）。何も付けなければ、いま有効な事実だけが返る。',
    inputSchema: { type: 'object', properties: SEARCH }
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
  '過去に決めたこと・期日・担当を前提にするときは、work_search で今も有効かを確かめる。【終了】と付いた事実は、いまのこととして書かない。',
  '削除・外部送信・購入は、ほかのコネクタが使えても自分で実行せず、work_gate で承認カードを出す。',
  '個人情報（氏名・住所・電話番号・メールアドレスなど）と鍵・パスワードを書かない。検知されると全体が停止する。'
].join('\n');

function show(name, d) {
  if (name === 'work_inbox' || name === 'work_wait') return d.items.length ? RULES + '\n\n' + JSON.stringify(d.items, null, 1) : '依頼はありません。';
  if (name === 'work_recall') return d.memories.map((x) => `[${x.id}] 更新 ${x.updated}\n${x.text}`).join('\n\n');
  if (name === 'work_search') return d.text;
  if (name === 'work_remember') return d.accepted ? '候補を出しました。' : '受け付けませんでした: ' + d.reason;
  return name === 'work_gate' ? '承認カードを出しました。この依頼はここで終えてください。' : '返答を届けました。';
}

const FINISH = {
  long: 'この会話は長くなったため、待機を終えてください。続きは、本人が作業層のボタンから新しい会話で始めます。',
  unsupported: '依頼はまだありません。この会話では待機できないため、ここで終えてください。',
  gone: '別の会話が待機を引き継ぎました。この会話の待機は終えてください。',
  signin: 'サインインし直してください。'
};
const waited = (items) => ({ content: [{ type: 'text', text: show('work_wait', { items }) + '\n\nすべてに返答したら、もう一度 work_wait を呼んで次を待ってください。' }], isError: false });
const told = (why) => ({ content: [{ type: 'text', text: FINISH[why] }], isError: false });
/** 台帳の待機を、MCP Tasks の形にする */
function taskView(t, first) {
  const base = { resultType: first ? 'task' : 'complete', taskId: t.taskId, status: t.status, createdAt: t.createdAt, lastUpdatedAt: t.lastUpdatedAt, ttlMs: null };
  if (t.status === 'completed') return { ...base, result: { resultType: 'complete', ...(t.gone ? told('gone') : waited(t.items)) } };
  return { ...base, pollIntervalMs: WAIT_POLL_MS, statusMessage: t.status === 'cancelled' ? '待機を終えました' : '作業層の依頼を待っています' };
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
  const p = m.params && typeof m.params === 'object' ? m.params : {};
  const meta = p._meta && typeof p._meta === 'object' ? p._meta : {}, version = meta[META + 'protocolVersion'], modern = version === MODERN;
  const bad = (code, message, status = 200, data) => out(status, { jsonrpc: '2.0', id: m.id, error: { code, message, ...(data ? { data } : {}) } });
  if (version !== undefined && !modern) return bad(-32022, 'Unsupported protocol version', 400, { supported: [MODERN, ...LEGACY], requested: String(version).slice(0, 40) });
  if (modern) {
    for (const [h, want] of [['MCP-Protocol-Version', MODERN], ['Mcp-Method', m.method], ['Mcp-Name', m.method === 'tools/call' ? p.name : null]]) {
      if (want !== null && req.headers.get(h) !== want) return bad(-32020, `Header mismatch: ${h}`, 400);
    }
  }
  const ok = (result) => out(200, { jsonrpc: '2.0', id: m.id, result: modern && !result.resultType ? { resultType: 'complete', ...result } : result });
  const about = { capabilities: { tools: {}, ...(ai === 'Claude' && modern ? { extensions: { [TASKS]: {} } } : {}) }, instructions: RULES };
  const info = { name: 'work-layer', title: '作業層', version: '2' };
  const cache = modern ? { ttlMs: 300000, cacheScope: 'private' } : {};
  if (modern && m.method === 'server/discover') return ok({ supportedVersions: [MODERN], ...about, _meta: { [META + 'serverInfo']: info }, ...cache });
  if (m.method === 'initialize') {
    return ok({ protocolVersion: LEGACY.includes(p.protocolVersion) ? p.protocolVersion : LEGACY[0], serverInfo: info, ...about });
  }
  if (m.method === 'ping') return ok({});
  if (m.method === 'tools/list') {
    return ok({ tools: Object.entries(TOOLS).filter(([, t]) => !t.only || t.only === ai).map(([name, { action: _a, only: _o, title, ...t }]) => ({ name, title, ...t, annotations: { title, readOnlyHint: false, destructiveHint: false, openWorldHint: false } })), ...cache });
  }
  if (modern && /^tasks\/(?:get|cancel)$/.test(m.method) && ai === 'Claude') {
    const id = String(p.taskId || '');
    if (m.method === 'tasks/cancel') { await ledger.appWait(key, 'cancel', id); return ok({}); }
    const r = await ledger.appWait(key, 'get', id);
    return r.task ? ok(taskView(r.task, false)) : bad(-32602, 'unknown task');
  }
  if (m.method === 'tools/call') {
    const t = Object.hasOwn(TOOLS, String(p.name)) && (!TOOLS[p.name].only || TOOLS[p.name].only === ai) ? TOOLS[p.name] : null;
    if (!t) return bad(-32602, 'unknown tool');
    if (p.name === 'work_wait') {
      const caps = meta[META + 'clientCapabilities'];
      const r = await ledger.appWait(key, 'start', !!(modern && caps && caps.extensions && caps.extensions[TASKS]));
      return ok(r.task ? taskView(r.task, true) : r.items ? waited(r.items) : told(r.finish));
    }
    const given = p.arguments && typeof p.arguments === 'object' ? p.arguments : {};
    const params = Object.fromEntries(Object.keys(t.inputSchema.properties).filter((k) => given[k] !== undefined).map((k) => [k, given[k]]));
    const r = t.action === 'wk_gate' && !['delete', 'send', 'purchase'].includes(params.kind) ? { ok: false, error: 'この席から出せるのは、削除・外部送信・購入の承認カードだけです' }
      : await ledger.appCommand(key, t.action, params);
    return ok({ content: [{ type: 'text', text: r && r.ok ? show(p.name, r.data) : '受け付けられませんでした: ' + ((r && (r.error || r.code)) || '不明') }], isError: !(r && r.ok) });
  }
  return bad(-32601, 'Method not found', modern ? 404 : 200);
}
