// コマンド実行の本体（通信方式に依存しない。試験では Node の SQLite 上でも同じコードが動く）
// 1コマンド = 1トランザクションで「台帳・出来事・変化の記録・受領・通知予約」をまとめて確定する。
import { createHash, randomUUID } from 'node:crypto';
import { createRules } from './generated/rules.js';
import { Store, TABLES } from './store.js';
import { Chat, CHAT_ACTIONS } from './chat.js';

const READ_ACTIONS = new Set(['wk_home', 'wk_unit', 'wk_records', 'wk_graph', 'wk_bridge_ops', 'wk_bridge_rules', 'wk_chat_open', 'wk_memory_open']);
const RECEIPT_TTL_MS = 7 * 86400000;
const STREAM_KEEP = 20000;
const OUTBOX_MAX_TRIES = 5;
const WATCH = '見張り';
const DISCORD_KEYS = ['DISCORD_WEBHOOK_WORK_APPROVAL', 'DISCORD_WEBHOOK_WORK_GENERAL', 'DISCORD_WEBHOOK_KADAI'];
// 環境変数・シークレットからのみ読む設定。台帳には決して保存しない
const ENV_ONLY = /^(?:ALLOWED_EMAIL|OAUTH_CLIENT_ID|WORK_DISCORD_PREFIX|KANRI_API_URL|KANRI_BRIDGE_KEY|DISCORD_WEBHOOK_\w+|WORK_KEY_.+)$/;

class Rollback extends Error { constructor(result) { super('rollback'); this.result = result; } }

const sha256 = (s) => createHash('sha256').update(String(s), 'utf8').digest('hex');

export class Engine {
  /** opts: { db, tx(fn), env, Date? } */
  constructor(opts) {
    this.tx = opts.tx;
    this.env = opts.env;
    this.Date = opts.Date || Date;
    this.db = opts.db;
    this.run_ = null;
    const P = this.P = {
      Date: this.Date,
      console: opts.console || console,
      store: null,
      run: { projecting: false },
      PropertiesService: { getScriptProperties: () => this.properties() },
      Utilities: {
        formatDate: (d, _tz, fmt) => formatJst(d, fmt),
        getUuid: () => randomUUID()
      },
      UrlFetchApp: { fetch: (url, o) => this.fetchShim(url, o || {}) }
    };
    P.sha256 = sha256;
    this.rules = createRules(P);
    P.store = this.store = new Store(opts.db, this.rules.WK_SHEET_SCHEMAS);
    this.store.onEvent = (e) => { if (this.run_) this.run_.events.push(e); };
    P.chat = this.chat = new Chat(this);
    this.projection = null;
  }

  now() { return this.Date.now(); }

  properties() {
    return {
      getProperty: (k) => (ENV_ONLY.test(k) ? (this.env[k] || null) : this.store.getProp(k)),
      setProperty: (k, v) => {
        if (ENV_ONLY.test(k)) throw new Error('秘密値・接続設定は台帳へ保存できません: ' + k);
        this.store.setProp(k, v);
      },
      deleteProperty: (k) => this.store.deleteProp(k)
    };
  }

  /**
   * gas/ の同期通信の受け皿。
   * ・Discord通知 → 送信予約（outbox）へ積む。台帳確定後に送る
   * ・応答が必要な通信（Googleログイン検証・管理API連携） → いったん取り消して呼び出し側に通信させ、結果を持って再実行する
   */
  fetchShim(url, o) {
    const key = DISCORD_KEYS.find((k) => this.env[k] && this.env[k] === url);
    if (key) {
      this.db.run('INSERT INTO outbox (target, payload, tries, next_ms) VALUES (?, ?, 0, ?)', key, o.payload, this.now());
      this.run_.notified = true;
      return { getResponseCode: () => 200, getContentText: () => '' };
    }
    const id = url + '\n' + (o.payload || '');
    const got = this.run_.fetched.get(id);
    if (!got) {
      this.run_.pending = { id, url, method: (o.method || 'get').toUpperCase(), contentType: o.contentType, payload: o.payload };
      throw new Error('通信待ち');
    }
    return { getResponseCode: () => got.status, getContentText: () => got.text };
  }

