// 会話（1依頼＝1会話）と、常駐サーバー（agent-server/）が直接起動するAIの実行管理。
// 構成は T3 Code（MIT, https://github.com/pingdotgg/t3code）の会話・実行・許可待ちの分け方にならう。非公式で、同製品とは無関係。
// ・承認ゲート・個人情報検知・停止基準の判断はここに書かない。必ず gas/ の関数（this.rules）を通す。
// ・AIは台帳の鍵を持たない。常駐サーバーからの操作は、実行(run)に結び付いた担当名・依頼idでだけ受け付ける。
import { randomUUID } from 'node:crypto';

const TEXT_MAX = 100000;
const OWNER_TEXT_MAX = 20000;
const HANDOFF_MAX = 16000;
const ASK_TTL_MS = 24 * 3600000;
const ACTIVE = new Set(['sent', 'running']);
const HOST = '常駐サーバー';
const TOOLS = { work_route: 'wk_route', work_report: 'wk_report', work_verify: 'wk_verify', work_gate: 'wk_gate', work_claim: 'wk_claim', work_recall: 'wk_recall', work_search: 'wk_memory_search', work_remember: 'wk_propose' };
export const CHAT_ACTIONS = { wk_chat_send: 'send', wk_chat_stop: 'stop', wk_chat_answer: 'answer', wk_chat_open: 'open', wk_chat_paste: 'paste' };

const newId = (p) => p + '_' + randomUUID().replace(/-/g, '').slice(0, 20);

export class Chat {
  constructor(engine) {
    this.e = engine;
    this.db = engine.db;
    this.live = new Map(); // 書きかけの返答（保存しない。確定時に messages へ入る）
    this.db.run('CREATE TABLE IF NOT EXISTS threads (request_id TEXT PRIMARY KEY, ai TEXT NOT NULL, sessions TEXT NOT NULL, allow TEXT NOT NULL)');
    this.db.run(`CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, request_id TEXT NOT NULL, ai TEXT NOT NULL, purpose TEXT NOT NULL, state TEXT NOT NULL,
      seen_seq INTEGER NOT NULL, last_n INTEGER NOT NULL, started_at TEXT NOT NULL, ended_at TEXT NOT NULL, command TEXT NOT NULL)`);
    this.db.run(`CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, request_id TEXT NOT NULL, run_id TEXT NOT NULL,
      role TEXT NOT NULL, kind TEXT NOT NULL, who TEXT NOT NULL, text TEXT NOT NULL, data TEXT NOT NULL, at TEXT NOT NULL)`);
    this.db.run('CREATE INDEX IF NOT EXISTS messages_by_request ON messages (request_id, seq)');
    this.reload();
  }

  get rules() { return this.e.rules; }

  reload() {
    this.threads = new Map(this.db.all('SELECT * FROM threads').map((t) => [t.request_id, { ai: t.ai, sessions: JSON.parse(t.sessions), allow: JSON.parse(t.allow) }]));
    this.runs = new Map(this.db.all("SELECT * FROM runs WHERE state IN ('sent', 'running')").map((r) => [r.id, r]));
    this.asks = new Map(this.db.all("SELECT * FROM messages WHERE kind = 'ask' AND json_extract(data, '$.status') = 'pending'").map((m) => [m.id, toMessage(m)]));
  }

  // ---------- 保存 ----------
  st() { return this.rules.wkStorage_(); }
  request(id) { return this.e.store.findById('依頼', String(id || '')); }
  unit(id) { return this.e.store.findById('単位', String(id || '')); }
  runOf(reqId) { return [...this.runs.values()].find((r) => r.request_id === reqId) || null; }

  saveThread(id, t) {
    this.db.run('INSERT INTO threads (request_id, ai, sessions, allow) VALUES (?, ?, ?, ?) ON CONFLICT (request_id) DO UPDATE SET ai = excluded.ai, sessions = excluded.sessions, allow = excluded.allow',
      id, t.ai, JSON.stringify(t.sessions), JSON.stringify(t.allow));
    this.threads.set(id, t);
  }

  put(m) {
    const row = { id: m.id || newId('m'), request_id: m.request_id, run_id: m.run_id || '', role: m.role, kind: m.kind, who: m.who || '', text: String(m.text || '').slice(0, TEXT_MAX), data: m.data || {}, at: m.at || this.rules.wkNowIso_() };
    this.db.run(`INSERT INTO messages (id, request_id, run_id, role, kind, who, text, data, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET text = excluded.text, data = excluded.data`,
    row.id, row.request_id, row.run_id, row.role, row.kind, row.who, row.text, JSON.stringify(row.data), row.at);
    row.seq = Number(this.db.all('SELECT seq FROM messages WHERE id = ?', row.id)[0].seq);
    if (row.kind === 'ask') { if (row.data.status === 'pending') this.asks.set(row.id, row); else this.asks.delete(row.id); }
    if (this.e.run_) this.e.run_.chat.push(row);
    return row;
  }
  note(reqId, text, data) { return this.put({ request_id: reqId, role: 'system', kind: 'note', text, data }); }
  messages(reqId, after = 0) { return this.db.all('SELECT * FROM messages WHERE request_id = ? AND seq > ? ORDER BY seq', reqId, after).map(toMessage); }

