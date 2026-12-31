// Agent Client Protocol（ACP v1）で話すCLI。Gemini CLI など。標準入出力で1行1メッセージのJSON-RPC。
// 注意: 許可を求めるかどうかは相手のCLI次第。求められた操作だけをここで止められる。
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const KIND = { execute: 'command', edit: 'edit', move: 'edit', delete: 'delete', read: 'read', search: 'search' };
const opOf = (t) => {
  const raw = t.rawInput && typeof t.rawInput === 'object' ? t.rawInput : {};
  const path = (t.locations && t.locations[0] && t.locations[0].path) || raw.path || raw.file_path;
  const cmd = Array.isArray(raw.command) ? raw.command.join(' ') : raw.command;
  // コマンドの中身が示されないときは題名を使う（分類できなければ本人への確認になる）
  return { kind: KIND[t.kind] || (cmd ? 'command' : 'other'), command: cmd || t.title || '', path, tool: t.kind || 'tool', detail: t.title || t.kind || '操作' };
};

export async function run(ctx, conf) {
  const child = spawn(ctx.which(conf.command), conf.args || [], { cwd: ctx.cwd, env: ctx.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  ctx.child(child);
  const wait = new Map();
  let id = 0, tail = '', sessionId = '', replaying = false;
  const fail = (e) => { for (const w of wait.values()) w[1](e); wait.clear(); };
  child.on('error', fail);
  child.stdin.on('error', () => {});
  child.on('exit', (code) => fail(new Error(`${conf.command} が終了しました（${code}）` + (tail ? ': ' + tail.trim().split('\n').at(-1).slice(0, 200) : ''))));
  child.stderr.on('data', (d) => { tail = (tail + d).slice(-2000); });
  const write = (m) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  const request = (method, params) => new Promise((res, rej) => { wait.set(++id, [res, rej]); write({ id, method, params }); });

  const calls = new Map();
  let text = '', n = 0;
  const flush = () => { if (text) { ctx.text('t' + n, text); text = ''; } };
  const update = (u) => {
    if (replaying) return;
    if (u.sessionUpdate === 'agent_message_chunk' && u.content && u.content.type === 'text') {
      if (!text) n++;
      text += u.content.text;
      ctx.partial('t' + n, text);
    } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
      flush();
      const t = { ...calls.get(u.toolCallId), ...Object.fromEntries(Object.entries(u).filter(([, v]) => v != null)) };
      calls.set(u.toolCallId, t);
      if (!/\bwork_(?:gate|report|verify|route|recall|remember|memory)\b/.test(t.title || '')) ctx.step(u.toolCallId, opOf(t), t.status === 'completed' ? 'done' : t.status === 'failed' ? 'failed' : 'running');
    }
  };
  createInterface({ input: child.stdout }).on('line', async (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.method === undefined) {
      const w = wait.get(m.id);
      wait.delete(m.id);
      if (w) { if (m.error) w[1](new Error(m.error.message || 'ACPエラー')); else w[0](m.result || {}); }
    } else if (m.method === 'session/update') update(m.params.update);
    else if (m.method === 'session/request_permission') {
      const t = { ...calls.get(m.params.toolCall.toolCallId), ...m.params.toolCall };
      const mine = /\bwork_(?:gate|report|verify|route|recall|remember|memory)\b/.test(t.title || '');
      const r = mine ? { allow: true } : await ctx.permit(opOf(t));
      const o = m.params.options.find((x) => x.kind === (r.allow ? 'allow_once' : 'reject_once'));
      write({ id: m.id, result: { outcome: ctx.signal.aborted || !o ? { outcome: 'cancelled' } : { outcome: 'selected', optionId: o.optionId } } });
    } else if (m.id !== undefined) write({ id: m.id, error: { code: -32601, message: 'unsupported' } });
  });

  const stop = () => { if (sessionId) write({ method: 'session/cancel', params: { sessionId } }); };
  ctx.signal.addEventListener('abort', stop, { once: true });
  try {
    const init = await request('initialize', { protocolVersion: 1, clientInfo: { name: 'work-layer', version: '1' }, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    // 名乗りで相手を確かめてから使う。Gemini席は、本物のGemini CLI（gemini-cli）と確かめられなければ何も送らない
    const who = String((init.agentInfo && init.agentInfo.name) || '');
    if (ctx.run.ai === 'Gemini' && who !== 'gemini-cli') throw new Error(`起動先がGemini CLIだと確かめられないため止めました（名乗り: ${who || 'なし'}）。別の担当では代用していません`);
    if (ctx.run.ai !== 'Gemini' && who === 'gemini-cli') throw new Error(`${ctx.run.ai} の起動先がGemini CLIだったため止めました。別の担当では代用していません`);
    const cap = init.agentCapabilities || {};
    const mcpServers = cap.mcpCapabilities && cap.mcpCapabilities.http ? [{ type: 'http', name: 'work', url: ctx.mcp.url, headers: [{ name: 'Authorization', value: ctx.mcp.authorization }] }] : [];
    let prompt = ctx.run.full, opened = null;
    if (ctx.run.session && cap.loadSession) {
      replaying = true;
      try { opened = await request('session/load', { sessionId: ctx.run.session, cwd: ctx.cwd, mcpServers }); sessionId = ctx.run.session; prompt = ctx.run.prompt; } catch { /* 新しく始める */ }
      replaying = false;
    }
    if (!sessionId) { opened = await request('session/new', { cwd: ctx.cwd, mcpServers }); sessionId = opened.sessionId; }
    // CLI側で自動承認の状態が選ばれていても、許可を尋ねる状態へ戻してから始める
    const modes = opened && opened.modes;
    if (modes && modes.currentModeId !== 'default' && (modes.availableModes || []).some((m) => m.id === 'default')) await request('session/set_mode', { sessionId, modeId: 'default' });
    ctx.session(sessionId);
    const r = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: ctx.run.system + '\n\n' + prompt }] });
    flush();
    if (r.stopReason !== 'end_turn' && !ctx.signal.aborted) throw new Error('途中で終わりました（' + r.stopReason + '）');
  } finally {
    ctx.signal.removeEventListener('abort', stop);
    ctx.killTree(child);
  }
}