  // ---------- 呼び出し元の判定 ----------
  principal(body) {
    if (typeof body.key === 'string' && this.rules.wkCheckOwnerSession_(body.key)) return { role: 'owner', name: '本人' };
    const k = [body.wkey, body.ai_key, body.work_key].find((x) => typeof x === 'string') || '';
    const ai = k ? this.rules.wkCheckAiKey_((body.params && body.params.ai) || body.ai || '', k) : '';
    return ai ? { role: 'ai', name: ai } : null;
  }

  /** 席の作業鍵。登録がなければ '' */
  seatKey(ai) {
    const p = this.P.PropertiesService.getScriptProperties();
    return this.rules.wkPropNamesForAi_(ai).map((n) => String(p.getProperty(n) || '')).find((v) => v.length >= 32) || '';
  }

  /** 常駐サーバーから起動しない席と、その鍵が登録済みか */
  viaSeats() {
    return Object.entries(this.rules.WK_AI_SEATS).filter(([, s]) => s.via).map(([ai, s]) => ({ ai, via: s.via, ready: !!this.seatKey(ai) }));
  }

  // ---------- コマンド実行 ----------
  /**
   * @returns {{ response: object|null, pending?: object, frame?: object, notified?: boolean }}
   *   response が null なら「セッション無効」（GAS版と同じく空応答）
   */
  execute(body, fetched = new Map()) {
    const valid = body && typeof body === 'object' && !Array.isArray(body);
    const action = valid ? String(body.action || '') : '';
    // まとめた依頼の古い番号で来た操作は、まとめ先へつなぐ
    const rid = valid && body.params && typeof body.params === 'object' ? body.params.request_id : '';
    if (typeof rid === 'string' && rid && this.rules.wkUnifiedId_(rid) !== rid) body = { ...body, params: { ...body.params, request_id: this.rules.wkUnifiedId_(rid) } };
    const isWrite = valid && !READ_ACTIONS.has(action) && action !== 'login' && action !== 'logout';
    const commandId = isWrite && typeof body.command_id === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(body.command_id) ? body.command_id : '';
    const who = isWrite || action === 'wk_home' ? this.principal(body) : null;

    let receiptKey = '', fingerprint = '';
    if (commandId && who) {
      receiptKey = who.role + ':' + who.name + ':' + commandId;
      fingerprint = sha256(JSON.stringify([action, body.params || {}]));
      const r = this.db.all('SELECT fingerprint, response FROM receipts WHERE id = ?', receiptKey)[0];
      if (r) {
        if (r.fingerprint !== fingerprint) {
          return { response: { ok: false, code: 'COMMAND_ID_REUSED', error: '同じ command_id が別の内容で使われています' } };
        }
        return { response: { ...JSON.parse(r.response), replayed: true } };
      }
    }

    const out = this.commit({ fetched, commandId, actor: who ? who.name : '', track: !!who }, () => {
      const chat = Object.hasOwn(CHAT_ACTIONS, action) && (who || this.principal(body));
      const response = chat && chat.role === 'owner' ? this.chat.command(action, body.params)
        : this.rules.doPost({ postData: { contents: JSON.stringify(body === undefined ? null : body) } });
      if (response && response.rollback) { delete response.rollback; throw new Rollback(response); }
      if (response && response.code === 'ERROR') throw new Rollback(response); // 想定外の失敗は途中書込を残さない
      if (who && who.role === 'owner') this.chat.after(action, body.params || {}, response);
      if (who && who.role === 'ai' && response && response.ok) this.chat.record(action, body.params || {}, response.data, who.name, '');
      if (receiptKey) {
        this.db.run('INSERT INTO receipts (id, fingerprint, at_ms, response) VALUES (?, ?, ?, ?)', receiptKey, fingerprint, this.now(), JSON.stringify(response));
      }
      return response;
    });
    return { response: out.value, pending: out.pending, frame: out.frame, notified: out.notified, host: out.host };
  }