  /** 台帳の依頼を動かす。状態の意味は gas/定義.js のまま */
  move(r, status, assignee, nextStep, actor, what) {
    r['状態'] = status;
    r['担当'] = assignee;
    r['開始回数'] = '0';
    r['次の一手'] = nextStep;
    r['更新'] = this.rules.wkNowIso_();
    const st = this.st();
    this.rules.wkUpdateRow_(st.ss, '依頼', r._row, r);
    this.rules.wkAppendEvent_(st.ss, r['単位id'], r.id, actor, what);
    this.rules.wkWriteProgressFile_(st, r['単位id']);
  }

  // ---------- 常に1つだけの単位 ----------
  /** 2つ以上に分かれている依頼の組。AIが作業中の組は、終わってからまとめる */
  split() {
    const st = this.st();
    return this.rules.WK_SINGLE_UNITS.map((u) => this.rules.wkReadRows_(st.ss, '依頼').filter((r) => r['単位id'] === u))
      .filter((g) => g.length > 1 && !g.some((r) => this.runOf(r.id)));
  }
  /** 1つだけの単位なら、いま続けるべき依頼のid（まだ無ければ ''） */
  only(unitId) {
    const u = String(unitId || '').trim();
    if (!this.rules.WK_SINGLE_UNITS.includes(u)) return '';
    this.unify();
    const g = this.rules.wkReadRows_(this.st().ss, '依頼').filter((r) => r['単位id'] === u);
    return g.length ? ((g.find((r) => this.runOf(r.id)) || newest(g)).id) : '';
  }
  /** 分かれた依頼を、発言の時刻順に1つの会話へまとめる。元の行と文面は消さない */
  unify() {
    for (const g of this.split()) {
      const main = newest(g), old = g.filter((r) => r.id !== main.id), st = this.st();
      const all = g.flatMap((r) => (this.threads.has(r.id) ? this.messages(r.id) : [{ id: newId('m'), run_id: '', role: 'owner', kind: 'text', who: '本人', text: r['本文'], data: {}, at: r['作成'], seq: 0 }]))
        .sort((a, b) => (this.rules.wkParseMs_(a.at) || 0) - (this.rules.wkParseMs_(b.at) || 0) || a.seq - b.seq);
      const t = this.threads.get(main.id);
      for (const r of g) this.db.run('DELETE FROM messages WHERE request_id = ?', r.id);
      for (const { seq: _seq, ...m } of all) this.put({ ...m, request_id: main.id }); // 並び順の番号を振り直す
      // 番号が変わるため、AIには次の回に会話の全体を渡し直す
      this.saveThread(main.id, { ai: t ? t.ai : '', sessions: {}, allow: t ? t.allow : [] });
      const map = this.rules.wkUnified_();
      for (const [k, v] of Object.entries(map)) if (old.some((r) => r.id === v)) map[k] = main.id;
      for (const r of old) {
        this.rules.wkInvalidateApprovals_(st.ss, r.id, '1つにまとめた', HOST, '');
        this.db.run('DELETE FROM threads WHERE request_id = ?', r.id);
        this.threads.delete(r.id);
        this.move(r, '完了', '本人', main.id + ' にまとめました', '作業層', main.id + ' にまとめた');
        map[r.id] = main.id;
      }
      this.e.store.setProp('WORK_UNIFIED', JSON.stringify(map));
    }
  }

  /** 一覧に載せる会話の様子 */
  summary(reqId) {
    const t = this.threads.get(reqId);
    if (!t) return null;
    const run = this.runOf(reqId);
    const ask = [...this.asks.values()].some((a) => a.request_id === reqId);
    return { ai: run ? run.ai : t.ai, state: ask ? 'ask' : run ? run.state : 'idle', started_at: run ? run.started_at : '' };
  }

  // ---------- 本人の操作 ----------
  command(action, params) {
    try {
      return { ok: true, data: this[CHAT_ACTIONS[action]](params || {}) };
    } catch (e) {
      if (e && e.code) return { ok: false, code: e.code, error: String(e.message || e), rollback: true };
      throw e;
    }
  }
  fail(code, msg) { throw this.rules.wkErr_(code, msg); }

  codeOnly(ai) { return !!this.rules.wkSeat_(ai).code_only; }
  label(ai) { return this.rules.wkSeat_(ai).label; }
  allowedAis(r) {
    const u = this.unit(r['単位id']);
    const list = u ? this.rules.wkParseAssignees_(u['担当']) : [];
    if (r['単位id'] === 'u_stock' && !list.includes('Claude')) list.push('Claude');
    return list;
  }

