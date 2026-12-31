#!/usr/bin/env node
// 作業層の常駐サーバー。このPCのAIを直接起動・管理し、作業層の画面とつなぐ。
//   node server.mjs           起動（Ctrl+C で終了。動いているAIも止める）
//   node server.mjs --check   設定と、起動できるAIだけを確かめる（接続しない）
// 構成は T3 Code（MIT, https://github.com/pingdotgg/t3code）にならう非公式の実装。同製品とは無関係。
// ・AIへ台帳の鍵を渡さない。環境変数も必要なものだけに絞る
// ・APIキーなど、使った分だけ請求される動かし方はしない（billing.mjs）
// ・操作の許可は必ず作業層へ問い合わせる。通信が切れている間は何も許可しない
// ・返答を終えたClaude Code・Antigravityなどのプロセスは、会話ごとにしばらく残して次の発言に使う
// ・通信が60秒切れたら、停止の指示が届かないため、動いているAIを自分で止める
import { readFileSync, existsSync, mkdirSync, statSync, realpathSync } from 'node:fs';
import { dirname, basename, join, resolve, isAbsolute, delimiter, relative } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { classify, signature, gateLabel } from './gate.mjs';
import { startMcp } from './mcp.mjs';
import { paidRoute } from './billing.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const OFFLINE_STOP_MS = Number(process.env.WORK_LAYER_OFFLINE_STOP_MS || 60000);
const KILL_AFTER_MS = 5000;
const HOLD_MAX = 4; // 残しておくプロセスの上限
const ENV_KEEP = /^(?:PATH|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|LC_\w+|TERM|TMPDIR|TEMP|TMP|TZ|XDG_\w+|SystemRoot|ComSpec|PATHEXT|APPDATA|LOCALAPPDATA|USERPROFILE|(?:HTTPS?|NO|ALL)_PROXY|(?:https?|no|all)_proxy|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE)$/;

const home = (p) => resolve(here, String(p).replace(/^~(?=$|\/)/, homedir()));
const opt = (name, def) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : def; };
const log = (...a) => console.log(new Date().toISOString().slice(0, 19), ...a);

const confFile = home(opt('--config', join(here, 'agents.local.json')));
const conf = JSON.parse(readFileSync(confFile, 'utf8'));
const keyFile = home(opt('--key', join(here, 'host_key.local.txt')));

function which(cmd) {
  if (/[\\/]/.test(cmd) || cmd.startsWith('~')) { const p = home(cmd); return existsSync(p) ? p : ''; }
  for (const d of (process.env.PATH || '').split(delimiter)) if (d && isAbsolute(d) && existsSync(join(d, cmd)) && statSync(join(d, cmd)).isFile()) return join(d, cmd);
  return '';
}
const DEFAULT_COMMAND = { muse: 'muse' };
const real = (cmd) => { const p = cmd && which(cmd); return p ? realpathSync(p) : ''; };
const exe = (c) => basename(c.command || DEFAULT_COMMAND[c.type] || c.type || '').replace(/\.(?:exe|cmd)$/i, '');
/** 頼んだ席の使用量だけが減るよう、起動先の取り違えを止める。使えない席を別のAIで代用しない */
function mixed(ai, c) {
  if (ai === 'Claude' || ai === 'Gemini') return `本人の${ai}アプリが答える席です。type を app にしてください`;
  if (ai === 'ムニン' && c.type !== 'muse_gadget') return '別アカウントのMuseのため、type は muse_gadget か board にしてください';
  if (c.type === 'muse_gadget') {
    if (!['フギン', 'ムニン'].includes(ai)) return 'muse_gadget はフギンとムニンだけに使えます';
    if (!c.socket) return 'socket の指定が必要です';
    if (Object.entries(conf.agents).some(([k, o]) => k !== ai && o.socket && (home(o.socket) === home(c.socket) || real(o.socket) === (real(c.socket) || '-')))) return '別の担当と同じガジェットです';
  }
  if (/^gemini/i.test(exe(c)) || /^gemini/i.test(basename(real(c.command)))) return 'Gemini CLIは、Google AI Pro／Ultraの枠では使えません';
  return '';
}
const envOf = (c) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => ENV_KEEP.test(k) || (c.pass_env || []).includes(k))), ...c.env });
const PROVIDERS = ['claude', 'muse', 'muse_gadget', 'acp'];
// このPCで起動しない席。設定に書いておくと --check で呼び方が分かる
const ELSEWHERE = { 'ムニン': ['board', '掲示板で呼びます'], Claude: ['app', 'Claudeアプリが答えます'], Gemini: ['app', 'Geminiアプリが答えます'] };
const agents = await Promise.all(Object.entries(conf.agents || {}).map(async ([ai, c]) => {
  if (ELSEWHERE[ai] && ELSEWHERE[ai][0] === c.type) return { ai, ready: false, elsewhere: true, note: ELSEWHERE[ai][1], launch: '' };
  const cmd = c.command || DEFAULT_COMMAND[c.type] || '';
  let note = paidRoute(c) || (!PROVIDERS.includes(c.type) ? '種類の指定が不正です' : c.type === 'acp' && !cmd ? 'command の指定が必要です' : cmd && !which(cmd) ? `${cmd} が見つかりません` : mixed(ai, c));
  if (!note && c.type === 'acp') { const p = await import('./providers/acp.mjs'); note = p.risky(c, envOf(c).HOME || homedir()); }
  if (!note && c.type === 'muse_gadget') { c.socket = home(c.socket); note = await (await import('./providers/muse_gadget.mjs')).check(c, c.socket); }
  return { ai, ready: !note, note, launch: c.type === 'muse_gadget' ? 'Museガジェット' : exe(c) };
}));