  /** fn を1トランザクションで実行し、前後の画面データの差を記録・配信用フレームにする */
  commit(opts, fn) {
    if (opts.track && !this.projection) this.projection = this.tx(() => this.project());
    const run = this.run_ = { fetched: opts.fetched || new Map(), events: [], chat: [], host: [], pending: null, notified: false };
    let value, frame = null, next = null;
    try {
      this.tx(() => {
        value = fn();
        if (run.pending) throw new Rollback(null);
        if (opts.track) {
          next = this.project();
          frame = this.record(this.projection, next, run, opts);
        }
      });
      if (next) this.projection = next;
    } catch (e) {
      this.store.reload();
      this.chat.reload();
      run.host = [];
      this.projection = null;
      frame = null;
      run.notified = false;
      if (run.pending) return { pending: run.pending };
      if (e instanceof Rollback) value = e.result;
      else {
        this.P.console.error('コマンド失敗（取り消し済み）', e && e.stack);
        value = { ok: false, code: 'ERROR', error: '処理に失敗したため取り消しました: ' + String((e && e.message) || e) };
      }
    } finally {
      this.run_ = null;
    }
    return { value, frame, notified: run.notified, host: run.host };
  }

  // ---------- 画面データ（投影）と差分 ----------
  project() {
    this.P.run.projecting = true;
    try {
      const home = this.rules.wkHome({});
      const index = (list) => new Map(list.map((x) => [x.id, { json: JSON.stringify(x), v: x }]));
      return {
        home, requests: index(home.requests), units: index(home.units),
        rest: JSON.stringify([home.global_stop, home.pending_gates, home.approved_waiting_done])
      };
    } finally {
      this.P.run.projecting = false;
    }
  }

  record(prev, next, { events, chat }, opts) {
    const at = next.home.checked_at;
    const base = { at, actor: opts.actor || 'システム', command_id: opts.commandId || '' };
    const entries = events.map((e) => ({
      ...base, at: e['時刻'], type: e['何を'].startsWith('進捗: ') ? 'progress' : 'ledger.event',
      unit_id: e['単位id'], request_id: e['依頼id'], actor: e['誰が'], data: { what: e['何を'] }
    }));
    const changed = (a, b) => [...b].filter(([id, x]) => !a.has(id) || a.get(id).json !== x.json).map(([id, x]) => ({ before: a.has(id) ? a.get(id).v : null, after: x.v }));
    const reqs = changed(prev.requests, next.requests);
    const units = changed(prev.units, next.units);
    for (const { before: b, after: r } of reqs) {
      if (!b || b.status !== r.status || b.assignee !== r.assignee) {
        entries.push({ ...base, type: 'request.state', unit_id: r.unit_id, request_id: r.id, data: { from: b ? b.status : '', to: r.status, assignee: r.assignee, next_step: r.next_step } });
      }
      if (r.ai_received && !(b && b.ai_received)) {
        entries.push({ ...base, type: 'ai.received', unit_id: r.unit_id, request_id: r.id, actor: r.ai_received.ai, data: {} });
      }
    }
    for (const { before: b, after: u } of units) {
      if (b && b.status !== u.status) entries.push({ ...base, type: 'unit.state', unit_id: u.id, data: { from: b.status, to: u.status, reason: u.stop_reason } });
    }
    if (prev.home.global_stop.active !== next.home.global_stop.active) {
      entries.push({ ...base, type: 'global_stop', unit_id: 'ALL', data: next.home.global_stop });
    }
    const removed = [...prev.requests.keys()].filter((id) => !next.requests.has(id));
    if (!entries.length && !reqs.length && !units.length && !removed.length && !chat.length && prev.rest === next.rest) return null;