  /** 送信。request_id なしなら新しい会話。ai が空なら「おまかせ」（ムニンが振り分け） */
  send(p) {
    const text = String(p.text || '').trim(), ai = String(p.ai || '').trim();
    if (!text) this.fail('BODY_REQUIRED', 'メッセージを入力してください');
    if (text.length > OWNER_TEXT_MAX) this.fail('TOO_LARGE', `メッセージは${OWNER_TEXT_MAX}文字までです`);
    this.rules.wkAssertNoPiiForOwner_([text, ai]);
    if (this.rules.wkGetGlobalStop_().active) this.fail('GLOBAL_STOPPED', '全体停止中です。再開してから送ってください');
    const given = this.rules.wkUnifiedId_(String(p.request_id || '').trim());
    let id = given || this.only(p.unit_id);
    const joined = !given && !!id;

    if (!id) {
      const u = this.unit(p.unit_id);
      if (u && u['状態'] === '停止') this.fail('UNIT_STOPPED', `「${u['名前']}」は停止中です。再開してから送ってください`);
      const made = this.rules.wkSubmit({ unit_id: p.unit_id, body: text }).request;
      id = made.id;
      if (ai && ai !== made.assignee) this.rules.wkAssign({ request_id: id, assignee: ai });
      else if (ai && made.status === '振り分け待ち') this.rules.wkAssign({ request_id: id, assignee: ai });
      this.saveThread(id, { ai: ai || made.assignee, sessions: {}, allow: [] });
      const m = this.put({ request_id: id, role: 'owner', kind: 'text', who: '本人', text });
      return { request_id: id, message: m };
    }

    const r = this.request(id);
    if (!r) this.fail('REQUEST_NOT_FOUND', '会話が見つかりません');
    const u = this.unit(r['単位id']);
    if (u && u['状態'] === '停止') this.fail('UNIT_STOPPED', `「${u['名前']}」は停止中です。再開してから送ってください`);
    if (ai && !this.allowedAis(r).includes(ai)) this.fail('INVALID_ASSIGNEE', ai + ' はこの単位の担当ではありません');
    // 会話機能より前に作られた依頼は、最初の本文を会話の1通目として引き継ぐ
    const t = this.threads.get(id) || { ai: '', sessions: {}, allow: [] };
    if (!this.threads.has(id)) this.put({ request_id: id, role: 'owner', kind: 'text', who: '本人', text: r['本文'], at: r['作成'] });
    // ai が空＝おまかせ。続きの返信でも、担当は毎回ムニンが判断する（直前のAIへ自動で流さない）
    this.saveThread(id, { ...t, ai });

    const busy = !!this.runOf(id);
    const m = this.put({ request_id: id, role: 'owner', kind: 'text', who: '本人', text });
    if (busy) return { request_id: id, message: m, queued: true, joined };
    // 承認待ちの間に追記されたカードは無効にする（追記が承認の代わりになることはない）
    this.rules.wkInvalidateApprovals_(this.st().ss, id, '本人の追加メッセージ', '本人', '');
    this.handToAi(this.request(id), ai);
    return { request_id: id, message: m, joined };
  }

  handToAi(r, ai) {
    const all = this.allowedAis(r);
    if (!ai && all.length > 1) this.move(r, '振り分け待ち', 'ムニン', 'ムニンが担当AIを振り分け', '本人', '追加の指示（ムニンが振り分け）');
    else this.move(r, '作業中', ai || all[0], (ai || all[0]) + 'が返答', '本人', '追加の指示: ' + (ai || all[0]));
  }

  open(p) {
    const id = String(p.request_id || '');
    const r = this.request(id);
    if (!r) this.fail('REQUEST_NOT_FOUND', '会話が見つかりません');
    const list = this.messages(id);
    if (!this.threads.has(id)) list.unshift({ seq: 0, id: 'body', request_id: id, run_id: '', role: 'owner', kind: 'text', who: '本人', text: r['本文'], data: {}, at: r['作成'] });
    return { request_id: id, messages: list, partial: [...this.live.values()].filter((x) => x.request_id === id) };
  }

  /** 停止ボタン。この会話の実行だけを止める */
  stop(p) {
    const run = this.runOf(String(p.request_id || ''));
    if (!run) return { stopped: false };
    this.endRun(run, 'stopped', '本人が止めました');
    return { stopped: true };
  }

  answer(p) {
    const ask = this.asks.get(String(p.message_id || ''));
    if (!ask) this.fail('ALREADY_DECIDED', 'この確認は既に終わっています');
    if (!['allow', 'allow_thread', 'deny'].includes(p.decision)) this.fail('INVALID_DECISION', '許可・この会話では許可・断る のいずれかです');
    if (this.rules.wkGetGlobalStop_().active) this.fail('GLOBAL_STOPPED', '全体停止中です');
    const always = p.decision === 'allow_thread' && ask.data.signature;
    if (always) {
      const t = this.threads.get(ask.request_id);
      this.saveThread(ask.request_id, { ...t, allow: [...new Set([...t.allow, ask.data.signature])] });
    }
    this.decideAsk(ask, p.decision !== 'deny' ? 'allowed' : 'denied');
    const r = this.request(ask.request_id);
    this.rules.wkAppendEvent_(this.st().ss, r['単位id'], r.id, '本人', `操作を${p.decision === 'deny' ? '断った' : '許可'}: ` + ask.text.slice(0, 80));
    return { status: p.decision };
  }
  decideAsk(ask, status) {
    this.put({ ...ask, data: { ...ask.data, status } });
    this.tell({ type: 'answer', run_id: ask.run_id, ask_id: ask.id, allow: status === 'allowed' });
  }
  /** 確定後に常駐サーバーへ送る指示。取り消された操作の指示は送られない */
  tell(m) { this.e.run_.host.push(m); }