if (process.argv.includes('--check')) {
  for (const a of agents) console.log(a.elsewhere ? `このPCでは起動しません  ${a.ai}（${a.note}）` : `${a.ready ? '起動できます' : '起動できません'}  ${a.ai} → ${a.launch}${a.note ? '（' + a.note + '）' : ''}`);
  const k = existsSync(keyFile) ? readFileSync(keyFile, 'utf8').trim() : '';
  console.log(k.length >= 32 ? '鍵ファイル: あり' : '鍵ファイル: ありません（host_key.local.txt）');
  process.exit(agents.some((a) => a.ready) && k.length >= 32 ? 0 : 1);
}
const key = readFileSync(keyFile, 'utf8').trim();

// ---------- 作業層との通信 ----------
const instance = randomUUID();
const runs = new Map();      // run_id → 実行
const calls = new Map();     // 返事待ちの問い合わせ
let ws = null, online = false, tries = 0, seq = 0, offlineTimer = null, quitting = false;

const send = (m) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };
const wentOffline = () => {
  online = false;
  for (const f of calls.values()) f({ ok: false, code: 'OFFLINE', error: '作業層との通信が切れました' });
  calls.clear();
  offlineTimer ||= setTimeout(() => {
    for (const r of runs.values()) if (!r.ended) { log('通信断のため停止', r.run.ai); r.stop('作業層との通信が切れたため止めました'); }
  }, OFFLINE_STOP_MS);
};

function connect() {
  const sock = ws = new WebSocket(conf.api.replace(/^http/, 'ws').replace(/\/+$/, '') + '/ws');
  let heard = Date.now();
  const ping = setInterval(() => { if (Date.now() - heard > 45000) sock.close(); else if (sock.readyState === 1) sock.send('ping'); }, 15000);
  sock.onopen = () => sock.send(JSON.stringify({ type: 'auth', host: true, hkey: key, instance, agents, live: [...runs.keys()] }));
  sock.onmessage = (e) => {
    heard = Date.now();
    if (e.data === 'pong') return;
    const m = JSON.parse(e.data);
    if (m.type === 'hello') {
      online = true; tries = 0; clearTimeout(offlineTimer); offlineTimer = null;
      log('作業層に接続しました。起動できるAI:', agents.filter((a) => a.ready).map((a) => a.ai).join('、') || 'なし');
      for (const r of runs.values()) { r.unacked.forEach(send); r.resend(); }
    } else if (m.type === 'ack') { const r = runs.get(m.run_id); if (r) r.ack(m.n); }
    else if (m.type === 'result') { const f = calls.get(m.id); calls.delete(m.id); if (f) f(m.value); }
    else if (m.type === 'run') { if (!runs.has(m.run.id)) start(m.run); }
    else if (m.type === 'stop') { const r = runs.get(m.run_id); if (r) { if (r.ended) runs.delete(m.run_id); else r.stop(''); } }
    else if (m.type === 'answer') { const r = runs.get(m.run_id); if (r) r.answer(m.ask_id, m.allow === true); }
  };
  sock.onclose = (e) => {
    clearInterval(ping);
    if (ws !== sock) return;
    wentOffline();
    if (e.code === 4401) { log('鍵が正しくありません。host_key.local.txt と WORK_KEY_HOST を確かめてください'); return quit(2); }
    if (e.code === 4409) { log('別の常駐サーバーがつながったため終了します'); return quit(3); }
    if (!quitting) setTimeout(connect, [300, 1000, 2000, 5000, 10000][Math.min(tries++, 4)]);
  };
  sock.onerror = () => {};
}