    const recorded = entries.map((e) => this.store.pushStream(e));
    next.home.stream_seq = this.store.seq();
    const h = next.home;
    return {
      type: 'patch', seq: h.stream_seq, command_id: base.command_id, events: recorded, chat,
      touched_units: [...new Set([...recorded.map((e) => e.unit_id), ...reqs.map((x) => x.after.unit_id), ...units.map((x) => x.after.id)])].filter(Boolean),
      affected_ais: [...new Set(reqs.flatMap((x) => [x.before && x.before.assignee, x.after.assignee]))].filter(Boolean),
      stop_changed: units.some((x) => x.before && x.before.status !== x.after.status) || prev.home.global_stop.active !== h.global_stop.active,
      home: {
        checked_at: h.checked_at, stream_seq: h.stream_seq, global_stop: h.global_stop,
        pending_approvals_count: h.pending_approvals_count, pending_gates: h.pending_gates, approved_waiting_done: h.approved_waiting_done,
        requests: reqs.map((x) => x.after), units: units.map((x) => x.after), removed_requests: removed
      }
    };
  }

  /** 接続直後に送る全体像 */
  snapshot() {
    if (!this.projection) this.projection = this.tx(() => this.project());
    return { type: 'snapshot', seq: this.store.seq(), home: { ...this.projection.home, stream_seq: this.store.seq() } };
  }

  unitDetail(unitId, reqId) {
    try { return this.tx(() => this.rules.wkUnit({ unit_id: unitId, request_id: reqId })); } catch { return null; }
  }

  /** AI向けの受け箱（wk_next の一覧と同じ内容）。配った時点で「AIが受け取った」を記録する */
  inbox(ai) {
    return this.commit({ track: true, actor: ai }, () => this.rules.wkNext({}, ai));
  }

  // ---------- 見張り（読み取り専用の鍵 WORK_KEY_WATCH）。全AIの担当分・本人待ち・停止・承認待ちを1つの接続で見る ----------
  isWatch(key) {
    const want = String(this.env.WORK_KEY_WATCH || '');
    return want.length >= 32 && typeof key === 'string' && this.rules.wkConstEq_(key, want);
  }

  /** 見張りに渡す現在の様子。noted = いまの状態・担当について、見張りが知らせ終えたか */
  watchView(direct) {
    const { home } = this.snapshot();
    const stoppedUnits = new Set(home.units.filter((u) => u.status === '停止').map((u) => u.id));
    const noted = (id) => !!this.store.receivedBy(id, WATCH);
    // 会話（常駐サーバーが直接起動する分）は、停止と承認だけを知らせる。起動や返答の知らせは出さない
    const open = home.requests.filter((r) => r.status !== '完了' && (!r.chat || r.status === '停止' || (r.assignee === 'ムニン' && !direct))); // direct: ムニンを常駐サーバーが直接動かしている
    const memory = this.tx(() => this.chat.memoryNotice());
    const waiting = new Set(open.filter((r) => r.status === 'あなた待ち').map((r) => r.id));
    return {
      type: 'watch', global_stop: !!home.global_stop.active,
      requests: open.map((r) => ({
        id: r.id, unit_name: r.unit_name, body: String((r.chat && this.chat.boardNotice(r.id)) || r.body || '').slice(0, 500), status: r.status, assignee: r.assignee,
        next_step: r.next_step, unit_stopped: stoppedUnits.has(r.unit_id), noted: noted(r.id)
      })).concat(memory ? [{
        id: memory.id, unit_name: '共有記憶', body: memory.body, status: '振り分け待ち', assignee: 'ムニン', unit_stopped: false, noted: noted(memory.id),
        next_step: memory.next_step
      }] : []),
      // 依頼が「あなた待ち」なら依頼側の知らせで足りるため、承認だけ残っているものに限る
      approvals: home.pending_gates.filter((g) => !g.expired && !g.tampered && !waiting.has(g.request_id))
        .map((g) => ({ id: g.id, kind: g.kind_label || g.kind, target: String(g.target || '').slice(0, 200), noted: noted(g.id) }))
        .concat(this.chat.pendingAsks().map((a) => ({ id: a.id, kind: '操作の許可', target: `${a.title}: ${a.target}`.slice(0, 200), noted: noted(a.id) })))
    };
  }

