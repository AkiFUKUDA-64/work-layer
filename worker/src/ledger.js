// 台帳本体（Durable Object）。保存・配信・通知送信・予約起動の配線だけを持ち、業務ルールは engine.js / gas/ にある。
import { DurableObject } from 'cloudflare:workers';
import { Engine } from './engine.js';
import { Grants } from './oauth.js';
import { Waits } from './wait.js';

const AUTH_WAIT_MS = 10000;
const MAX_WS_MESSAGE = 4096;
const MAX_HOST_MESSAGE = 512 * 1024;

/**
 * Gemini／Claudeとして頼んだ仕事が、Antigravity／Claude Codeの使用量や、使った分だけ請求されるAPIで動かないようにする最後の関門。
 * この2席は本人のアプリだけが答える。常駐サーバー側の確認が古い・緩い場合でも、ここで使えない扱いにする。
 */
function seatGuard(a) {
  if (a.ai === 'ムニン' && a.ready && a.launch !== 'Museガジェット') return { ...a, ready: false, note: '掲示板で呼びます' };
  if (a.ai === 'Claude' || a.ai === 'Gemini') return { ...a, ready: false, note: a.ai + 'アプリが答えます' };
  return a;
}

export class WorkLedger extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    this.engine = new Engine({
      env,
      db: { all: (q, ...p) => sql.exec(q, ...p).toArray(), run: (q, ...p) => { sql.exec(q, ...p); } },
      tx: (fn) => ctx.storage.transactionSync(fn)
    });
    this.grants = new Grants(this.engine.db, () => this.engine.now(), (ai) => this.engine.seatKey(ai));
    this.waits = new Waits(this.engine.db, () => this.engine.now(), (ai, skip) => {
      if (!this.engine.chat.hasMail(ai, skip)) return [];
      const r = this.engine.host((chat) => chat.inbox(ai, skip));
      this.mailed = r;
      return r.value.items;
    });
    // 以前に分かれた依頼は、起動した時点で1つにする（画面へは次の全体像で届く）
    if (this.engine.tx(() => this.engine.chat.split().length)) this.engine.host((chat) => chat.unify());
    // 生存確認は Durable Object を起こさずに応答する
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  // ---------- API ----------
  async command(body) {
    if (body && body.action === 'wk_watch_note') {
      const r = this.engine.watchNote(body);
      if (r.frame) this.after(r);
      return r.value;
    }
    const fetched = new Map();
    for (let hop = 0; hop < 3; hop++) {
      const r = this.engine.execute(body, fetched);
      if (!r.pending) { this.after(r); return r.response; }
      fetched.set(r.pending.id, await callOut(r.pending));
    }
    return { ok: false, code: 'ERROR', error: '外部連携の応答を処理できませんでした' };
  }

  /** 確定後の後始末: 画面へ配信 → 通知送信 → 次の起動予約 */
  after(r) {
    this.toHost(r.host);
    if (r.frame) { this.broadcast(r.frame); this.settle(); }
    if (r.notified) this.ctx.waitUntil(this.sendOutbox());
    this.ctx.waitUntil(this.scheduleWake());
  }

  // ---------- 常駐サーバー ----------
  hostSocket() { return this.ctx.getWebSockets().find((ws) => (ws.deserializeAttachment() || {}).role === 'host') || null; }
  agents() { const ws = this.hostSocket(); return ws ? ws.deserializeAttachment().agents : []; }
  direct(ai) { return this.agents().some((a) => a.ai === ai && a.ready); }
  watchView() { return this.engine.watchView(this.direct('ムニン')); }
  /** 画面に見せる席。常駐サーバーから起動しない席（掲示板・本人のアプリ）も加える */
  agentsFrame() {
    const list = this.agents();
    for (const { ai, via, ready } of this.engine.viaSeats()) {
      const i = list.findIndex((a) => a.ai === ai);
      if (i >= 0 && list[i].ready) continue; // 常駐サーバーから直接動かせるなら、そちらを使う
      const a = { ai, via, ready, note: ready ? '' : '作業層にこの席の鍵が登録されていません', launch: via === 'board' ? '掲示板' : ai + 'アプリ', ...(via === 'app' ? { wait: this.waits.presence(ai) } : {}) };
      if (i >= 0) list[i] = a; else list.push(a);
    }
    return { type: 'agents', online: !!this.hostSocket(), agents: list };
  }
  /** アプリの入口（/mcp）を使える席の名前。鍵・札が違えば '' */
  appSeat(key) {
    const who = this.engine.principal({ wkey: key });
    return who && who.role === 'ai' && this.engine.chat.via(who.name) ? who.name : this.grants.seatOf(key);
  }
  appCommand(key, action, params) {
    const ai = this.appSeat(key);
    return ai ? this.command({ action, ai, wkey: this.engine.seatKey(ai), params }) : { ok: false, error: 'サインインし直してください' };
  }
  /** アプリの待機。op = start | get | cancel */
  appWait(key, op, arg) {
    const ai = this.appSeat(key);
    if (!ai) return { finish: 'signin' };
    this.mailed = null;
    const r = this.waits[op](ai, arg) || {};
    if (this.mailed) this.after(this.mailed);
    if (op !== 'get' || r.seen) this.toOwners([{ ...this.agentsFrame(), touched_units: [] }]);
    return r;
  }
  /** 本人がその席の作業鍵を入れたときだけ、引き換え用のコードを返す */
  appAllow(ai, key, q) {
    const who = this.engine.principal({ wkey: key });
    return who && who.role === 'ai' && who.name === ai ? this.grants.code(ai, q) : '';
  }
  appExchange(p) { return this.ctx.storage.transactionSync(() => this.grants.exchange(p)); }
  toHost(list) {
    const ws = list && list.length ? this.hostSocket() : null;
    if (ws) list.forEach((m) => send(ws, m));
  }
  /** 台帳が動くたびに、止めるべき実行を止め、始められる実行を始める */
  settle() {
    const r = this.engine.host((chat) => chat.settle(this.agents()));
    this.toHost(r.host);
    if (r.frame) this.broadcast(r.frame);
  }
  fromHost(ws, m) {
    if (m.type === 'partial') {
      const p = this.engine.chat.partial(m.run_id, m.item, m.text);
      if (p && p.pii) this.after(this.engine.host((chat) => chat.guard(p.run, [p.text])));
      else if (p) this.toOwners([{ type: 'partial', touched_units: [], message: p.message }]);
      return;
    }
    if (m.type === 'limits') {
      const at = ws.deserializeAttachment(), text = String(m.text || '').slice(0, 80);
      const agents = at.agents.map((a) => (a.ai === m.ai ? { ...a, limits: text } : a));
      ws.serializeAttachment({ ...at, agents });
      this.toOwners([{ ...this.agentsFrame(), touched_units: [] }]);
      return;
    }
    if (m.type === 'event' && m.ev && Number.isInteger(m.n)) {
      this.after(this.engine.host((chat) => chat.event(String(m.run_id), m.n, m.ev)));
      send(ws, { type: 'ack', run_id: m.run_id, n: m.n });
      return;
    }
    if (m.type === 'call') {
      const r = this.engine.host((chat) => chat.tool(String(m.run_id), String(m.tool), m.params));
      send(ws, { type: 'result', id: m.id, value: r.value });
      this.after(r);
    }
  }

  async sendOutbox() {
    await Promise.all(this.engine.dueOutbox().map(async (m) => {
      let ok = false;
      try {
        if (m.url) ok = (await fetch(m.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: m.payload, signal: AbortSignal.timeout(10000) })).ok;
      } catch { /* 次の起動で再送する */ }
      this.engine.settleOutbox(m, ok);
    }));
    await this.scheduleWake();
  }

  async scheduleWake() {
    const t = this.engine.nextWakeMs();
    const cur = await this.ctx.storage.getAlarm();
    if (t === null) { if (cur !== null) await this.ctx.storage.deleteAlarm(); } else if (cur !== t) await this.ctx.storage.setAlarm(t);
  }

  async alarm() {
    const r = this.engine.tick();
    if (r.frame) this.broadcast(r.frame);
    this.settle();
    await this.sendOutbox();
  }

  // ---------- 即時配信 ----------
  async fetch(_req) {
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ role: '' });
    setTimeout(() => {
      try { if (!server.deserializeAttachment().role) server.close(4408, '認証待ち時間切れ'); } catch { /* 切断済み */ }
    }, AUTH_WAIT_MS);
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, raw) {
    let m;
    const at = ws.deserializeAttachment();
    try { m = raw.length <= (at.role === 'host' ? MAX_HOST_MESSAGE : MAX_WS_MESSAGE) ? JSON.parse(raw) : null; } catch { m = null; }
    if (!m || typeof m !== 'object') { ws.close(4400, '形式エラー'); return; }

    if (at.role === 'host') { this.fromHost(ws, m); return; }
    if (m.type === 'auth' && m.host === true) {
      if (!this.engine.isHost(m.hkey)) { ws.close(4401, '認証エラー'); return; }
      const old = this.hostSocket();
      if (old) { const same = old.deserializeAttachment().instance === m.instance; old.serializeAttachment({ role: 'gone' }); try { old.close(same ? 1000 : 4409, '別の常駐サーバーがつながりました'); } catch { /* 切断済み */ } }
      const agents = (Array.isArray(m.agents) ? m.agents : []).slice(0, 12).map((a) => seatGuard({ ai: String(a.ai).slice(0, 20), ready: a.ready === true, note: String(a.note || '').slice(0, 80), launch: String(a.launch || '').slice(0, 40), limits: String(a.limits || '').slice(0, 80) }));
      ws.serializeAttachment({ role: 'host', instance: String(m.instance || '').slice(0, 40), agents });
      send(ws, { type: 'hello' });
      const live = (Array.isArray(m.live) ? m.live : []).map(String).slice(0, 50);
      this.after(this.engine.host((chat) => chat.sync(live)));
      this.settle();
      this.toOwners([{ ...this.agentsFrame(), touched_units: [] }]);
      this.toWatchers();
      return;
    }

    if (m.type === 'auth' && m.watch === true) {
      if (!this.engine.isWatch(m.wkey)) { ws.close(4401, '認証エラー'); return; }
      ws.serializeAttachment({ role: 'watch' });
      send(ws, this.watchView());
      return;
    }
    if (m.type === 'auth') {
      const who = this.engine.principal(m);
      if (!who) { ws.close(4401, '認証エラー'); return; }
      if (who.role === 'owner') {
        ws.serializeAttachment({ role: 'owner', session: this.engine.P.sha256(m.key), watch: null });
        send(ws, this.engine.snapshot());
        send(ws, this.agentsFrame());
      } else {
        ws.serializeAttachment({ role: 'ai', name: who.name });
        this.toOwners(this.pushInbox([who.name], ws));
      }
      return;
    }
    if (m.type === 'watch' && at.role === 'owner') {
      const watch = m.unit_id ? { unit_id: String(m.unit_id).slice(0, 64), request_id: String(m.request_id || '').slice(0, 64) } : null;
      ws.serializeAttachment({ ...at, watch });
    }
  }

  webSocketClose(ws, code) {
    const wasHost = (ws.deserializeAttachment() || {}).role === 'host';
    if (wasHost) { ws.serializeAttachment({ role: 'gone' }); this.toOwners([{ ...this.agentsFrame(), touched_units: [] }]); this.toWatchers(); }
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code, '終了'); } catch { /* 切断済み */ }
  }
  webSocketError() {}

  sessionAlive(hash) {
    const s = JSON.parse(this.engine.store.getProp('WORK_SESSIONS') || '{}')[hash];
    return !!s && Number(s.exp) > this.engine.now();
  }

  /**
   * 1回の確定を配信する。AIへ先に渡し、「AIが受け取った」まで含めて画面へは1通で送る
   * （2通に分けると、2通目が通信1往復ぶん遅れて届き、考え中表示が遅くなる）
   */
  broadcast(frame) {
    const { affected_ais: ais, stop_changed: stopChanged } = frame;
    const online = new Set();
    for (const ws of this.ctx.getWebSockets()) {
      const at = ws.deserializeAttachment() || {};
      if (at.role === 'ai') online.add(at.name);
    }
    const targets = stopChanged ? [...online] : ais.filter((a) => online.has(a));
    this.toOwners([frame, ...this.pushInbox(targets)]);
    this.toWatchers();
  }

  toWatchers() {
    const socks = this.ctx.getWebSockets().filter((ws) => (ws.deserializeAttachment() || {}).role === 'watch');
    if (!socks.length) return;
    const view = JSON.stringify(this.watchView());
    socks.forEach((ws) => send(ws, view));
  }

  toOwners(frames) {
    if (!frames.length) return;
    const patches = frames.map(({ affected_ais: _a, stop_changed: _s, ...patch }) => patch);
    const touched = new Set(patches.flatMap((p) => p.touched_units));
    const pack = (list) => (list.length === 1 ? list[0] : { type: 'batch', messages: list });
    const base = JSON.stringify(pack(patches));
    for (const ws of this.ctx.getWebSockets()) {
      const at = ws.deserializeAttachment() || {};
      if (at.role !== 'owner') continue;
      if (!this.sessionAlive(at.session)) { try { ws.close(4401, 'セッション終了'); } catch { /* 切断済み */ } continue; }
      // 開いている単位が動いたら、詳細も同じ1通に載せる（画面側の取り直し往復を無くす）
      const w = at.watch;
      const hit = w && (touched.has(w.unit_id) || touched.has('ALL'));
      send(ws, hit ? pack([...patches.slice(0, -1), { ...patches.at(-1), detail: this.engine.unitDetail(w.unit_id, w.request_id) }]) : base);
    }
  }

  /** 担当AIの受け箱が変わったら、AI側の常駐接続へ即時に渡す。画面へ知らせる「受け取り済み」の差分を返す */
  pushInbox(names, only) {
    const frames = [];
    for (const ai of new Set(names)) {
      const socks = only ? [only] : this.ctx.getWebSockets().filter((ws) => { const a = ws.deserializeAttachment(); return a && a.role === 'ai' && a.name === ai; });
      if (!socks.length) continue;
      const r = this.engine.inbox(ai);
      if (!r.value || r.value.ok === false) continue;
      socks.forEach((ws) => send(ws, { type: 'inbox', ...r.value }));
      if (r.frame) frames.push(r.frame);
    }
    return frames;
  }

  // ---------- 移行専用 ----------
  async admin(op, key, body) {
    const want = String(this.env.MIGRATION_KEY || '');
    if (want.length < 32) return { status: 404, body: { ok: false, error: '移行用の入口は閉じています' } };
    if (!this.engine.rules.wkConstEq_(key, want)) return { status: 403, body: { ok: false, error: '移行用の鍵が正しくありません' } };
    if (op === 'export') return { status: 200, body: { ok: true, data: this.engine.exportLedger() } };
    if (op === 'digest') return { status: 200, body: { ok: true, data: this.engine.digest() } };
    if (op === 'import') {
      const r = this.engine.importLedger(body.ledger, body.replace === true);
      if (r.ok) {
        for (const ws of this.ctx.getWebSockets()) if ((ws.deserializeAttachment() || {}).role === 'owner') send(ws, this.engine.snapshot());
        this.toWatchers();
        await this.scheduleWake();
      }
      return { status: r.ok ? 200 : 409, body: r };
    }
    return { status: 404, body: { ok: false, error: 'not found' } };
  }
}

function send(ws, m) {
  try { ws.send(typeof m === 'string' ? m : JSON.stringify(m)); } catch { /* 切断済み。再接続時に全体像を送る */ }
}

async function callOut(p) {
  try {
    const res = await fetch(p.url, {
      method: p.method, body: p.payload, headers: p.contentType ? { 'Content-Type': p.contentType } : {}, signal: AbortSignal.timeout(20000)
    });
    return { status: res.status, text: await res.text() };
  } catch { return { status: 599, text: '' }; }
}