const call = (runId, tool, params) => new Promise((done) => {
  if (!online) return done({ ok: false, code: 'OFFLINE', error: '作業層との通信が切れています' });
  const id = ++seq;
  calls.set(id, done);
  send({ type: 'call', id, run_id: runId, tool, params });
});

// ---------- AIの実行 ----------
const mcp = await startMcp(async (runId, tool, params) => {
  const r = runs.get(runId);
  return r && !r.abort.signal.aborted ? call(runId, tool, params) : { ok: false, error: 'この実行は終わっています' };
});

function killTree(child) {
  const kill = (sig) => { try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* 終了済み */ } } };
  if (!child.pid || child.exitCode !== null) return;
  kill('SIGTERM');
  const t = setTimeout(() => kill('SIGKILL'), 2000);
  child.once('exit', () => clearTimeout(t));
}

// ---------- 残しておくプロセス ----------
const holds = new Map(); // 担当|依頼 → { live, mcp, timer }
const HOLD_MS = Number(conf.keep_minutes ?? 15) * 60000;
const holdKey = (run) => (run.request_id && run.purpose === 'work' ? run.ai + '|' + run.request_id : '');
function take(k) {
  const h = holds.get(k);
  if (h) { holds.delete(k); clearTimeout(h.timer); }
  return h || null;
}
function drop(k) { const h = take(k); if (h) { h.mcp.close(); h.live.close(); } return h && h.live.closed; }
function keep(k, live, box) {
  if (!k || !(HOLD_MS > 0) || quitting || live.dead) { box.close(); live.close(); return; }
  drop(k);
  box.attach('');
  const timer = setTimeout(() => drop(k), HOLD_MS);
  timer.unref();
  holds.set(k, { live, mcp: box, timer });
  while (holds.size > HOLD_MAX) drop(holds.keys().next().value);
}

/** 枠の残りを画面へ。変わったときだけ送る */
function setLimits(ai, text) {
  const a = agents.find((x) => x.ai === ai);
  if (!a || !text || a.limits === text) return;
  a.limits = text;
  if (online) send({ type: 'limits', ai, text });
}
async function firstLimits() {
  const { limits } = await import('./providers/acp.mjs');
  for (const a of agents) if (a.ready && conf.agents[a.ai].type === 'acp') limits(conf.agents[a.ai], { env: envOf(conf.agents[a.ai]), cwd: homedir(), which: (x) => which(x) || x }).then((t) => setLimits(a.ai, t));
}

