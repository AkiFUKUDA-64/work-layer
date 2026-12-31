// Claude席（公式 Anthropic SDK で Claude API を直接呼ぶ）。Claude Codeは起動しない。
// 認証はSDKに任せる（`ant auth login` のログイン、または環境変数）。鍵をここで読み書きしない。
// ファイルやコマンドの道具は渡さない。使えるのは作業層の道具と、Anthropic側で動くWeb検索・取得だけ。
import Anthropic from '@anthropic-ai/sdk';

const MODEL = 'claude-opus-5-6';
const MAX_TURNS = 20;
const WEB = [{ type: 'web_search_20260318', name: 'web_search', max_uses: 8 }, { type: 'web_fetch_20260318', name: 'web_fetch', max_uses: 8 }];
const LOGIN = 'Claude APIにログインしていません（ant auth login）';

/** 起動前の確認。料金のかからない問い合わせで、ログインとモデルだけを確かめる。使えるなら '' */
export async function check(conf) {
  try { await new Anthropic({ maxRetries: 1, timeout: 10000 }).models.retrieve(conf.model || MODEL); return ''; }
  catch (e) {
    if (e instanceof Anthropic.APIConnectionError) return ''; // 通信の不調は、実行時にもう一度確かめる
    if (e instanceof Anthropic.NotFoundError) return 'このモデルは使えません: ' + (conf.model || MODEL);
    if (e instanceof Anthropic.APIError && e.status !== 401 && e.status !== 403) return e.status === 429 || e.status >= 500 ? '' : reason(e);
    return LOGIN;
  }
}

function reason(e) {
  if (/credit balance is too low/i.test(e.message)) return 'Claude APIの残高がありません。Claude ConsoleのBillingで確かめてください';
  if (e instanceof Anthropic.AuthenticationError || /resolve authentication/i.test(e.message)) return LOGIN;
  if (e instanceof Anthropic.RateLimitError) return 'Claude APIの利用上限に達しました。少し待って送り直してください';
  return 'Claude API: ' + e.message;
}

export async function run(ctx, conf) {
  const client = new Anthropic();
  // 会話の全文を毎回渡し、この実行の中では後ろに足すだけにする（途中の履歴は書き換えない）
  const messages = [{ role: 'user', content: ctx.run.full }];
  const tools = [...ctx.mcp.tools, ...WEB].map((t) => (t.inputSchema ? { name: t.name, description: t.description, input_schema: t.inputSchema } : t));
  let container, n = 0;
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const first = n;
    const stream = client.beta.messages.stream({
      model: conf.model || MODEL, max_tokens: 32000, system: ctx.run.system, messages, tools,
      thinking: { type: 'adaptive' }, output_config: { effort: conf.effort || 'medium' }, cache_control: { type: 'ephemeral' },
      // 安全判定で断られたときだけ、Anthropic側が別のClaudeで答え直す
      betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
      ...(container ? { container } : {})
    }, { signal: ctx.signal });
    const items = new Map(); // ブロック番号 → 書きかけの本文
    stream.on('streamEvent', (e) => {
      if (e.type === 'content_block_start' && e.content_block.type === 'text') items.set(e.index, '');
      if (e.type === 'content_block_delta' && e.delta.type === 'text_delta') { items.set(e.index, items.get(e.index) + e.delta.text); ctx.partial('t' + (first + e.index), items.get(e.index)); }
      if (e.type === 'content_block_start' && e.content_block.type === 'server_tool_use') ctx.step(e.content_block.id, op(e.content_block), 'running');
    });
    let m;
    try { m = await stream.finalMessage(); } catch (e) { if (ctx.signal.aborted) return; throw new Error(reason(e)); }
    if (m.stop_reason === 'refusal') throw new Error('Claudeがこの依頼への回答を控えました。書き方を変えて送ってください');

    const failed = new Set(m.content.filter((b) => b.content && /_error$/.test(b.content.type || '')).map((b) => b.tool_use_id));
    m.content.forEach((b, i) => {
      if (b.type === 'text' && b.text.trim()) ctx.text('t' + (first + i), b.text + sources(b));
      if (b.type === 'server_tool_use') ctx.step(b.id, op(b), failed.has(b.id) ? 'failed' : 'done');
    });
    n += m.content.length;
    if (m.container) container = m.container.id;
    if (m.stop_reason === 'max_tokens') throw new Error('返答が長すぎて途中で切れました。範囲を絞って送ってください');
    if (m.stop_reason === 'pause_turn') { messages.push({ role: 'assistant', content: m.content }); continue; }
    if (m.stop_reason !== 'tool_use') { if (['end_turn', 'stop_sequence'].includes(m.stop_reason)) return; throw new Error('Claude APIが途中で止まりました（' + m.stop_reason + '）'); }

    const results = [];
    for (const b of m.content.filter((x) => x.type === 'tool_use')) {
      const r = await ctx.mcp.use(b.name, b.input);
      results.push({ type: 'tool_result', tool_use_id: b.id, content: r.text, is_error: r.isError });
      if (b.name === 'work_gate' && !r.isError) return; // 承認カードを出したら手番を終える
    }
    messages.push({ role: 'assistant', content: m.content }, { role: 'user', content: results });
  }
  throw new Error('やり取りが長くなったため止めました。続けるにはメッセージを送ってください');
}

const op = (b) => ({ kind: 'other', tool: b.name, detail: ({ web_search: 'Web検索: ', web_fetch: 'ページを開く: ' }[b.name] || 'データ整理 ') + String((b.input && (b.input.query || b.input.url)) || '') });
function sources(b) {
  const seen = new Map((b.citations || []).filter((c) => /^https?:/.test(c.url || '')).map((c) => [c.url, String(c.title || c.url).replace(/[[\]\n]/g, ' ')]));
  return seen.size ? '（出典: ' + [...seen].map(([u, t]) => `[${t}](${u})`).join('、') + '）' : '';
}