  // ---------- 既存の操作との接続 ----------
  after(action, params, response) {
    if (!response || !response.ok) return;
    if (action === 'wk_decide') {
      const g = this.e.store.findById('承認', String(params.approval_id || ''));
      const id = g && g['依頼id'], t = this.threads.get(id);
      if (!t) return;
      const comment = String(params.comment || '').trim();
      if (params.decision === 'revise') {
        this.put({ request_id: id, role: 'owner', kind: 'text', who: '本人', text: '修正してください' + (comment ? ': ' + comment : '') });
        const r = this.request(id);
        if (this.allowedAis(r).includes(t.ai) && r['担当'] !== t.ai) this.move(r, '作業中', t.ai, '修正依頼: ' + (comment || '内容を見直し'), '本人', '修正を ' + t.ai + ' へ戻した');
      } else this.note(id, params.decision === 'approve' ? '承認しました' : '却下しました');
    }
    if (action === 'wk_resume') {
      // 再開しただけでAIが走り出さないよう、会話は本人の次の一言を待つ
      for (const id of this.threads.keys()) {
        const r = this.request(id);
        if (r && this.purposeOf(r) && !this.runOf(id)) this.move(r, 'あなた待ち', '本人', '続けるにはメッセージを送ってください', '本人', '再開（次の指示待ち）');
      }
    }
  }

  // ---------- 実行の開始・終了 ----------
  purposeOf(r) {
    if (r['状態'] === '作業中' && r['担当']) return 'work';
    if (r['状態'] === '確認中' && r['担当'] === 'フギン') return 'verify';
    if (r['状態'] === '振り分け待ち' && r['担当'] === 'ムニン') return 'route';
    return '';
  }

  /** 止めるべき実行を止め、始められる実行を始める。1つの操作が確定するたびに呼ぶ */
  settle(agents) {
    this.unify();
    const now = this.e.now();
    for (const a of [...this.asks.values()]) if (now - this.rules.wkParseMs_(a.at) > ASK_TTL_MS) this.decideAsk(a, 'expired');
    const stopped = this.rules.wkGetGlobalStop_().active;
    for (const run of [...this.runs.values()]) {
      const r = this.request(run.request_id), u = r && this.unit(r['単位id']);
      const why = stopped ? '全体停止中です' : !r || !u ? '依頼が見つかりません' : u['状態'] === '停止' || r['状態'] === '停止' ? '停止しました'
        : r['状態'] === '完了' && run.purpose === 'work' ? '完了にしました' : '';
      if (why) this.endRun(run, 'stopped', why);
    }
    if (stopped) return;
    for (const [id, t] of this.threads) {
      if (this.runOf(id)) continue;
      const r = this.request(id), purpose = r && this.purposeOf(r);
      if (!purpose) continue;
      const u = this.unit(r['単位id']);
      if (!u || u['状態'] === '停止') continue;
      const agent = agents.find((a) => a.ai === r['担当']);
      if (agent && agent.ready) this.startRun(r, t, purpose, agents);
    }
  }

  // ---------- 常駐サーバーから起動しない席（ムニン＝掲示板、Claude・Gemini＝本人のアプリ） ----------
  via(ai) { return this.rules.wkSeat_(ai).via || ''; }

  version(reqId) { const m = this.messages(reqId).filter((x) => x.kind === 'text').at(-1); return m ? String(m.seq) : ''; }

  /** ムニンが掲示板から受け取る会話の本文 */
  boardBody(reqId) { return this.threads.has(reqId) ? transcript(this.messages(reqId).filter((m) => m.kind === 'text')) : ''; }

  /** 見張りが掲示板でムニンへ知らせる文面。長い会話は最後の発言だけを載せる */
  boardNotice(reqId) {
    const m = this.messages(reqId).filter((x) => x.role === 'owner' && x.kind === 'text').at(-1);
    return m ? m.text : '';
  }

  /** 記憶の候補が残っているという知らせ。新しい候補が出るたびと、定期点検で見つかったときに1回だけ。出したAIがまだ作業中なら、まとめるため待つ */
  memoryNotice() {
    const all = this.rules.wkReadCandidates_(this.st()).items;
    if (all.some((c) => c.request_id && this.runOf(c.request_id))) return null;
    if (all.length) {
      return {
        id: 'MEM-' + all.at(-1).id, body: `記憶の候補が${all.length}件あります。`,
        next_step: 'wk_next の memory_candidates を1件ずつ、wk_memory に candidate_id を渡して書く（見送りは reject: true と reason）。期間・担当・設定値など、後で確かめる内容は facts も付ける'
      };
    }
    // 候補が無いときだけ、定期点検の結果を知らせる（中身が前回と同じなら知らせない）
    const check = this.rules.wkReadMemoryCheck_();
    return check && check.notice ? {
      id: check.notice, body: `記憶の定期点検で、確かめたいことが${check.count}件あります。`,
      next_step: 'wk_memory_check で一覧を受け取り、1件ずつ wk_memory（書き直し・まとめる）か wk_fact（足す・閉じる）で直す'
    } : null;
  }

