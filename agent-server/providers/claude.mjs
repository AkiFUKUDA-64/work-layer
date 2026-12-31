// Claude Code（公式 Claude Agent SDK）。CLIを子プロセスとして起動し、操作の許可は必ずこちらへ問い合わせさせる。
// プロセスは会話ごとに1つで、返答の後もしばらく残して次の発言に使う（ctx.held / ctx.hold）。
import { query } from '@anthropic-ai/claude-agent-sdk';
import { paidAccount } from '../billing.mjs';
import { limitText } from '../limits.mjs';

const EDIT = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit']);
const STOP_WAIT_MS = 3000;
const opOf = (tool, input) => {
  if (tool === 'Bash' || tool === 'PowerShell') return { kind: 'command', command: input.command, tool };
  if (EDIT.has(tool)) return { kind: 'edit', path: input.file_path || input.notebook_path || '', tool };
  if (tool === 'Read') return { kind: 'read', path: input.file_path || '', tool };
  if (tool === 'Glob' || tool === 'Grep') return { kind: 'search', path: input.path || '', tool };
  return { kind: 'other', tool, detail: tool + ' ' + JSON.stringify(input).slice(0, 1000) };
};

export async function run(ctx, conf) {
  const { session, system, prompt, full } = ctx.run;
  const ways = [];
  if (ctx.held && session && ctx.held.session === session && ctx.held.system === system && !ctx.held.dead) ways.push([ctx.held, prompt]);
  else if (ctx.held) ctx.held.close();
  if (session) ways.push([session, prompt]);
  ways.push(['', full]); // 前の続きが見つからない場合は、会話の全文を渡して新しく始める
  for (const [i, [from, text]] of ways.entries()) {
    const live = typeof from === 'string' ? open(ctx, conf, from) : from;
    try {
      await turn(ctx, live, text);
      return live.dead ? undefined : ctx.hold(live);
    } catch (e) {
      live.close();
      if (e.paid || i === ways.length - 1 || ctx.produced() || ctx.signal.aborted) throw e;
    }
  }
}

const paidError = (why) => Object.assign(new Error(`追加の費用がかかるため止めました（${why}）。プランのアカウントで claude にログインし直すか、枠が戻るのを待ってください`), { paid: true });

function open(ctx, conf, resume) {
  const abort = new AbortController(), queue = [];
  let go, wake = () => {};
  // ログインの種類を確かめるまで、依頼の文面を渡さない。プランの枠でなければ何も送らずに終える
  const checked = new Promise((r) => { go = r; });
  const input = async function* () {
    if (!await checked) return;
    while (!live.dead) {
      while (queue.length) yield { type: 'user', message: { role: 'user', content: queue.shift() }, parent_tool_use_id: null };
      await new Promise((r) => { wake = r; });
    }
  };
  const live = {
    ctx, on: null, failed: null, session: '', system: ctx.run.system, dead: false, error: null,
    send(text) { queue.push(text); wake(); },
    interrupt: () => q.interrupt(),
    usage: () => q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
    end(e) { live.dead = true; live.error ||= e; go(false); wake(); if (live.failed) live.failed(live.error); },
    close(e) { if (!live.dead) { live.end(e || new Error('Claude Codeを終了しました')); abort.abort(); } }
  };
  const q = query({
    prompt: input(),
    options: {
      cwd: ctx.cwd, env: { ...ctx.env, CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' }, abortController: abort, ...(resume ? { resume } : {}), ...(conf.model ? { model: conf.model } : {}),
      ...(conf.command ? { pathToClaudeCodeExecutable: ctx.which(conf.command) } : {}),
      systemPrompt: { type: 'preset', preset: 'claude_code', append: ctx.run.system },
      permissionMode: 'default', settingSources: [], strictMcpConfig: true, includePartialMessages: true, // PCの設定にある自動許可を持ち込まない
      // 予約・見張りの道具も外す。残したプロセスが、頼まれていないのに動き出して枠を使わないように
      disallowedTools: ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup', 'Monitor', 'RemoteTrigger'],
      mcpServers: { work: { type: 'http', url: ctx.mcp.url, headers: { Authorization: ctx.mcp.authorization } } },
      // CLIは読み取り系を自分の判断で通すことがある。全操作を必ず canUseTool へ回す
      hooks: { PreToolUse: [{ hooks: [async () => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } })] }] },
      canUseTool: async (tool, input) => {
        if (!live.on) return { behavior: 'deny', message: 'この実行は終わっています' };
        if (tool.startsWith('mcp__work__')) return { behavior: 'allow', updatedInput: input };
        const r = await live.ctx.permit(opOf(tool, input));
        return r.allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: r.message };
      }
    }
  });
  q.accountInfo().then((a) => paidAccount(a || {}), () => 'ログインの種類を確かめられません').then((why) => { if (why) live.close(paidError(why)); else go(true); });
  live.closed = (async () => {
    try {
      for await (const m of q) {
        if (m.type === 'system' && m.subtype === 'init') {
          live.session = m.session_id;
          const why = paidAccount({ apiKeySource: m.apiKeySource }); // 残している間にログインが変わった場合も止める
          if (why) { live.close(paidError(why)); break; }
        }
        if (m.type === 'rate_limit_event') {
          const l = m.rate_limit_info;
          if (l.isUsingOverage || l.overageInUse) { live.close(paidError('プランの枠を超えた追加使用')); break; }
          live.ctx.limits(limitText([{ name: l.rateLimitType, used: l.utilization, reset: l.resetsAt && l.resetsAt * 1000 }]));
        }
        if (live.on) live.on(m);
        else if (m.type === 'assistant' || m.type === 'stream_event') { live.close(); break; } // 頼んでいないのに動き出した
      }
      live.end(new Error('Claude Codeが途中で終了しました'));
    } catch (e) { live.end(e); }
  })();
  return live;
}

async function turn(ctx, live, prompt) {
  const steps = new Map();
  let started = 0, finished = 0, buf = '', timer = null;
  live.ctx = ctx;
  const over = new Promise((resolve, reject) => {
    live.failed = reject;
    if (live.dead) reject(live.error);
    live.on = (m) => {
      if (m.type === 'result') return resolve(m);
      if (m.type === 'system' && m.subtype === 'init') ctx.session(m.session_id);
      if (m.parent_tool_use_id) return undefined;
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
      }
      return undefined;
    };
  });
  // 停止は、まず割り込みで止める（会話は続けられる）。応じなければプロセスごと止める
  const stop = () => { timer = setTimeout(() => live.close(), STOP_WAIT_MS); live.interrupt().catch(() => live.close()); };
  if (ctx.signal.aborted) live.close(); else { ctx.signal.addEventListener('abort', stop, { once: true }); live.send(prompt); }
  let r;
  try { r = await over; } finally { clearTimeout(timer); live.on = live.failed = null; ctx.signal.removeEventListener('abort', stop); }
  if (!ctx.signal.aborted && (r.is_error || r.subtype !== 'success')) throw new Error((r.errors && r.errors[0]) || r.result || 'Claude Code: ' + r.subtype);
  // 残量の取得は試験段階のAPI。使えなくても返答には影響しない
  live.usage().then((u) => {
    const l = u && u.rate_limits;
    if (l) ctx.limits(limitText(['five_hour', 'seven_day'].filter((k) => l[k]).map((k) => ({ name: k, used: l[k].utilization, reset: Date.parse(l[k].resets_at || '') }))));
  }).catch(() => {});
}
