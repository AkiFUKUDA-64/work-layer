// Cloudflare版エンジンの追加試験（受領・差分・進捗・取り消し・移行・GASとの照合と書き戻し）。すべて架空データ。
// 実行: node tests/worker_engine_test.js
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { makeWorkHarness, gasHarness, KEYS, OWNER_KEY } = require('./worker_harness');

let pass = 0;
const check = (name, fn) => { fn(); pass++; console.log('[PASS] ' + name); };
const cmd = (h, action, params, id, ai) => h.execute({ action, params, command_id: id, ...(ai ? { wkey: KEYS[ai], ai } : { key: OWNER_KEY }) });

/** 承認待ち・承認済み・使用済み・停止・記憶・数式風の本文を含む台帳を作る（GAS/Workerどちらの試験台でも可） */
function seed(h) {
  h.ctx.wkInit();
  h.ai('ムニン', 'wk_memory', { unit_id: 'u_lms', summary: '同期は60分周期', body: '架空の本文\n2行目', facts: [{ subject: 'u_lms', predicate: '決まり', topic: '間隔', object: '60分', valid_from: '2026-12-01' }] });
  const mk = (unit, body) => h.owner('wk_submit', { unit_id: unit, body }).data.request.id;
  const gate = (rid, kind, target) => h.ai('フギン', 'wk_gate', { request_id: rid, kind, target, what_changes: '変更', audit_result: '監査OK', rollback: 'revert', content: 'c-' + target }).data;
  const a = mk('u_lms', '=1+1 で始まる架空の依頼'), b = mk('u_materials', '【架空】削除の承認済み'), c = mk('u_textbook', '【架空】報告まで');
  mk('u_work_layer', '- 箇条書き風の架空の依頼');
  const ga = gate(a, 'deploy', '=target'), gb = gate(b, 'delete', '架空ファイル');
  h.owner('wk_decide', { approval_id: gb.approval_id, decision: 'approve', hash: gb.hash });
  h.ai('フギン', 'wk_next', { request_id: c, start: true });
  h.ai('フギン', 'wk_report', { request_id: c, result: '架空の結果', used_memory_ids: ['M001'] });
  h.owner('wk_stop', { scope: 'unit', unit_id: 'u_meal', reason: '架空の停止' });
  return { a, b, c, ga, gb };
}

check('同じ command_id の再送は二重登録せず、最初の受領結果を返す（内容違いは拒否・別人の受領は見えない）', () => {
  const h = makeWorkHarness();
  const p = { unit_id: 'u_lms', body: '【架空】再送試験' };
  const r1 = cmd(h, 'wk_submit', p, 'cmd-00000001').response;
  const r2 = cmd(h, 'wk_submit', p, 'cmd-00000001').response;
  assert.strictEqual(r2.replayed, true);
  assert.strictEqual(r2.data.request.id, r1.data.request.id);
  assert.strictEqual(h.rows('依頼').length, 1);
  assert.strictEqual(cmd(h, 'wk_submit', { ...p, body: '別' }, 'cmd-00000001').response.code, 'COMMAND_ID_REUSED');
  assert.strictEqual(h.execute({ action: 'wk_submit', params: p, command_id: 'cmd-00000001', key: 'f'.repeat(96) }).response, null);
});

check('AIの作業開始を通信都合で再送しても「2回開始」の誤停止にならず、本当の2回目では停止する', () => {
  const h = makeWorkHarness();
  const id = h.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】開始再送' }).data.request.id;
  cmd(h, 'wk_next', { request_id: id, start: true }, 'start-000001', 'フギン');
  assert.strictEqual(cmd(h, 'wk_next', { request_id: id, start: true }, 'start-000001', 'フギン').response.data.items.length, 1);
  assert.strictEqual(h.rows('単位').find((u) => u.id === 'u_lms')['状態'], '稼働');
  cmd(h, 'wk_next', { request_id: id, start: true }, 'start-000002', 'フギン');
  assert.strictEqual(h.rows('単位').find((u) => u.id === 'u_lms')['状態'], '停止');
});

