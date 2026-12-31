// Claude（公式 Claude Agent SDK）。CLIを子プロセスとして起動し、操作の許可は必ずこちらへ問い合わせさせる。
import { query } from '@anthropic-ai/claude-agent-sdk';
import { paidAccount } from '../billing.mjs';

const EDIT = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit']);
const opOf = (tool, input) => {
  if (tool === 'Bash' || tool === 'PowerShell') return { kind: 'command', command: input.command, tool };
  if (EDIT.has(tool)) return { kind: 'edit', path: input.file_path || input.notebook_path || '', tool };
  if (tool === 'Read') return { kind: 'read', path: input.file_path || '', tool };
  if (tool === 'Glob' || tool === 'Grep') return { kind: 'search', path: input.path || '', tool };
  return { kind: 'other', tool, detail: tool + ' ' + JSON.stringify(input).slice(0, 1000) };
};

export async function run(ctx, conf) {
  try { await turn(ctx, conf, ctx.run.session, ctx.run.session ? ctx.run.prompt : ctx.run.full); }
  catch (e) {
    if (e.paid || !ctx.run.session || ctx.produced() || ctx.signal.aborted) throw e;
    await turn(ctx, conf, '', ctx.run.full); // 前の続きが見つからない場合は、会話の全文を渡して新しく始める
  }
}

async function turn(ctx, conf, resume, prompt) {
  const abort = new AbortController();
  const stop = () => abort.abort();
  ctx.signal.addEventListener('abort', stop, { once: true });
  // ログインの種類を確かめるまで、依頼の文面を渡さない。プランの枠でなければ何も送らずに終える
  let go, paid = '';
  const checked = new Promise((r) => { go = r; });
  const input = async function* () { if (await checked) yield { type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null }; };
  const q = query({
    prompt: input(),
    options: {
      cwd: ctx.cwd, env: ctx.env, abortController: abort, ...(resume ? { resume } : {}), ...(conf.model ? { model: conf.model } : {}),
      ...(conf.command ? { pathToClaudeCodeExecutable: ctx.which(conf.command) } : {}),
      systemPrompt: { type: 'preset', preset: 'claude_code', append: ctx.run.system },
      permissionMode: 'default', settingSources: [], strictMcpConfig: true, includePartialMessages: true, // PCの設定にある自動許可を持ち込まない
      disallowedTools: ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode'],
      mcpServers: { work: { type: 'http', url: ctx.mcp.url, headers: { Authorization: ctx.mcp.authorization } } },
      // CLIは読み取り系を自分の判断で通すことがある。全操作を必ず canUseTool へ回す
      hooks: { PreToolUse: [{ hooks: [async () => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } })] }] },
      canUseTool: async (tool, input) => {
        if (tool.startsWith('mcp__work__')) return { behavior: 'allow', updatedInput: input };
        const r = await ctx.permit(opOf(tool, input));
        return r.allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: r.message };
      }
    }
  });
  q.accountInfo().then((a) => { paid = paidAccount(a || {}); }, () => { paid = 'ログインの種類を確かめられません'; }).then(() => { go(!paid); if (paid) abort.abort(); });
  const steps = new Map();
  let started = 0, finished = 0, buf = '', result = null;
  try {
    for await (const m of q) {
      if (m.type === 'system' && m.subtype === 'init') ctx.session(m.session_id);
      if (m.type === 'rate_limit_event' && (m.rate_limit_info.isUsingOverage || m.rate_limit_info.overageInUse)) { paid = 'プランの枠を超えた追加使用'; abort.abort(); break; }
      if (m.parent_tool_use_id) continue;
      if (m.type === 'stream_event') {
        const e = m.event;
        if (e.type === 'content_block_start' && e.content_block.type === 'text') { started++; buf = ''; }
        if (e.type === 'content_block_delta' && e.delta.type === 'text_delta') { buf += e.delta.text; ctx.partial('t' + started, buf); }
      } else if (m.type === 'assistant') {
        for (const b of m.message.content) {
          if (b.type === 'text') ctx.text('t' + (++finished), b.text);
          if (b.type === 'tool_use' && !b.name.startsWith('mcp__work__')) { const op = opOf(b.name, b.input); steps.set(b.id, op); ctx.step(b.id, op, 'running'); }
        }
      } else if (m.type === 'user' && Array.isArray(m.message.content)) {
        for (const b of m.message.content) if (b.type === 'tool_result' && steps.has(b.tool_use_id)) ctx.step(b.tool_use_id, steps.get(b.tool_use_id), b.is_error ? 'failed' : 'done');
      } else if (m.type === 'result') { result = m; }
    }
  } catch (e) { if (!paid) throw e; } finally { go(false); ctx.signal.removeEventListener('abort', stop); }
  if (paid && !ctx.signal.aborted) throw Object.assign(new Error(`追加の費用がかかるため止めました（${paid}）。プランのアカウントで claude にログインし直すか、枠が戻るのを待ってください`), { paid: true });
  if (result && (result.is_error || result.subtype !== 'success')) throw new Error((result.errors && result.errors[0]) || result.result || 'Claude: ' + result.subtype);
  if (!result && !ctx.signal.aborted) throw new Error('Claudeが途中で終了しました');
}