function start(run) {
  const c = conf.agents[run.ai];
  const abort = new AbortController();
  const env = envOf(c || {});
  const cwd = home((conf.folders || {})[run.unit_id] || join(conf.folder || '~/work-layer', run.unit_id));
  const asks = new Map(), partials = new Map();
  let n = 0, produced = false, partialTimer = null, child = null, gateUsed = false, stopNote = '', askSeq = 0, settle;
  const stopped = new Promise((r) => { settle = r; });

  const self = {
    run, abort, unacked: [], ended: false,
    event(ev) { const m = { type: 'event', run_id: run.id, n: ++n, ev }; self.unacked.push(m); if (online) send(m); },
    ack(k) { self.unacked = self.unacked.filter((m) => m.n > k); if (self.ended && !self.unacked.length) runs.delete(run.id); },
    resend() { for (const [item, text] of partials) send({ type: 'partial', run_id: run.id, item, text }); },
    answer(id, allow) { const f = asks.get(id.slice(run.id.length + 1)); if (f) f(allow); },
    stop(note) {
      if (abort.signal.aborted) return;
      stopNote = note;
      abort.abort();
      for (const f of asks.values()) f(false);
      setTimeout(() => { if (child) killTree(child); settle(); }, KILL_AFTER_MS).unref();
    }
  };
  runs.set(run.id, self);

  const flushPartial = () => {
    partialTimer = null;
    if (online) self.resend();
  };
  const describe = (op) => (op.kind === 'command' ? op.command : op.detail || [op.kind === 'edit' ? '編集' : op.kind === 'delete' ? '削除' : '読み取り', op.path && (relative(cwd, op.path) || op.path)].filter(Boolean).join(' '));

  const slot = holdKey(run), held = take(slot);
  const box = held ? held.mcp : mcp.open(run.id, run.purpose);
  box.attach(run.id);
  let kept = null;
  const ctx = {
    run, cwd, env, mcp: box, held: held && held.live, hold: (live) => { kept = live; }, limits: (text) => setLimits(run.ai, text), signal: abort.signal, killTree, which: (x) => which(x) || x,
    child: (p) => { child = p; },
    produced: () => produced,
    session: (id) => self.event({ kind: 'session', id }),
    partial(item, text) {
      produced = true;
      partials.set(item, text);
      partialTimer ||= setTimeout(flushPartial, Math.max(120, text.length / 40));
    },
    text(item, text) { produced = true; partials.delete(item); self.event({ kind: 'text', item, text }); },
    step(item, op, status) { produced = true; self.event({ kind: 'step', item: 's' + item, title: describe(op), type: op.kind, status }); },
    /** 操作の可否。承認ゲートの対象は承認カードへ、読み取り以外は本人への確認へ回す */
    async permit(op) {
      if (abort.signal.aborted) return { allow: false, message: '停止しました' };
      op.outside = !!op.path && relative(cwd, resolve(cwd, op.path)).startsWith('..');
      const c = classify(op);
      if (c.need === 'none' && !op.outside) return { allow: true };
      if (run.gate && !gateUsed && op.kind === 'command' && op.command.trim() === run.gate.content.trim()) {
        const r = await call(run.id, 'work_claim', { approval_id: run.gate.approval_id, content: run.gate.content });
        if (r.ok) { gateUsed = true; return { allow: true }; }
        return { allow: false, message: '承認を使えませんでした: ' + (r.error || r.code) };
      }
      if (c.need === 'gate') {
        const what = describe(op);
        const r = await call(run.id, 'work_gate', {
          kind: c.gate, target: what.slice(0, 120), what_changes: `${run.ai}が次の操作をしようとしました: ${what.slice(0, 1500)}`,
          audit_result: '常駐サーバーが実行前に止めました（内容の監査はまだです）', rollback: 'まだ実行していないため、戻す操作はありません。却下すれば何も起きません', content: op.command || what
        });
        return { allow: false, message: r.ok ? `${gateLabel(c.gate)}には本人の承認が必要です。承認カードを出したので、ここで返答を終えてください。` : `${gateLabel(c.gate)}は承認なしに実行できません（${r.error || r.code}）` };
      }
      const id = 'ask' + (++askSeq);
      const title = op.kind === 'command' ? 'コマンドの実行' : op.kind === 'edit' ? 'ファイルの編集' : op.kind === 'read' || op.kind === 'search' ? 'ファイルの読み取り' : (op.tool || '操作') + ' の使用';
      const allow = await new Promise((done) => {
        asks.set(id, done);
        self.event({ kind: 'ask', item: id, title, detail: describe(op) + (op.outside ? '\n（作業フォルダの外）' : ''), signature: signature(op) });
      });
      asks.delete(id);
      return allow ? { allow } : { allow, message: '本人が断りました' };
    }
  };

  log('起動', run.ai, run.id);
  (async () => {
    let state = 'done', error = '';
    try {
      if (!c) throw new Error(run.ai + ' の起動設定がありません');
      mkdirSync(cwd, { recursive: true });
      const provider = await import(`./providers/${c.type}.mjs`);
      const work = provider.run(ctx, c);
      work.catch(() => {});
      await Promise.race([work, stopped]);
    } catch (e) { state = 'error'; error = String((e && e.message) || e).replaceAll(key, '***'); }
    if (abort.signal.aborted) { state = 'stopped'; error = stopNote; }
    clearTimeout(partialTimer);
    if (kept) keep(slot, kept, box); else box.close();
    self.ended = true;
    self.event({ kind: 'ended', state, error });
    log('終了', run.ai, run.id, state);
  })();
}

async function quit(code) {
  if (quitting) return;
  quitting = true;
  const idle = Promise.all([...holds.keys()].map(drop));
  for (const r of runs.values()) if (!r.ended) r.stop('常駐サーバーを終了したため止めました');
  const end = Date.now() + KILL_AFTER_MS + 1500;
  while ([...runs.values()].some((r) => !r.ended || (online && r.unacked.length)) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  await Promise.race([idle, new Promise((r) => setTimeout(r, 3000))]);
  process.exit(code);
}
firstLimits();
process.on('SIGINT', () => quit(0));
process.on('SIGTERM', () => quit(0));
connect();