check('書込ごとに差分が1通でき、適用すると全体像と一致する（送信・受取・振り分け・承認・停止・再開）', () => {
  const h = makeWorkHarness();
  h.ctx.wkInit();
  const mine = JSON.parse(JSON.stringify(h.engine.snapshot().home));
  let lastSeq = mine.stream_seq, frames = 0;
  const apply = (f) => {
    if (!f) return;
    frames++;
    assert.ok(f.seq >= lastSeq); lastSeq = f.seq;
    for (const k of ['global_stop', 'pending_gates', 'approved_waiting_done', 'pending_approvals_count']) mine[k] = f.home[k];
    for (const k of ['requests', 'units']) for (const x of f.home[k]) { const i = mine[k].findIndex((y) => y.id === x.id); if (i < 0) mine[k].push(x); else mine[k][i] = x; }
  };
  const step = (action, params, ai) => { const r = cmd(h, action, params, undefined, ai); assert.ok(r.response.ok, JSON.stringify(r.response)); apply(r.frame); return r; };
  const rid = step('wk_submit', { unit_id: 'u_ikkatsu', body: '【架空】差分' }).response.data.request.id;
  assert.ok(step('wk_next', {}, 'ムニン').frame.events.some((e) => e.type === 'ai.received' && e.actor === 'ムニン'));
  assert.strictEqual(step('wk_next', {}, 'ムニン').frame, null, '2回目の一覧取得は変化なし');
  step('wk_route', { request_id: rid, assignee: 'フギン' }, 'ムニン');
  const before = h.rows('依頼')[0]['更新'];
  h.advanceMin(5);
  const pr = step('wk_progress', { request_id: rid, text: 'いま差分を確認中' }, 'フギン');
  assert.strictEqual(pr.frame.events[0].type, 'progress');
  assert.strictEqual(h.rows('依頼')[0]['更新'], before, '進捗報告で停滞・30分超の判定を延ばさない');
  const g = step('wk_gate', { request_id: rid, kind: 'deploy', target: 't', what_changes: 'c', audit_result: 'a', rollback: 'r', content: 'x' }, 'フギン').response.data;
  step('wk_decide', { approval_id: g.approval_id, decision: 'approve', hash: g.hash });
  step('wk_stop', { scope: 'global', reason: '架空' });
  step('wk_resume', { scope: 'global' });
  assert.ok(frames >= 8);
  const real = JSON.parse(JSON.stringify(h.engine.snapshot().home));
  const norm = (o) => { const { checked_at, stream_seq, ...x } = o; x.requests = [...x.requests].sort((p, q) => p.id.localeCompare(q.id)); return x; };
  assert.deepStrictEqual(norm(mine), norm(real));
});

check('wk_progress も担当・停止・個人情報の基準に従う', () => {
  const h = makeWorkHarness();
  const id = h.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】進捗の権限' }).data.request.id;
  assert.strictEqual(h.ai('ムニン', 'wk_progress', { request_id: id, text: 'x' }).code, 'FORBIDDEN_ASSIGNEE');
  assert.strictEqual(h.owner('wk_progress', { request_id: id, text: 'x' }).code, 'AI_KEY_REQUIRED');
  assert.strictEqual(h.ai('フギン', 'wk_progress', { request_id: id, text: '連絡先 090-1234-5678' }).code, 'PII_DETECTED');
  assert.strictEqual(h.owner('wk_home').data.global_stop.active, true);
  assert.ok(!h.engine.db.all('SELECT * FROM stream').some((r) => r.data.includes('090-1234')));
  assert.strictEqual(h.ai('フギン', 'wk_progress', { request_id: id, text: 'x' }).code, 'GLOBAL_STOPPED');
});