  /** 本人のアプリが受け取る依頼の一覧。version は「どこまで読んで答えたか」の印 */
  hasMail(ai, skip) {
    if (this.rules.wkGetGlobalStop_().active) return false;
    return [...this.threads.keys()].some((id) => this.waitingFor(id, ai) && skip[id] !== this.version(id));
  }
  waitingFor(id, ai) {
    const r = this.request(id), u = r && this.unit(r['単位id']);
    return u && u['状態'] !== '停止' && r['担当'] === ai && r['状態'] === '作業中' && !this.runOf(id) ? u : null;
  }
  inbox(ai, skip = {}) {
    if (this.rules.wkGetGlobalStop_().active) this.fail('GLOBAL_STOPPED', '全体停止中です');
    const items = [];
    for (const id of this.threads.keys()) {
      const u = this.waitingFor(id, ai);
      if (!u || skip[id] === this.version(id)) continue;
      const list = this.messages(id).filter((m) => m.kind === 'text');
      this.e.store.markReceived(id, ai, this.rules.wkNowIso_());
      items.push({
        request_id: id, unit_name: u['名前'], version: this.version(id), conversation: transcript(list),
        memories: this.rules.wkRelatedMemories_(this.st(), u.id, u['分野'], 10, (list.filter((m) => m.role === 'owner').at(-1) || {}).text).map((m) => m.line)
      });
      if (items.length >= 5) break;
    }
    return { ok: true, items };
  }

  /** 常駐サーバーを通らない席からの返答を、会話に載せて本人へ返す */
  reply(p, ai) {
    const id = String(p.request_id || '').trim(), text = String(p.text || '').trim(), r = this.request(id);
    const hit = this.rules.wkGuardPiiOrStop_(this.st(), [text, id], ai, r ? r['単位id'] : '', r ? id : '');
    if (hit) return hit;
    return this.deliver(r, id, text, ai, p.version, {});
  }

  /** 本人が、アプリの返答を画面に貼り付ける（コネクタを使えないとき） */
  paste(p) {
    const id = String(p.request_id || '').trim(), text = String(p.text || '').trim(), r = this.request(id), ai = r ? r['担当'] : '';
    this.rules.wkAssertNoPiiForOwner_([text]);
    if (r && this.via(ai) !== 'app') this.fail('INVALID_STATE', '貼り付けられるのは、アプリが答える席の返答だけです');
    return this.deliver(r, id, text, ai, p.version, { pasted: true });
  }

  deliver(r, id, text, ai, version, data) {
    if (this.rules.wkGetGlobalStop_().active) this.fail('GLOBAL_STOPPED', '全体停止中です');
    if (!r || !this.threads.has(id)) this.fail('REQUEST_NOT_FOUND', '会話が見つかりません');
    if (!text) this.fail('BODY_REQUIRED', '返答が空です');
    if (text.length > TEXT_MAX) this.fail('TOO_LARGE', `返答は${TEXT_MAX}文字までです`);
    const u = this.unit(r['単位id']);
    if (!u || u['状態'] === '停止') this.fail('UNIT_STOPPED', '単位が停止中です');
    if (r['担当'] !== ai || r['状態'] !== '作業中' || this.runOf(id)) this.fail('INVALID_STATE', 'この依頼は、返答待ちではありません');
    if (String(version || '') !== this.version(id)) this.fail('NEW_MESSAGE', '会話が進んでいます。もう一度読んでから答えてください');
    this.put({ request_id: id, role: 'ai', kind: 'text', who: ai, text, data });
    this.move(r, 'あなた待ち', '本人', '返答を確認', ai, data.pasted ? '返答を本人が貼り付けた' : '返答した');
    return { ok: true, request_id: id, status: 'あなた待ち' };
  }

