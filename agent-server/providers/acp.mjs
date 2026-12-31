// Agent Client Protocol（ACP v1）で話すCLI。Antigravity CLI・Grok Build など。標準入出力で1行1メッセージのJSON-RPC。
// 注意: 許可を求めるかどうかは相手のCLI次第。求められた操作だけをここで止められる。
// プロセスは会話ごとに1つで、返答の後もしばらく残して次の発言に使う（ctx.held / ctx.hold）。
import { spawn, execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { agyLimit, limitText } from '../limits.mjs';

const STOP_WAIT_MS = 3000;
const KIND = { execute: 'command', edit: 'edit', move: 'edit', delete: 'delete', read: 'read', search: 'search' };
const OURS = /\bwork_(?:gate|report|verify|route|recall|remember|memory)\b/;
const opOf = (t) => {
  const raw = t.rawInput && typeof t.rawInput === 'object' ? t.rawInput : {};
  const path = (t.locations && t.locations[0] && t.locations[0].path) || raw.path || raw.file_path;
  const cmd = Array.isArray(raw.command) ? raw.command.join(' ') : raw.command;
  // コマンドの中身が示されないときは題名を使う（分類できなければ本人への確認になる）
  return { kind: KIND[t.kind] || (cmd ? 'command' : 'other'), command: cmd || t.title || '', path, tool: t.kind || 'tool', detail: t.title || t.kind || '操作' };
};

// ---------- 料金がかからないことの確認と、枠の残り ----------
const named = (re) => (conf) => re.test(basename(conf.command || ''));
const isAgy = named(/^agy(?:\.exe|\.cmd)?$/i), isGrok = named(/^grok(?:\.exe|\.cmd)?$/i);
const MISSING = Symbol('missing');
const readConf = (file) => { try { return readFileSync(file, 'utf8'); } catch (e) { return e.code === 'ENOENT' ? MISSING : ''; } };
const ask = (file, args, env, cwd) => new Promise((done) => { execFile(file, args, { env, cwd, timeout: 15000 }, (e, out) => done({ ok: !e, out: String(out || '') })).stdin.end(); });

/** CLI側の設定が、料金のかかりうる状態や、許可を尋ねない状態なら理由 */
export function risky(conf, home) {
  if (isGrok(conf)) {
    if ((conf.args || []).some((a) => /^--(?:always-approve|yolo)$/.test(a))) return '許可を尋ねない引数があるため止めました';
    const t = readConf(join(home, '.grok/config.toml'));
    if (t === MISSING) return '';
    const mode = (t.match(/^\s*permission_mode\s*=\s*["']([^"']*)/m) || [])[1];
    if (mode && !['default', 'ask'].includes(mode)) return `Grok Buildが許可を尋ねない設定（${mode.slice(0, 20)}）のため止めました。~/.grok/config.toml の permission_mode を "ask" にしてください`;
    return /^\s*(?:api_key|env_key)\s*=/m.test(t) ? 'Grok BuildにAPIキーが設定されているため止めました（料金がかかりえます）' : '';
  }
  if (!isAgy(conf)) return '';
  const t = readConf(join(home, '.gemini/antigravity-cli/settings.json'));
  if (t === MISSING) return '';
  let s;
  try { s = JSON.parse(t); } catch { return 'Antigravityの設定を読めないため、料金がかからないか確かめられません'; }
  if (Object.entries(s).some(([k, v]) => /^useG1Credits$/i.test(k) && v !== false)) return 'AntigravityでAIクレジットの使用がオンのため止めました。agy の /config で「Use AI Credits」をオフにしてください';
  if (s.modelProvider) return 'Antigravityの設定にAPIの呼び出し先（modelProvider）があるため止めました';
  return '';
}
const usage = async (conf, { env, cwd, which }) => { try { return JSON.parse((await ask(which(conf.command), ['usage', '--json'], env, cwd)).out); } catch { return null; } };
export async function limits(conf, at) {
  const u = isAgy(conf) || isGrok(conf) ? await usage(conf, at) : null;
  if (!u) return '';
  return isAgy(conf) ? agyLimit(u) : limitText([{ name: u.period === 'monthly' ? '月の枠' : '週の枠', used: u.usedPercent, reset: Date.parse(u.resetsAt || '') }]);
}

// ---------- 会話 ----------
export async function run(ctx, conf) {
  const why = risky(conf, ctx.env.HOME || ctx.env.USERPROFILE || '');
  if (why) { if (ctx.held) ctx.held.close(); throw new Error(why); }
  let live = ctx.held;
  if (live && (live.dead || !ctx.run.session || live.session !== ctx.run.session)) { live.close(); live = null; }
  const reused = !!live;
  // 残したプロセスでも、従量課金が後から有効になっていないかを発言のたびに確かめる
  if (live && isGrok(conf)) try { await noPayg(live.request, () => usage(conf, ctx)); } catch (e) { live.close(); throw e; }
  try {
    live ||= await connect(ctx, conf);
    await turn(ctx, live, reused ? ctx.run.prompt : live.resumed ? ctx.run.prompt : ctx.run.full);
  } catch (e) {
    if (live) live.close();
    if (!reused || ctx.produced() || ctx.signal.aborted) throw e;
    live = await connect(ctx, conf); // 残していたプロセスが落ちていた
    try { await turn(ctx, live, live.resumed ? ctx.run.prompt : ctx.run.full); } catch (e2) { live.close(); throw e2; }
  }
  if (!live.dead) ctx.hold(live);
  limits(conf, ctx).then((t) => { if (t) ctx.limits(t); });
}

async function connect(ctx, conf) {
  if (isAgy(conf) && !(await ask(ctx.which(conf.command), ['login', '--status'], ctx.env, ctx.cwd)).ok) throw new Error('Antigravityにサインインしていません。PCで agy login を実行してください');
  const child = spawn(ctx.which(conf.command), conf.args || [], { cwd: ctx.cwd, env: ctx.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  const wait = new Map(), calls = new Map();
  let id = 0, tail = '', sink = null;
  const fail = (e) => { live.dead = true; for (const w of wait.values()) w[1](e); wait.clear(); };
  const write = (m) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  const request = (method, params) => new Promise((res, rej) => {
    if (live.dead) return rej(new Error(`${conf.command} が終了しました`));
    wait.set(++id, [res, rej]); return write({ id, method, params });
  });
  const live = {
    child, request, write, calls, session: '', system: '', resumed: false, dead: false,
    /** 会話の受け手。null の間に動き出したら、頼んでいない動きなので止める */
    listen(f) { sink = f; },
    close() { if (!live.dead) fail(new Error('停止しました')); ctx.killTree(child); }
  };
  live.closed = new Promise((r) => { child.on('exit', r); child.on('error', r); });
  ctx.child(child);
  child.on('error', fail);
  child.stdin.on('error', () => {});
  child.on('exit', (code) => fail(new Error(`${conf.command} が終了しました（${code}）` + (tail ? ': ' + tail.trim().split('\n').at(-1).slice(0, 200) : ''))));
  child.stderr.on('data', (d) => { tail = (tail + d).slice(-2000); });
  createInterface({ input: child.stdout }).on('line', async (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.method === undefined) {
      const w = wait.get(m.id);
      wait.delete(m.id);
      if (w) { if (m.error) w[1](Object.assign(new Error(m.error.message || 'ACPエラー'), { code: m.error.code })); else w[0](m.result || {}); }
    } else if (m.method === 'session/update') {
      if (sink) sink.update(m.params.update);
      else if (live.session && /^(?:tool_call|agent_message_chunk)$/.test(m.params.update.sessionUpdate)) live.close();
    } else if (m.method === 'session/request_permission') {
      const t = { ...calls.get(m.params.toolCall.toolCallId), ...m.params.toolCall }, to = sink;
      const r = !to ? null : OURS.test(t.title || '') ? { allow: true } : await to.permit(opOf(t));
      const o = r && m.params.options.find((x) => x.kind === (r.allow ? 'allow_once' : 'reject_once'));
      write({ id: m.id, result: { outcome: !o || to.stopped() ? { outcome: 'cancelled' } : { outcome: 'selected', optionId: o.optionId } } });
    } else if (m.id !== undefined) write({ id: m.id, error: { code: -32601, message: 'unsupported' } });
  });

  const quiet = { update() {}, permit: async () => ({ allow: false }), stopped: () => true }; // 過去の会話の読み直しは表示しない
  try {
    live.listen(quiet);
    const init = await request('initialize', { protocolVersion: 1, clientInfo: { name: 'work-layer', version: '1' }, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    // 名乗りで相手を確かめてから使う。Gemini CLIは個人プランの枠では動かないため、何も送らずに止める
    const who = String((init.agentInfo && init.agentInfo.name) || '');
    if (who === 'gemini-cli') throw new Error(`${ctx.run.ai} の起動先がGemini CLIだったため止めました。別の担当では代用していません`);
    if (init._meta && init._meta.grokShell) await grokLogin(init, request, () => usage(conf, ctx));
    const cap = init.agentCapabilities || {};
    const mcpServers = cap.mcpCapabilities && cap.mcpCapabilities.http ? [{ type: 'http', name: 'work', url: ctx.mcp.url, headers: [{ name: 'Authorization', value: ctx.mcp.authorization }] }] : [];
    let opened = null;
    if (ctx.run.session && cap.loadSession) {
      try { opened = await request('session/load', { sessionId: ctx.run.session, cwd: ctx.cwd, mcpServers }); live.session = ctx.run.session; live.resumed = true; } catch { /* 新しく始める */ }
    }
    if (!live.session) { opened = await request('session/new', { cwd: ctx.cwd, mcpServers }); live.session = opened.sessionId; }
    // CLI側で自動承認の状態が選ばれていても、許可を尋ねる状態へ戻してから始める
    const modes = opened && opened.modes;
    if (modes && modes.currentModeId !== 'default' && (modes.availableModes || []).some((m) => m.id === 'default')) await request('session/set_mode', { sessionId: live.session, modeId: 'default' });
    return live;
  } catch (e) { live.close(); throw e; } finally { live.listen(null); }
}

/** Grok Build: 保存済みのサインインだけを使う。APIキーが見えているときは、料金がかかりうるため使わない */
async function grokLogin(init, request, usageOf) {
  const ids = (init.authMethods || []).map((m) => String(m.id));
  if ([...ids, String(init._meta.defaultAuthMethodId || '')].some((x) => /api[._-]?key/i.test(x))) throw new Error('Grok BuildにAPIキーが設定されているため止めました（料金がかかりえます）。~/.grok の設定から外してください');
  if (!ids.includes('cached_token')) throw new Error('Grok Buildにサインインしていません。PCで grok を1度起動してサインインしてください');
  await request('authenticate', { methodId: 'cached_token' });
  await noPayg(request, usageOf);
}

/** 従量課金（pay as you go）が無効と確かめられたときだけ使う。確かめられなければ何も送らない */
async function noPayg(request, usageOf) {
  const u = await usageOf();
  if (u && u.payAsYouGo && u.payAsYouGo.mode === 'disabled') return;
  const flags = [], walk = (v) => { if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (/^on_?demand_?enabled$/i.test(k)) flags.push(x); walk(x); } };
  if (!u || !u.payAsYouGo || u.payAsYouGo.mode === 'unknown') walk(await request('_x.ai/billing', {}).catch(() => null));
  if (!flags.length || flags.some((x) => x !== false)) throw new Error('Grok Buildの従量課金（pay as you go）が無効だと確かめられないため、何も送らずに止めました。grok の /usage で確かめてください');
}

async function turn(ctx, live, prompt) {
  let text = '', n = 0, timer = null;
  const { calls, session: sessionId } = live;
  const flush = () => { if (text) { ctx.text('t' + n, text); text = ''; } };
  live.listen({
    permit: (op) => ctx.permit(op), stopped: () => ctx.signal.aborted,
    update(u) {
      if (u.sessionUpdate === 'agent_message_chunk' && u.content && u.content.type === 'text') {
        if (!text) n++;
        text += u.content.text;
        ctx.partial('t' + n, text);
      } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
        flush();
        const t = { ...calls.get(u.toolCallId), ...Object.fromEntries(Object.entries(u).filter(([, v]) => v != null)) };
        calls.set(u.toolCallId, t);
        if (!OURS.test(t.title || '')) ctx.step(u.toolCallId, opOf(t), t.status === 'completed' ? 'done' : t.status === 'failed' ? 'failed' : 'running');
      }
    }
  });
  // 停止は、まず取り消しを伝える。応じなければプロセスごと止める
  const stop = () => { timer = setTimeout(() => live.close(), STOP_WAIT_MS); live.write({ method: 'session/cancel', params: { sessionId } }); };
  try {
    if (ctx.signal.aborted) return;
    ctx.child(live.child);
    ctx.signal.addEventListener('abort', stop, { once: true });
    ctx.session(sessionId);
    // 同じプロセスへの続きでは、変わっていない前置きを送り直さない
    const body = live.system === ctx.run.system ? prompt : ctx.run.system + '\n\n' + prompt;
    const r = await live.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: body }] });
    live.system = ctx.run.system;
    flush();
    if (r.stopReason !== 'end_turn' && !ctx.signal.aborted) throw new Error('途中で終わりました（' + r.stopReason + '）');
  } finally { clearTimeout(timer); live.listen(null); calls.clear(); ctx.signal.removeEventListener('abort', stop); }
}