check('想定外の失敗は途中書込を残さず取り消し、以後も動く。業務上の拒否（期限切れ）は記録を残す', () => {
  const h = makeWorkHarness();
  h.ctx.wkInit();
  h.engine.snapshot();
  const n = h.rows('出来事').length;
  const run = h.engine.db.run;
  h.engine.db.run = (q, ...p) => { if (/INSERT INTO files|INTO events/.test(q)) throw new Error('模擬の書込失敗'); return run(q, ...p); };
  h.engine.P.console = { error() {} };
  const r = cmd(h, 'wk_submit', { unit_id: 'u_lms', body: '【架空】途中失敗' }, 'fail-000001');
  h.engine.db.run = run;
  assert.strictEqual(r.response.code, 'ERROR');
  assert.strictEqual(r.frame, null);
  assert.strictEqual(h.rows('依頼').length, 0);
  assert.strictEqual(h.rows('出来事').length, n);
  assert.strictEqual(cmd(h, 'wk_submit', { unit_id: 'u_lms', body: '【架空】途中失敗' }, 'fail-000001').response.ok, true, '同じIDで送り直せる');
  const s = seedGate(h);
  h.advanceMin(25 * 60);
  assert.strictEqual(h.owner('wk_decide', { approval_id: s.approval_id, decision: 'approve', hash: s.hash }).code, 'EXPIRED');
  assert.strictEqual(h.rows('承認')[0]['状態'], '期限切れ');
});
function seedGate(h) {
  const id = h.rows('依頼')[0].id;
  return h.ai('フギン', 'wk_gate', { request_id: id, kind: 'send', target: 't', what_changes: 'c', audit_result: 'a', rollback: 'r' }).data;
}

check('30分超の振り分け待ち・承認期限切れは、誰も画面を開かなくても予約起動で判定する', () => {
  const h = makeWorkHarness();
  h.owner('wk_submit', { unit_id: 'u_work_layer', body: '【架空】放置' });
  assert.strictEqual(h.engine.nextWakeMs() - h.engine.now(), 30 * 60000 + 1000);
  h.advanceMin(31);
  h.engine.tick();
  assert.strictEqual(h.engine.dueOutbox().filter((m) => m.payload.includes('30分超')).length, 1);
  h.engine.tick();
  assert.strictEqual(h.engine.dueOutbox().length, 0, '同じ通知を繰り返さない');
  h.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】期限' });
  h.engine.db.all('SELECT 1');
  const g = h.ai('フギン', 'wk_gate', { request_id: h.rows('依頼')[1].id, kind: 'send', target: 't', what_changes: 'c', audit_result: 'a', rollback: 'r' }).data;
  h.advanceMin(24 * 60 + 1);
  const f = h.engine.tick().frame;
  assert.strictEqual(f.home.pending_gates.find((x) => x.id === g.approval_id).expired, true);
});

check('通知は確定と同時に予約され、失敗時は再送・上限で打ち切り。URLは台帳に残らない', () => {
  const h = makeWorkHarness();
  h.engine.execute({ action: 'wk_stop', key: OWNER_KEY, params: { scope: 'global', reason: '架空' } });
  for (let i = 0; i < 5; i++) {
    const due = h.engine.dueOutbox();
    assert.strictEqual(due.length, 1, '試行 ' + (i + 1));
    assert.strictEqual(h.engine.dueOutbox().length, 0, '送信中に二重取得しない');
    h.engine.settleOutbox(due[0], false);
    h.advanceMin(60);
  }
  assert.strictEqual(h.engine.db.all('SELECT * FROM outbox').length, 0);
  assert.ok(!JSON.stringify(h.engine.db.all('SELECT * FROM props')).includes('discord'));
});

check('秘密値は台帳へ保存できない', () => {
  const h = makeWorkHarness();
  assert.throws(() => h.strictProperties().setProperty('WORK_KEY_MUNIN', 'x'), /保存できません/);
  assert.throws(() => h.strictProperties().setProperty('KANRI_BRIDGE_KEY', 'x'), /保存できません/);
});