  /** 見張りからの「知らせ終えた」。知らせている間に状態が変わっていたら記録しない（current: false） */
  watchNote(body) {
    if (!this.isWatch(body.wkey)) return { value: { ok: false, code: 'INVALID_WATCH_KEY', error: '見張りの鍵が正しくありません' } };
    const p = body.params && typeof body.params === 'object' ? body.params : {};
    return this.commit({ track: true, actor: WATCH }, () => {
      const at = this.rules.wkNowIso_();
      if (/^MEM-[CK]\d+$/.test(String(p.id || ''))) { this.store.markReceived(p.id, WATCH, at); return { ok: true, data: { current: true } }; }
      const r = this.store.findById('依頼', String(p.id || ''));
      if (r) {
        const current = r['状態'] === p.status && r['担当'] === p.assignee;
        if (current) {
          this.store.markReceived(r.id, WATCH, at);
          if (p.delivered === true) this.store.markReceived(r.id, r['担当'], at);
        }
        return { ok: true, data: { current } };
      }
      const g = this.store.findById('承認', String(p.id || ''));
      const ask = this.chat.asks.get(String(p.id || ''));
      if (ask) { this.store.markReceived(ask.id, WATCH, at); return { ok: true, data: { current: true } }; }
      if (!g) return { ok: false, code: 'NOT_FOUND', error: '依頼・承認が見つかりません' };
      this.store.markReceived(g.id, WATCH, at);
      return { ok: true, data: { current: g['状態'] === '待ち' } };
    });
  }

  // ---------- 常駐サーバー（AIプロセスを直接起動するPC側。鍵は WORK_KEY_HOST） ----------
  isHost(key) {
    const want = String(this.env.WORK_KEY_HOST || '');
    return want.length >= 32 && typeof key === 'string' && this.rules.wkConstEq_(key, want);
  }
  /** 常駐サーバーからの1件を確定する */
  host(fn) { return this.commit({ track: true, actor: '常駐サーバー' }, () => fn(this.chat)); }

  // ---------- 時刻で変わるもの（30分超の振り分け待ち・承認期限・24時間停滞）と掃除 ----------
  tick() {
    const cutoff = this.now() - RECEIPT_TTL_MS;
    return this.commit({ track: true }, () => {
      this.db.run('DELETE FROM receipts WHERE at_ms < ?', cutoff);
      this.db.run('DELETE FROM stream WHERE seq <= ?', this.store.seq() - STREAM_KEEP);
      this.rules.wkCheckOverdueRouting_(this.rules.wkStorage_().ss);
      this.rules.wkMemoryCheckTick_(this.rules.wkStorage_()); // 記憶の定期点検（7日おき）
    });
  }

  nextWakeMs() {
    const now = this.now();
    const c = [];
    const parse = (s) => this.rules.wkParseMs_(s);
    for (const r of this.store.readRows('依頼')) {
      if (r['状態'] === '完了') continue;
      const t = parse(r['更新'] || r['作成']);
      if (r['状態'] === '振り分け待ち') c.push(t + 30 * 60000 + 1000);
      c.push(t + 24 * 3600000 + 1000);
    }
    for (const g of this.store.readRows('承認')) {
      if (g['状態'] === '待ち' || (g['状態'] === '承認済み' && !g['使用時刻'])) c.push(parse(g['期限']) + 1000);
    }
    c.push(...this.chat.nextWakes());
    const check = this.tx(() => this.rules.wkMemoryCheckDueMs_(this.rules.wkStorage_()));
    if (check) c.push(check);
    for (const o of this.db.all('SELECT MIN(next_ms) AS t FROM outbox')) if (o.t != null) c.push(Math.max(Number(o.t), now + 1000));
    const future = c.filter((t) => t > now);
    return future.length ? Math.min(...future) : null;
  }

  // ---------- 通知の送信予約 ----------
  dueOutbox() {
    // 送信中に再び拾わないよう、先に次回時刻を進めてから返す
    const rows = this.db.all('SELECT id, target, payload, tries FROM outbox WHERE next_ms <= ? ORDER BY id LIMIT 20', this.now());
    for (const r of rows) this.db.run('UPDATE outbox SET tries = tries + 1, next_ms = ? WHERE id = ?', this.now() + 60000 * 2 ** Number(r.tries), r.id);
    return rows.map((r) => ({ id: r.id, url: this.env[r.target] || '', payload: r.payload, tries: Number(r.tries) + 1 }));
  }
  settleOutbox(item, delivered) {
    if (delivered || !item.url || item.tries >= OUTBOX_MAX_TRIES) this.db.run('DELETE FROM outbox WHERE id = ?', item.id);
  }