  startRun(r, t, purpose, agents) {
    const ai = r['担当'];
    // 2回開始の停止基準は、ここでも gas/ の wk_next がそのまま判定する
    const got = this.rules.gas_wkNext({ request_id: r.id, start: purpose === 'work' }, ai);
    const item = (got.items || [])[0];
    if (!item) return;
    const all = this.messages(r.id).filter((m) => m.kind === 'text' || m.kind === 'note');
    const seen = t.sessions[ai] ? t.sessions[ai].seen : 0;
    const gate = purpose === 'work' ? this.approvedDeploy(r.id) : null;
    const task = purpose === 'verify' ? '次の会話の成果を検証し、必ず work_verify で合否を記録してください。合格は pass: true、不合格は pass: false と理由です。'
      : purpose === 'route' ? this.routeTask(r, agents)
      : gate ? '本番反映が承認されました。次の内容を一字一句そのまま1回だけ実行し、結果を報告してください。\n\n' + gate.content : '';
    const fresh = all.filter((m) => m.seq > seen);
    const last = fresh.at(-1);
    const only = seen && !task && fresh.length === 1 && last.role === 'owner';
    const run = {
      id: newId('run'), request_id: r.id, ai, purpose, state: 'sent', seen_seq: all.length ? all.at(-1).seq : 0, last_n: 0, started_at: this.rules.wkNowIso_(), ended_at: ''
    };
    run.command = JSON.stringify({
      id: run.id, request_id: r.id, ai, purpose, unit_id: r['単位id'],
      system: this.instructions(r, item, purpose),
      prompt: only ? last.text : [task, transcript(fresh)].filter(Boolean).join('\n\n'),
      full: [task, transcript(all)].filter(Boolean).join('\n\n'),
      session: purpose === 'work' && t.sessions[ai] ? t.sessions[ai].id : '',
      gate
    });
    this.db.run('INSERT INTO runs (id, request_id, ai, purpose, state, seen_seq, last_n, started_at, ended_at, command) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      run.id, run.request_id, run.ai, run.purpose, run.state, run.seen_seq, 0, run.started_at, '', run.command);
    this.runs.set(run.id, run);
    this.e.store.markReceived(r.id, ai, run.started_at);
    this.tell({ type: 'run', run: JSON.parse(run.command) });
  }

  routeTask(r, agents) {
    const usable = (ai) => this.via(ai) === 'app' || agents.some((x) => x.ai === ai && x.ready);
    const list = this.allowedAis(r).map((a) => `${a}（${this.rules.wkSeat_(a).role}${usable(a) ? '' : '。今は使えない'}）`).join('、');
    return `次の依頼の担当AIを1人選び、必ず work_route で記録してください。依頼には答えないでください。候補: ${list}\nassignee には括弧の前の名前だけを書く。コードを作る・直す依頼は、コード制作専用の担当を code: true を付けて選ぶ。調査・文案・相談は、コード制作専用ではない担当を選ぶ。`;
  }

  approvedDeploy(reqId) {
    const g = this.e.store.readRows('承認').filter((x) => x['依頼id'] === reqId && x['種類'] === 'deploy' && x['状態'] === '承認済み' && !x['使用時刻']).at(-1);
    const m = g && this.messages(reqId).find((x) => x.kind === 'gate' && x.data.approval_id === g.id);
    return m ? { approval_id: g.id, content: m.text } : null;
  }

  instructions(r, item, purpose) {
    return [
      `あなたは「${r['担当']}」です。作業層という画面で、本人と直接会話しています。作業の対象は「${item.unit_name}」です。日本語で、結論から短く答えてください。`,
      '守ること:',
      '- 本番反映・削除・外部送信・購入は、自分で実行する前に必ず work_gate で承認カードを出し、そこで返答を終える。本番反映の content には、承認後に実行するコマンドを1行でそのまま書く。',
      '- 削除・外部送信・購入は、承認後も本人が実行する。あなたは実行しない。',
      '- 個人情報（氏名・住所・電話番号・メールアドレスなど）と鍵・パスワードを、返答・コマンド・カードに書かない。検知されると全体が停止する。',
      '- 操作を断られたら、言い換えて再実行せず、理由を尋ねるか別の案を出す。',
      purpose === 'work' ? '- 検証を求められたときだけ work_report で成果を提出する。普段の返答では使わない。' : '',
      this.codeOnly(r['担当']) ? '- あなたはコード制作専用です。コードを作る・直す・試す作業だけを行う。調査・文案・相談には答えず、「担当をおまかせかGemini／Claudeにして送ってください」とだけ返す。' : this.rules.wkSeat_(r['担当']).role ? '- あなたの役割: ' + this.rules.wkSeat_(r['担当']).role + '。' : '',
      this.rules.wkSeat_(r['担当']).as_is ? '- コードを作る・直す依頼は引き受けない。担当を「おまかせ」かコード制作の担当に変えて送るよう案内する。' : '',
      item.memories && item.memories.length ? '関連する記憶（1行の索引）。使うときは work_recall で本文を開く。開いたものだけが「使った記憶」として記録される:\n' + item.memories.join('\n') : '',
      purpose === 'work' ? '- 過去に決めたこと・期日・担当を前提にするときは、work_search で今も有効かを確かめる。【終了】と付いた事実は、いまのこととして書かない。' : '',
      purpose === 'work' ? '- 次の作業でも役立つ決まり・事実・失敗の教訓が分かったときだけ、work_remember で記憶の候補を出す。設定値・期日・担当のように後で変わるものは facts も付ける。記憶に書くかどうかはムニンが決める。' : ''
    ].filter(Boolean).join('\n');
  }

  endRun(run, state, note) {
    if (!this.runs.has(run.id)) return;
    this.runs.delete(run.id);
    this.db.run('UPDATE runs SET state = ?, ended_at = ?, command = ? WHERE id = ?', state, this.rules.wkNowIso_(), '', run.id);
    for (const k of [...this.live.keys()]) if (k.startsWith(run.id + '/')) this.live.delete(k);
    for (const a of [...this.asks.values()]) if (a.run_id === run.id) this.put({ ...a, data: { ...a.data, status: 'expired' } });
    this.note(run.request_id, note || '', { end: state, run_id: run.id, started_at: run.started_at });
    if (state === 'stopped' || state === 'lost') this.tell({ type: 'stop', run_id: run.id });

    const r = this.request(run.request_id), t = this.threads.get(run.request_id);
    if (!r || !t || this.purposeOf(r) !== run.purpose || r['担当'] !== run.ai) return; // 承認待ち・検証待ちなどへ移っている
    const waiting = this.messages(run.request_id, run.seen_seq).some((m) => m.role === 'owner');
    if (waiting && state === 'done') { this.handToAi(r, t.ai); return; }
    const next = { done: '返答を確認', error: 'エラーで止まりました。続けるにはメッセージを送ってください', lost: '中断しました。続けるにはメッセージを送ってください', stopped: '止めました。続けるにはメッセージを送ってください' }[state];
    this.move(r, 'あなた待ち', '本人', next, run.ai, state === 'done' ? '返答した' : '実行終了（' + (note || state) + '）');
  }

  // ---------- 常駐サーバーから ----------
  /** つながった直後のすり合わせ。live = 常駐サーバーがいま抱えている実行 */
  sync(live) {
    for (const run of [...this.runs.values()]) {
      if (live.includes(run.id)) continue;
      if (run.state === 'sent') this.tell({ type: 'run', run: JSON.parse(run.command) });
      else this.endRun(run, 'lost', '常駐サーバーが再起動したため中断しました');
    }
    for (const id of live) if (!this.runs.has(id)) this.tell({ type: 'stop', run_id: id });
  }

  /** 個人情報なら gas/ の規則どおり即時に全体停止する。本文は保存しない */
  guard(run, texts) {
    const r = this.request(run.request_id);
    const hit = this.rules.wkGuardPiiOrStop_(this.st(), texts, run.ai, r ? r['単位id'] : '', run.request_id);
    if (hit) this.note(run.request_id, `個人情報（${hit.pii_type}）を検知したため、内容を保存せずに全体を停止しました`, { stop: true });
    return hit;
  }

  event(runId, n, ev) {
    const run = this.runs.get(runId);
    if (!run || n <= Number(run.last_n)) return;
    run.last_n = n;
    if (run.state === 'sent') run.state = 'running';
    this.db.run('UPDATE runs SET last_n = ?, state = ? WHERE id = ?', n, run.state, run.id);
    const base = { request_id: run.request_id, run_id: run.id, who: run.ai, role: 'ai' };
    const mid = run.id + '/' + String(ev.item || '').slice(0, 80);
    if (ev.kind === 'text') {
      this.live.delete(mid);
      if (!String(ev.text || '').trim() || this.guard(run, [ev.text])) return;
      this.put({ ...base, id: mid, kind: 'text', text: ev.text });
    } else if (ev.kind === 'step') {
      const title = String(ev.title || '').slice(0, 400);
      if (this.guard(run, [title])) return;
      this.put({ ...base, id: mid, kind: 'step', text: title, data: { type: String(ev.type || '').slice(0, 20), status: ev.status === 'failed' ? 'failed' : ev.status === 'done' ? 'done' : 'running' } });
    } else if (ev.kind === 'session') {
      const t = this.threads.get(run.request_id);
      if (run.purpose === 'work') this.saveThread(run.request_id, { ...t, sessions: { ...t.sessions, [run.ai]: { id: String(ev.id || '').slice(0, 200), seen: run.seen_seq } } });
    } else if (ev.kind === 'ask') {
      const detail = String(ev.detail || '').slice(0, 4000);
      const signature = String(ev.signature || '').slice(0, 200);
      if (this.guard(run, [ev.title, detail, signature])) return;
      const ask = this.put({ ...base, id: mid, kind: 'ask', text: detail, data: { title: String(ev.title || '').slice(0, 100), signature, status: 'pending' } });
      // 承認待ちなどで手番が移った後は、追加の操作をさせない
      const r = this.request(run.request_id);
      if (this.purposeOf(r) !== run.purpose || r['担当'] !== run.ai) this.decideAsk(ask, 'denied');
      else if (signature && this.threads.get(run.request_id).allow.includes(signature)) this.decideAsk(ask, 'allowed');
    } else if (ev.kind === 'ended') {
      const err = String(ev.error || '').slice(0, 500);
      const state = ['done', 'error', 'stopped'].includes(ev.state) ? ev.state : 'error';
      if (state === 'done') {
        const t = this.threads.get(run.request_id), s = t.sessions[run.ai];
        const last = this.messages(run.request_id, run.seen_seq).filter((m) => m.run_id === run.id).at(-1);
        // 実行中に届いた追記より後ろは「まだ見せていない」扱いにする
        const unread = this.messages(run.request_id, run.seen_seq).find((m) => m.role === 'owner');
        if (s && last) this.saveThread(run.request_id, { ...t, sessions: { ...t.sessions, [run.ai]: { ...s, seen: unread ? unread.seq - 1 : last.seq } } });
      }
      this.endRun(run, state, err && this.rules.wkDetectPii_(err) ? 'エラーで止まりました（詳細は個人情報を含むため非表示）' : err);
    }
  }

  /** 書きかけの返答。区切りの悪い末尾の英数字は伏せ、番号などが途中まで見えることを防ぐ */
  partial(runId, item, text) {
    const run = this.runs.get(runId);
    if (!run) return null;
    const cut = String(text || '').slice(0, TEXT_MAX).replace(/[0-9０-９A-Za-z@._+\-‐－ー\s]{1,80}$/, '');
    if (this.rules.wkDetectPii_(cut)) return { pii: true, run, text: cut };
    const p = { id: run.id + '/' + String(item || '').slice(0, 80), request_id: run.request_id, run_id: run.id, who: run.ai, text: cut };
    this.live.set(p.id, p);
    return { message: p };
  }

  /** AIが使う道具。担当名と依頼idは実行から決め、AIの申告は使わない */
  tool(runId, name, params) {
    const run = this.runs.get(runId);
    if (!run) return { ok: false, code: 'RUN_ENDED', error: 'この実行は終わっています' };
    const action = Object.hasOwn(TOOLS, name) ? TOOLS[name] : '';
    if (!action) return { ok: false, code: 'UNKNOWN_ACTION', error: '使えない道具です' };
    const p = { ...(params && typeof params === 'object' && !Array.isArray(params) ? params : {}), request_id: run.request_id };
    delete p.peek;
    let res;
    try {
      const data = this.rules.wkDispatchAi_(action, p, run.ai);
      res = data && data.ok === false ? data : { ok: true, data };
    } catch (e) {
      res = { ok: false, code: (e && e.code) || 'ERROR', error: String((e && e.message) || e) };
    }
    if (!res.ok) {
      this.rules.wkAuditAiReject_(run.ai, action, p, res.code || 'REJECTED');
      if (res.code === 'PII_DETECTED') this.note(run.request_id, `個人情報（${res.pii_type}）を検知したため、全体を停止しました`, { stop: true });
      return res;
    }
    this.record(action, p, res.data, run.ai, run.id);
    return res;
  }

  /** AIの操作を会話に載せる。常駐サーバーのAIにも、掲示板やアプリから操作するAIにも使う */
  record(action, p, data, ai, runId) {
    const id = String(p.request_id || ''), t = this.threads.get(id), base = { request_id: id, run_id: runId };
    if (!t) return;
    if (action === 'wk_recall') this.put({ ...base, role: 'ai', kind: 'step', who: ai, text: '記憶を参照: ' + data.memories.map((m) => m.id + ' ' + m.summary).join(' ／ ').slice(0, 380), data: { type: 'memory', status: 'done' } });
    if (action === 'wk_propose' && data.accepted) this.note(id, `${this.label(ai)}が記憶の候補を出しました: ${String(p.summary).slice(0, 120)}`);
    if (action === 'wk_gate') this.put({ ...base, role: 'ai', kind: 'gate', who: ai, text: String(p.content || p.what_changes || ''), data: { approval_id: data.approval_id } });
    if (action === 'wk_report') {
      if (!runId) this.put({ ...base, role: 'ai', kind: 'text', who: ai, text: String(p.result || p.body || '') });
      this.put({ ...base, role: 'ai', kind: 'note', who: ai, text: 'フギンの検証へ提出しました' });
    }
    if (action === 'wk_route') { this.saveThread(id, { ...t, ai: data.assignee }); this.note(id, `ムニンが ${this.label(data.assignee)} に振り分けました${this.codeOnly(data.assignee) ? '（コード制作）' : ''}`); }
    if (action === 'wk_verify') this.note(id, (p.pass === true ? '検証に合格しました' : '検証は不合格でした') + (p.reason ? ': ' + String(p.reason).slice(0, 300) : ''));
  }

  nextWakes() { return [...this.asks.values()].map((a) => this.rules.wkParseMs_(a.at) + ASK_TTL_MS + 1000); }

  /** 見張り（本人への通知）用: 操作の許可待ち */
  pendingAsks() { return [...this.asks.values()].map((a) => ({ id: a.id, title: a.data.title, target: a.text })); }
  hostActor() { return HOST; }
}

/** 進んでいる依頼のうち一番新しいもの。無ければ、完了したうち一番新しいもの */
function newest(rows) {
  const open = rows.filter((r) => r['状態'] !== '完了');
  return (open.length ? open : rows).reduce((a, b) => (String(b['作成']) >= String(a['作成']) ? b : a));
}

function toMessage(m) {
  return { seq: Number(m.seq), id: m.id, request_id: m.request_id, run_id: m.run_id, role: m.role, kind: m.kind, who: m.who, text: m.text, data: JSON.parse(m.data), at: m.at };
}

function transcript(list) {
  const lines = list.filter((m) => m.text).map((m) => `【${m.role === 'owner' ? '本人' : m.who || '作業層'}】\n${m.text}`);
  let out = lines.join('\n\n');
  if (out.length > HANDOFF_MAX) out = '（古い部分は省略）\n' + out.slice(-HANDOFF_MAX);
  return out;
}