check('GAS版とWorker版で同じ操作をすると、画面データが一致する', () => {
  const g = gasHarness()('2026-12-31T10:00:00+09:00'), w = makeWorkHarness('2026-12-31T10:00:00+09:00');
  seed(g); seed(w);
  // 番号・指紋は毎回変わるので伏せる。Drive のURLと、Worker版で増えた項目は比較から除く
  const norm = (o) => JSON.parse(JSON.stringify(o, (k, v) => (['progress_url', 'last_event', 'ai_received', 'stream_seq', 'single', 'hash', 'recorded_at'].includes(k) ? undefined : v))
    .replace(/(REQ|APR)-\d+-[0-9A-F]+/g, '$1').replace(/"'(=|-)/g, '"$1'));
  // 同時刻のものは元の並び順のまま比較する
  for (const [a, p] of [['wk_home'], ['wk_unit', { unit_id: 'u_lms' }], ['wk_unit', { unit_id: 'u_textbook' }], ['wk_records'], ['wk_graph']]) {
    assert.deepStrictEqual(norm(w.owner(a, p).data), norm(g.owner(a, p).data), a);
  }
});

check('記憶の定期点検: 7日おきに1回だけ調べ、見つかったときだけ見張りへ知らせる。候補があれば候補を先に知らせる', () => {
  const h = makeWorkHarness('2026-12-20T12:00:00+09:00');
  h.ctx.wkInit();
  const notices = () => h.engine.watchView().requests.filter((r) => /^MEM-/.test(r.id)), due = () => h.engine.nextWakeMs();
  assert.strictEqual(due(), null, '記憶が無い間は予約しない');
  h.ai('ムニン', 'wk_memory', { unit_id: 'u_lms', summary: '事実の無い記憶' });
  assert.strictEqual(due(), Date.parse('2026-12-21T04:30:00+09:00'));
  h.engine.tick(); assert.deepStrictEqual(notices(), []);
  h.advanceMin(16.5 * 60); h.engine.tick();
  assert.strictEqual(notices()[0].id, 'MEM-K20261221');
  assert.ok(/wk_memory_check/.test(notices()[0].next_step) && notices()[0].assignee === 'ムニン');
  assert.strictEqual(due(), Date.parse('2026-12-28T04:30:00+09:00'));
  const note = { action: 'watch_note', wkey: h.engine.env.WORK_KEY_WATCH, params: { id: 'MEM-K20261221' } };
  if (note.wkey) { h.engine.watchNote(note); assert.strictEqual(notices()[0].noted, true); }
  h.ai('フギン', 'wk_propose', { unit_id: 'u_lms', summary: '新しい候補' });
  assert.deepStrictEqual(notices().map((r) => r.id), ['MEM-C001']);
  h.ai('ムニン', 'wk_memory', { candidate_id: 'C001', reject: true });
  // 中身が同じなら、次の点検では知らせ直さない
  h.advanceMin(7 * 24 * 60); h.engine.tick(); assert.deepStrictEqual(notices(), []);
  // 直した後は、呼び直すと0件になる
  h.ai('ムニン', 'wk_fact', { subject: 'u_lms', predicate: '決まり', object: '架空', source: ['M001'] });
  assert.strictEqual(h.ai('ムニン', 'wk_memory_check', {}).data.total, 0);
  assert.strictEqual(due(), Date.parse('2027-01-04T04:30:00+09:00'));
});

check('後方互換: 前の版が書いた記憶・候補・使用記録がそのまま読め、前の版は事実の行を読み飛ばすだけで済む', () => {
  const h = makeWorkHarness('2026-12-31T12:00:00+09:00');
  h.ctx.wkInit();
  const old = { '索引.md': '# 作業層 共有記憶 索引\n\n- [M001] (u_lms/学習) 前の版の記憶 | file:M001.md | updated:2026-12-30\n', 'M001.md': '# M001: 前の版の記憶\n\n- 単位: u_lms\n- 分野: 学習\n- 更新: 2026-12-30\n\n前の版の本文\n',
    '候補.md': '# 作業層 記憶の候補（採否はムニン）\n<!-- next:2 -->\n\n- [C001] (u_lms/学習) 前の版の候補 | by:フギン | req: | target: | at:2026-12-31 | detail:"中身"\n' };
  for (const [k, v] of Object.entries(old)) h.engine.store.putFile('記憶', k, v);
  const g = h.owner('wk_graph').data;
  assert.deepStrictEqual([g.memories.map((m) => m.id), g.candidates.map((c) => c.id), g.facts, g.memories[0].past], [['M001'], ['C001'], [], '']);
  assert.strictEqual(h.owner('wk_memory_open', { id: 'M001' }).data.text, '前の版の本文');
  h.ai('フギン', 'wk_propose', { unit_id: 'u_lms', summary: '事実つき', facts: [{ subject: 'u_lms', predicate: '決まり', object: 'x' }] });
  const oldLine = /^- \[(C\d+)\] \(([^\/)]+)\/([^)]+)\) (.+?) \| by:([^|]*) \| req:(\S*) \| target:(\S*) \| at:(\d{4}-\d{2}-\d{2}) \| detail:(".*")$/;
  const saved = h.engine.store.files.get('記憶/候補.md').split('\n');
  assert.deepStrictEqual(saved.filter((l) => oldLine.test(l)).map((l) => oldLine.exec(l)[1]), ['C001', 'C002'], '前の版の読み方でも候補は2件とも読める');
});

