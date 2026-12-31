// アプリの待機（MCP Tasks）。Claudeアプリが work_wait を呼ぶと、依頼が届くまで「作業中」のタスクとして待たせる。
// 待っている間はモデルが動かず、アプリ側がときどき状態を確かめに来るだけ。席ごとに待機は1つで、新しい待機が古い待機を引き継ぐ。
import { randomUUID } from 'node:crypto';

const SEEN_MS = 90000;     // 最後の確認からこの間は「待機中」とみなす（アプリの確認は最長30秒おき）
const TAKEN_MS = 180000;   // 受け取ってからこの間は「考え中」と見せる。過ぎたら、手で開くカードも出す
const ROUNDS = 30;         // 1つの会話で受け取る上限。長い会話ほど使用量が増えるため、ここで区切る
const CHAIN_MS = 30 * 60000;
const POLL_MS = 2000;

export class Waits {
  /** mail(ai, skip) = 届いている依頼を受け取る（受け取り済みは skip）。無ければ空 */
  constructor(db, now, mail) {
    Object.assign(this, { db, now, mail });
    db.run('CREATE TABLE IF NOT EXISTS app_waits (ai TEXT PRIMARY KEY, task TEXT NOT NULL, state TEXT NOT NULL, created INTEGER NOT NULL, seen INTEGER NOT NULL, rounds INTEGER NOT NULL, given TEXT NOT NULL, result TEXT NOT NULL)');
  }
  row(ai) { const r = this.db.all('SELECT * FROM app_waits WHERE ai = ?', ai)[0]; return r ? { ...r, given: JSON.parse(r.given), result: r.result ? JSON.parse(r.result) : null } : null; }
  save(ai, r) {
    this.db.run('INSERT OR REPLACE INTO app_waits (ai, task, state, created, seen, rounds, given, result) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ai, r.task, r.state, r.created, r.seen, r.rounds, JSON.stringify(r.given), r.result ? JSON.stringify(r.result) : '');
  }
  take(ai, r) {
    const items = this.mail(ai, r.given);
    if (!items.length) return false;
    // 渡した依頼を覚えておく。答えずに待機へ戻っても、同じ依頼を渡し続けて使用量を減らさない
    const given = { ...r.given, ...Object.fromEntries(items.map((i) => [i.request_id, i.version])) };
    this.save(ai, { ...r, state: 'taken', seen: this.now(), rounds: r.rounds + 1, given: Object.fromEntries(Object.entries(given).slice(-50)), result: items });
    return true;
  }
  view(r) {
    const iso = (t) => new Date(t).toISOString();
    return { taskId: r.task, status: r.state === 'waiting' ? 'working' : r.state === 'cancelled' ? 'cancelled' : 'completed', createdAt: iso(r.created), lastUpdatedAt: iso(r.seen), items: r.state === 'taken' ? r.result : null };
  }

  start(ai, canTask) {
    const now = this.now(), old = this.row(ai);
    const chain = old && now - old.seen < CHAIN_MS && old.state !== 'cancelled';
    if (chain && old.rounds >= ROUNDS) { this.save(ai, { ...old, state: 'cancelled', rounds: 0, result: null, seen: now }); return { finish: 'long' }; }
    const r = { task: 'wait-' + randomUUID(), state: 'waiting', created: now, seen: now, rounds: chain ? old.rounds : 0, given: old ? old.given : {}, result: null };
    this.save(ai, r);
    if (this.take(ai, r)) return { items: this.row(ai).result };
    if (canTask) return { task: this.view(r) };
    this.save(ai, { ...r, state: 'cancelled' });
    return { finish: 'unsupported' };
  }
  /** @returns {{task?: object, seen?: boolean}} seen = 在席の表示を更新するとき */
  get(ai, id) {
    if (!/^wait-[0-9a-f-]{36}$/.test(id)) return {};
    const r = this.row(ai), now = this.now();
    if (!r || r.task !== id) return { task: { ...this.view({ task: id, state: 'gone', created: now, seen: now }), gone: true } };
    if (r.state === 'waiting') {
      if (this.take(ai, r)) return { task: this.view(this.row(ai)), seen: true };
      if (now - r.seen > 20000) { this.save(ai, { ...r, seen: now }); return { task: this.view({ ...r, seen: now }), seen: true }; }
    }
    return { task: this.view(r) };
  }
  cancel(ai, id) { const r = this.row(ai); if (r && r.task === id && r.state === 'waiting') this.save(ai, { ...r, state: 'cancelled', seen: this.now() }); }

  /** 画面に見せる在席 */
  presence(ai) {
    const r = this.row(ai);
    if (!r || r.state === 'cancelled') return null;
    const left = r.seen + (r.state === 'waiting' ? SEEN_MS : TAKEN_MS) - this.now();
    return left > 0 ? { state: r.state, left_ms: left, given: r.given } : null;
  }
}
export const WAIT_POLL_MS = POLL_MS;