  // ---------- 移行 ----------
  exportLedger() {
    this.P.run.exporting = true; // まとめた元の行も欠かさず書き出す
    try { return this.tx(() => this.rules.wkLedgerExport_(this.rules.wkStorage_())); } finally { this.P.run.exporting = false; }
  }
  digest() { return this.rules.wkLedgerDigest_(this.exportLedger()); }

  importLedger(ledger, replace) {
    const problem = validateLedger(ledger, this.rules.WK_SHEET_SCHEMAS);
    if (problem) return { ok: false, code: 'INVALID_LEDGER', error: problem };
    const imported = this.store.getProp('LEDGER_IMPORTED_SEQ');
    const used = imported != null ? this.store.seq() > Number(imported) : this.store.readRows('依頼').length > 0;
    if (used && !replace) {
      return { ok: false, code: 'LEDGER_IN_USE', error: '取り込み先には既に書込があります。捨てて入れ直す場合だけ replace を指定してください' };
    }
    const r = this.commit({ track: false }, () => {
      this.store.replaceLedger(ledger);
      this.store.deleteProp('WORK_UNIFIED');
      for (const [id, raw] of Object.entries(ledger.gate_meta)) this.store.setProp('WORK_GATE_META_' + id, raw);
      for (const [k, raw] of Object.entries(ledger.props)) this.store.setProp(k, raw);
      for (const [name, content] of Object.entries(ledger.memory)) this.store.putFile('記憶', name, content);
      const st = this.rules.wkStorage_();
      for (const u of this.store.readRows('単位')) this.rules.wkWriteProgressFile_(st, u.id);
      this.store.pushStream({ at: this.rules.wkNowIso_(), type: 'ledger.imported', actor: '移行', unit_id: 'ALL', data: { exported_at: ledger.exported_at } });
      this.store.setProp('LEDGER_IMPORTED_SEQ', this.store.seq());
      return { ok: true };
    });
    if (!r.value.ok) return r.value;
    this.projection = null;
    return { ok: true, data: this.digest() };
  }
}

function validateLedger(l, schemas) {
  if (!l || l.format !== 'work-layer-ledger/1') return '形式が work-layer-ledger/1 ではありません';
  const isMap = (o) => o && typeof o === 'object' && !Array.isArray(o) && Object.values(o).every((v) => typeof v === 'string');
  for (const name of Object.keys(TABLES)) {
    const rows = l.sheets && l.sheets[name];
    if (!Array.isArray(rows)) return `${name} がありません`;
    const bad = rows.findIndex((r) => !Array.isArray(r) || r.length !== schemas[name].length || !r.every((v) => typeof v === 'string'));
    if (bad >= 0) return `${name} の ${bad + 2} 行目の形式が不正です`;
  }
  if (!l.sheets['単位'].length) return '単位が0件です';
  if (!isMap(l.gate_meta) || !isMap(l.props) || !isMap(l.memory)) return '承認の証明・記録・記憶の形式が不正です';
  const okProps = ['WORK_GLOBAL_STOP', 'WORK_OVERDUE_NOTIFIED', 'WORK_UNIT_FAILS'];
  if (Object.keys(l.props).some((k) => !okProps.includes(k))) return '許可されていない記録が含まれています';
  return '';
}

function formatJst(d, fmt) {
  const t = new Date(d.getTime() + 9 * 3600000).toISOString();
  const map = { yyyy: t.slice(0, 4), MM: t.slice(5, 7), dd: t.slice(8, 10), HH: t.slice(11, 13), mm: t.slice(14, 16), ss: t.slice(17, 19), XXX: '+09:00' };
  return fmt.replace(/'([^']*)'|yyyy|MM|dd|HH|mm|ss|XXX/g, (m, lit) => (lit != null ? lit : map[m]));
}