function wire(g, w) {
  g.g.props.WORKER_API_URL = 'https://worker.example.test';
  g.g.props.WORKER_MIGRATION_KEY = 'm'.repeat(40);
  const orig = g.ctx.UrlFetchApp.fetch;
  g.ctx.UrlFetchApp.fetch = (url, o) => {
    if (!url.startsWith('https://worker.example.test/admin/')) return orig(url, o);
    assert.strictEqual(o.headers.Authorization, 'Bearer ' + 'm'.repeat(40));
    const op = url.split('/admin/')[1], body = JSON.parse(o.payload);
    const r = op === 'import' ? w.engine.importLedger(body.ledger, body.replace) : { ok: true, data: op === 'export' ? w.engine.exportLedger() : w.engine.digest() };
    return { getResponseCode: () => (r.ok ? 200 : 409), getContentText: () => JSON.stringify(r) };
  };
  g.ctx.console = { log() {} };
  // 偽シートに、書き戻しで使う操作だけ足す
  const ss = g.getSpreadsheet();
  for (const n of ['単位', '依頼', '承認', '記憶使用', '出来事']) {
    const sh = ss.getSheetByName(n), gr = sh.getRange;
    sh.getRange = (r, c, nr, nc) => Object.assign(gr(r, c, nr, nc), { clearContent() { sh._rows.splice(r - 1, nr); } });
  }
  g.g.files[ss.getId()].makeCopy = (name) => { g.copies = (g.copies || []).concat(name); };
}

