// 台帳本体（Durable Object）。保存・配信・通知送信・予約起動の配線だけを持ち、業務ルールは engine.js / gas/ にある。
import { DurableObject } from 'cloudflare:workers';
import { Engine } from './engine.js';

const AUTH_WAIT_MS = 10000;
const MAX_WS_MESSAGE = 4096;

export class WorkLedger extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    this.engine = new Engine({
      env,
      db: { all: (q, ...p) => sql.exec(q, ...p).toArray(), run: (q, ...p) => { sql.exec(q, ...p); } },
      tx: (fn) => ctx.storage.transactionSync(fn)
    });
    // 生存確認は Durable Object を起こさずに応答する
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  // ---------- API ----------
  async command(body) {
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
    if (r.frame) this.broadcast(r.frame);
    if (r.notified) this.ctx.waitUntil(this.sendOutbox());
    this.ctx.waitUntil(this.scheduleWake());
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
    try { m = raw.length <= MAX_WS_MESSAGE ? JSON.parse(raw) : null; } catch { m = null; }
    if (!m || typeof m !== 'object') { ws.close(4400, '形式エラー'); return; }
    const at = ws.deserializeAttachment();

    if (m.type === 'auth') {
      const who = this.engine.principal(m);
      if (!who) { ws.close(4401, '認証エラー'); return; }
      if (who.role === 'owner') {
        ws.serializeAttachment({ role: 'owner', session: this.engine.P.sha256(m.key), watch: null });
        send(ws, this.engine.snapshot());
      } else {
        ws.serializeAttachment({ role: 'ai', name: who.name });
        this.pushInbox([who.name], ws);
      }
      return;
    }
    if (m.type === 'watch' && at.role === 'owner') {
      const watch = m.unit_id ? { unit_id: String(m.unit_id).slice(0, 64), request_id: String(m.request_id || '').slice(0, 64) } : null;
      ws.serializeAttachment({ ...at, watch });
    }
  }

  webSocketClose(ws, code) { try { ws.close(code === 1005 || code === 1006 ? 1000 : code, '終了'); } catch { /* 切断済み */ } }
  webSocketError() {}

  sessionAlive(hash) {
    const s = JSON.parse(this.engine.store.getProp('WORK_SESSIONS') || '{}')[hash];
    return !!s && Number(s.exp) > this.engine.now();
  }

  broadcast(frame) {
    const { affected_ais: ais, stop_changed: stopChanged, ...patch } = frame;
    const base = JSON.stringify(patch);
    const online = new Set();
    for (const ws of this.ctx.getWebSockets()) {
      const at = ws.deserializeAttachment() || {};
      if (at.role === 'ai') { online.add(at.name); continue; }
      if (at.role !== 'owner') continue;
      if (!this.sessionAlive(at.session)) { try { ws.close(4401, 'セッション終了'); } catch { /* 切断済み */ } continue; }
      // 開いている単位が動いたら、詳細も同じ1通に載せる（画面側の取り直し往復を無くす）
      const w = at.watch;
      const hit = w && (patch.touched_units.includes(w.unit_id) || patch.touched_units.includes('ALL'));
      send(ws, hit ? { ...patch, detail: this.engine.unitDetail(w.unit_id, w.request_id) } : base);
    }
    const targets = stopChanged ? [...online] : ais.filter((a) => online.has(a));
    if (targets.length) this.pushInbox(targets);
  }

  /** 担当AIの受け箱が変わったら、AI側の常駐接続へ即時に渡す */
  pushInbox(names, only) {
    for (const ai of new Set(names)) {
      const socks = only ? [only] : this.ctx.getWebSockets().filter((ws) => { const a = ws.deserializeAttachment(); return a && a.role === 'ai' && a.name === ai; });
      if (!socks.length) continue;
      const r = this.engine.inbox(ai);
      if (!r.value || r.value.ok === false) continue;
      socks.forEach((ws) => send(ws, { type: 'inbox', ...r.value }));
      if (r.frame) this.after({ frame: { ...r.frame, affected_ais: [], stop_changed: false } }); // 受け取り済みを画面へ
    }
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