check('移行: 5表・承認の証明・停止状態・記憶が件数も内容も一致し、承認待ち・承認済みがそのまま使える', () => {
  const g = gasHarness()('2026-12-31T10:00:00+09:00'), w = makeWorkHarness('2026-12-31T10:00:00+09:00');
  const s = seed(g);
  wire(g, w);
  g.ctx.wkMigrateFreeze();
  assert.strictEqual(g.owner('wk_submit', { unit_id: 'u_lms', body: 'x' }).code, 'LEDGER_MOVED');
  assert.strictEqual(g.ai('フギン', 'wk_next', {}).code, 'LEDGER_MOVED');
  assert.strictEqual(g.owner('wk_home').ok, true, '凍結中も閲覧はできる');
  const r = g.ctx.wkMigratePush();
  assert.strictEqual(r.ok, true, JSON.stringify(r.rows));
  const n = Object.fromEntries(r.rows.map((x) => [x.name, x.to]));
  assert.deepStrictEqual([n['単位'], n['依頼'], n['承認'], n['記憶使用'], n['承認の証明'], n['記憶ファイル']], [22, 4, 2, 1, 2, 3]);
  assert.deepStrictEqual(w.owner('wk_graph').data.facts.map((x) => [x.id, x.object, x.source]), [['F001', '60分', ['M001']]], '事実も記憶ファイルとして移る');
  assert.ok(n['出来事'] > 8);
  assert.ok(w.owner('wk_home').data.pending_gates.every((x) => !x.tampered));
  assert.strictEqual(w.owner('wk_decide', { approval_id: s.ga.approval_id, decision: 'approve', hash: s.ga.hash }).ok, true);
  assert.strictEqual(w.ai('フギン', 'wk_claim', { approval_id: s.ga.approval_id, content: 'c-=target' }).data.claimed, true);
  assert.strictEqual(w.owner('wk_done', { approval_id: s.gb.approval_id, request_id: s.b, hash: s.gb.hash }).ok, true);
  assert.strictEqual(w.ai('フギン', 'wk_verify', { request_id: s.c, pass: true }).data.status, '完了');
  // 使い始めた後の再取り込みは拒否
  assert.throws(() => g.ctx.wkMigratePush(), /既に書込があります/);

  // 切り戻し: 増えた分ごとスプレッドシートへ戻る
  const added = w.owner('wk_submit', { unit_id: 'u_lms', body: '=移行後に増えた架空の依頼' }).data.request.id;
  const long = w.engine.store.sheets['依頼'][1], body0 = long[2];
  long[2] = 'あ'.repeat(50000);
  assert.throws(() => g.ctx.wkMigratePullBack(), /シートは変更していません/);
  long[2] = body0;
  assert.strictEqual(g.rows('依頼').length, 4);
  const back = g.ctx.wkMigratePullBack();
  assert.strictEqual(back.ok, true, JSON.stringify(back.rows));
  assert.strictEqual(g.copies.length, 1, '書き戻し前に控えを作る');
  g.ctx.wkMigrateUnfreeze();
  assert.ok(g.rows('依頼').some((x) => x.id === added));
  assert.strictEqual(g.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】GASで再開' }).ok, true);
});

check('移行: 行の欠落・書き換え・順序違いを照合で検出し、壊れたデータは取り込まない', () => {
  const g = gasHarness()('2026-12-31T10:00:00+09:00'), w = makeWorkHarness('2026-12-31T10:00:00+09:00');
  seed(g); wire(g, w);
  g.ctx.wkMigratePush();
  const sh = g.getSpreadsheet().getSheetByName('依頼');
  const ng = () => g.ctx.wkMigrateVerify().rows.filter((r) => !r.same).map((r) => r.name);
  const keep = sh._rows[1].slice();
  sh._rows[1][2] = '書き換え'; assert.deepStrictEqual(ng(), ['依頼']); sh._rows[1] = keep;
  [sh._rows[1], sh._rows[2]] = [sh._rows[2], sh._rows[1]]; assert.deepStrictEqual(ng(), ['依頼']);
  [sh._rows[1], sh._rows[2]] = [sh._rows[2], sh._rows[1]]; assert.deepStrictEqual(ng(), []);
  sh._rows.pop(); assert.deepStrictEqual(ng(), ['依頼']);
  const bad = w.engine.exportLedger(); bad.sheets['依頼'][0].pop();
  assert.strictEqual(w.engine.importLedger(bad, true).code, 'INVALID_LEDGER');
  const evil = w.engine.exportLedger(); evil.props.WORK_SESSIONS = '{}';
  assert.strictEqual(w.engine.importLedger(evil, true).code, 'INVALID_LEDGER');
});

check('書き出しデータに秘密値・セッションが含まれない', () => {
  const g = gasHarness()('2026-12-31T10:00:00+09:00'); seed(g);
  const text = JSON.stringify(g.ctx.wkLedgerExport_(g.ctx.wkStorage_()));
  for (const k of [...Object.values(g.KEYS), g.g.props.WORK_SESSIONS, 'discord.example', 'owner@example.test']) assert.ok(!text.includes(k));
});

check('大きめの台帳（依頼2,000・出来事12,000）でも1コマンドの処理時間は短い', () => {
  const h = makeWorkHarness();
  h.ctx.wkInit();
  h.engine.tx(() => {
    for (let i = 0; i < 2000; i++) h.engine.store.append('依頼', ['REQ-' + i, i % 2 ? 'u_lms' : 'u_work_layer', '架空の依頼 ' + i, i < 1900 ? '完了' : '作業中', 'フギン', '次', '0', '0', '2026-12-31T09:00:00+09:00', '2026-12-31T09:00:00+09:00']);
    for (let i = 0; i < 12000; i++) h.engine.store.append('出来事', ['2026-12-31T09:00:00+09:00', 'u_lms', 'REQ-' + (i % 2000), 'フギン', '架空の出来事 ' + i]);
  });
  h.engine.snapshot();
  const t = [];
  for (let i = 0; i < 20; i++) { const s = performance.now(); assert.ok(cmd(h, 'wk_submit', { unit_id: 'u_lms', body: '【架空】' + i }).response.ok); t.push(performance.now() - s); }
  t.sort((a, b) => a - b);
  console.log('   1コマンド 中央値 ' + t[10].toFixed(1) + 'ms / 最大 ' + t[19].toFixed(1) + 'ms');
  assert.ok(t[10] < 150);
});

check('見張り: 専用の鍵で全体を見られ、知らせ終えた記録は状態・担当が変わると消える。状態が変わった後の記録は無効', () => {
  const h = makeWorkHarness();
  const WK = 'W'.repeat(40);
  assert.strictEqual(h.engine.isWatch(WK), false, '未登録なら入口は閉じている');
  h.env.WORK_KEY_WATCH = WK;
  const id = h.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】見張り' }).data.request.id;
  const see = () => h.engine.watchView().requests.find((r) => r.id === id);
  const note = (params, wkey = WK) => h.engine.watchNote({ wkey, params }).value;
  const now = { id, status: '作業中', assignee: 'フギン' };
  assert.deepStrictEqual([see().noted, see().status, see().assignee], [false, '作業中', 'フギン']);
  assert.strictEqual(note(now, KEYS['フギン']).code, 'INVALID_WATCH_KEY');
  assert.strictEqual(note({ ...now, status: '確認中' }).data.current, false);
  assert.strictEqual(see().noted, false);
  assert.strictEqual(note(now).data.current, true);
  assert.strictEqual(see().noted, true);
  assert.strictEqual(h.engine.snapshot().home.requests[0].ai_received, null, '届けたと言うまで考え中にしない');
  note({ ...now, delivered: true });
  assert.strictEqual(h.engine.snapshot().home.requests[0].ai_received.ai, 'フギン');
  h.ai('フギン', 'wk_next', { request_id: id, start: true });
  assert.strictEqual(see().noted, true, '作業開始だけでは知らせ直さない');
  h.ai('フギン', 'wk_report', { request_id: id, result: '架空の結果' });
  assert.deepStrictEqual([see().noted, see().status], [false, '確認中']);
  for (const a of ['wk_home', 'wk_submit', 'wk_decide', 'wk_next', 'wk_claim']) {
    const r = h.execute({ action: a, ai: '見張り', wkey: WK, params: {} }).response;
    assert.ok(!r || r.ok === false, a);
  }
});

check('AI活用カードは常に1つ: どの入口から何度送っても、AIの作業中でも、完了後でも、同じ1つに続く', () => {
  const h = makeWorkHarness();
  h.ctx.wkInit();
  const U = 'u_aitips', cards = () => h.engine.snapshot().home.requests.filter((r) => r.unit_id === U);
  const send = (p) => { const r = cmd(h, 'wk_chat_send', p).response; assert.ok(r.ok, JSON.stringify(r)); h.advanceMin(1); return r.data; };
  const a = send({ unit_id: U, text: '【架空】1通目' });
  assert.strictEqual(a.joined, undefined);
  const b = send({ unit_id: U, text: '【架空】2通目' });
  assert.deepStrictEqual([b.request_id, b.joined], [a.request_id, true]);
  const c = cmd(h, 'wk_submit', { unit_id: U, body: '【架空】以前の画面から3通目' }).response.data;
  assert.strictEqual(c.request.id, a.request_id);
  assert.ok(cmd(h, 'wk_done', { request_id: a.request_id }).response.ok);
  assert.strictEqual(cards()[0].status, '完了');
  assert.strictEqual(send({ unit_id: U, ai: 'Gemini', text: '【架空】完了後の4通目' }).request_id, a.request_id);
  assert.deepStrictEqual(cards().map((r) => [r.id, r.status, r.assignee]), [[a.request_id, '作業中', 'Gemini']]);
  h.engine.host((x) => x.settle([{ ai: 'Gemini', ready: true }]));
  assert.strictEqual(send({ unit_id: U, text: '【架空】作業中の5通目' }).queued, true);
  assert.strictEqual(cards().length, 1);
  const texts = cmd(h, 'wk_chat_open', { request_id: a.request_id }).response.data.messages.filter((m) => m.role === 'owner').map((m) => m.text.match(/(\d)通目/)[1]);
  assert.deepStrictEqual(texts, ['1', '2', '3', '4', '5']);
  assert.ok(h.engine.snapshot().home.units.find((u) => u.id === U).single);
  const x = send({ unit_id: 'u_hakosuu', text: '【架空】A' }), y = send({ unit_id: 'u_hakosuu', text: '【架空】B' });
  assert.notStrictEqual(x.request_id, y.request_id, 'ほかの単位は今までどおり');
});

check('以前に分かれたAI活用カードは、文面を欠かさず時刻順に1つへまとまり、古い番号でも続けられる', () => {
  const h = makeWorkHarness();
  h.ctx.wkInit();
  const U = 'u_aitips', single = h.engine.rules.WK_SINGLE_UNITS, keep = single.splice(0);
  const ids = [];
  ids.push(cmd(h, 'wk_submit', { unit_id: U, body: '【架空】1' }).response.data.request.id); h.advanceMin(1);
  ids.push(cmd(h, 'wk_chat_send', { unit_id: U, text: '【架空】2' }).response.data.request_id); h.advanceMin(1);
  ids.push(cmd(h, 'wk_submit', { unit_id: U, body: '【架空】3' }).response.data.request.id); h.advanceMin(1);
  cmd(h, 'wk_chat_send', { request_id: ids[1], text: '【架空】4' }); h.advanceMin(1);
  ids.push(cmd(h, 'wk_submit', { unit_id: U, body: '【架空】5' }).response.data.request.id);
  cmd(h, 'wk_assign', { request_id: ids[3], assignee: 'ムニン' });
  const other = cmd(h, 'wk_submit', { unit_id: 'u_ikkatsu', body: '【架空】別の単位' }).response.data.request.id;
  const gate = h.ai('ムニン', 'wk_gate', { request_id: ids[0], kind: 'send', target: 't', what_changes: 'c', audit_result: 'a', rollback: 'r', content: 'x' });
  single.push(...keep);
  assert.strictEqual(h.engine.snapshot().home.requests.length, 5);
  const before = h.engine.exportLedger().sheets['依頼'].map((r) => [r[0], r[2]]);
  const r = h.engine.host((c) => c.settle([]));
  assert.ok(r.value === undefined || r.value.ok !== false, JSON.stringify(r.value));
  assert.deepStrictEqual([...r.frame.home.removed_requests].sort(), ids.slice(0, 3).sort());
  const home = h.engine.snapshot().home, main = home.requests.filter((x) => x.unit_id === U);
  assert.deepStrictEqual(main.map((x) => [x.id, x.status, x.assignee]), [[ids[3], '作業中', 'ムニン']], '一番新しい依頼の状態と担当を引き継ぐ');
  assert.ok(home.requests.some((x) => x.id === other));
  if (gate.ok) assert.strictEqual(home.pending_gates.length, 0, 'まとめた依頼の承認は無効');
  const open = (id) => cmd(h, 'wk_chat_open', { request_id: id }).response.data;
  assert.deepStrictEqual(open(ids[3]).messages.filter((m) => m.role === 'owner').map((m) => m.text), ['【架空】1', '【架空】2', '【架空】3', '【架空】4', '【架空】5']);
  assert.strictEqual(open(ids[0]).request_id, ids[3]);
  assert.strictEqual(h.engine.unitDetail(U, '').requests.length, 1);
  assert.strictEqual(cmd(h, 'wk_records', {}).response.data.requests.filter((x) => x.unit_id === U).length, 0);
  const inbox = h.ai('ムニン', 'wk_next', {}).data.items.filter((x) => x.unit_name === 'AI活用カード');
  assert.strictEqual(inbox.length, 1); assert.ok(['1', '2', '3', '4', '5'].every((n) => inbox[0].body.includes('【架空】' + n)));
  assert.ok(h.ai('ムニン', 'wk_progress', { request_id: ids[0], text: '古い番号からの報告' }).ok);
  assert.strictEqual(cmd(h, 'wk_chat_send', { request_id: ids[1], text: '【架空】6' }).response.data.request_id, ids[3]);
  assert.deepStrictEqual(h.engine.exportLedger().sheets['依頼'].map((x) => [x[0], x[2]]), before, '台帳の行と本文は1つも消えない');
  assert.strictEqual(h.engine.host((c) => c.unify()).frame, null, '2回目は何もしない');
});

console.log('\n全 ' + pass + ' 件のCloudflare版エンジン試験に合格しました');
