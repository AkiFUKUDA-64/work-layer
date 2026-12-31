// 常駐サーバーの通し試験: 本物のClaude CLI（通信先だけ偽物）＋偽ACP＋偽Muse ＋ 本物のworkerd。すべて架空データ。
// 実行: (cd worker && npm ci) && (cd agent-server && npm ci) && node tests/agent_server_test.js [組]   組 = a|b|c|d|e（省略で全部）
'use strict';
const fs = require('fs'), path = require('path'), assert = require('assert');
const { startWorker, WATCH_KEY, KEYS } = require('./worker_runtime');
const { startAgents, owner } = require('./agent_server');
const startBoard = require('./fakes/board');
const startApp = require('./fakes/app');
const startGadget = require('./fakes/gadget');
const ok = (s) => { ok.n = (ok.n || 0) + 1; console.log('  ok  ' + s); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const only = process.argv[2];

async function setup(opt) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const w = await startWorker({ origin: 'http://x', port });
  const h = await startAgents(w.url, opt), o = await owner(w), board = await startBoard(w);
  await o.until(() => o.agents && o.agents.online, '常駐サーバーの接続').catch((e) => { throw new Error(e.message + h.log()); });
  return { w, h, o, board, end: async () => { board.close(); o.close(); await h.close(); await w.mf.dispose(); } };
}
const idle = (o, id, label) => o.until(() => o.home[id] && o.home[id].chat.state === 'idle' && o.home[id].status === 'あなた待ち', label);

async function groupA() {
  const { w, h, o, end } = await setup();
  try {
    assert.deepStrictEqual(o.agents.agents.filter((a) => !a.ready).map((a) => a.ai), ['Grok']);
    assert.deepStrictEqual(o.agents.agents.filter((a) => a.via).map((a) => [a.ai, a.via, a.launch]), [['Claude', 'app', 'Claudeアプリ'], ['Gemini', 'app', 'Geminiアプリ'], ['ムニン', 'board', '掲示板']]);
    ok('A1. 起動できるAIが画面へ伝わる（コマンドが無いAIは不可と分かる）');

    // 会話と続き
    const t0 = performance.now();
    const { request_id: id } = await o.do('wk_chat_send', { unit_id: 'u_lms', ai: 'フギン', text: '長文テスト' });
    const run = await o.until(() => o.home[id] && o.home[id].chat.state !== 'idle' && performance.now(), '開始');
    const first = await o.until(() => o.partials.find((p) => p.request_id === id), '書きかけの表示');
    await idle(o, id, '返答');
    const texts = o.of(id, 'text');
    assert.strictEqual(texts.length, 2);
    assert.ok(texts[1].text.startsWith('一つ目の文です。') && first._t < texts[1]._t - 300, '全文を待たずに表示');
    console.log(`      送信→AI起動の指示 ${Math.round(run - t0)}ms ／ 送信→最初の文字 ${Math.round(first._t - t0)}ms（手元・本物のCLI起動を含む）`);
    ok('A2. 画面から送ると常駐サーバーがAIを直接起動し、返答が書きながら表示される');
    await o.do('wk_chat_send', { request_id: id, ai: 'フギン', text: '二つ目の質問' });
    await o.until(() => o.of(id, 'text').length === 4, '続きの返答'); await idle(o, id, '続き');
    assert.ok(h.ai.seen.at(-1).messages > 1 && !/一つ目の文/.test(h.ai.seen.at(-1).words), 'CLIの続きから再開し、過去の会話を送り直さない');
    const claudes = () => { try { return require('child_process').execFileSync('pgrep', ['-f', 'stream-json']).toString().trim().split('\n').filter((p) => { try { return fs.readFileSync(`/proc/${p}/environ`, 'utf8').includes(h.dir); } catch { return false; } }); } catch { return []; } };
    const kept = claudes(); assert.strictEqual(kept.length, 1, 'プロセスは会話ごとに1つ残る');
    const t1 = performance.now(), had = o.partials.length;
    await o.do('wk_chat_send', { request_id: id, ai: 'フギン', text: '長文テスト' });
    const quick = await o.until(() => o.partials[had], '残したプロセスの返答'); await idle(o, id, '三つ目');
    assert.deepStrictEqual(claudes(), kept, '同じプロセスを使う');
    console.log(`      続きの発言: 送信→最初の文字 ${Math.round(quick._t - t1)}ms（残したプロセス）`);
    ok('A3. 続きの発言は同じプロセス・同じセッションの続きになる');
    await o.do('wk_done', { request_id: id });
    await o.do('wk_chat_send', { request_id: id, ai: 'フギン', text: '完了後の質問' });
    await o.until(() => o.of(id, 'text').length === 8, '再開'); await idle(o, id, '再開後');
    ok('A4. 完了した会話も、送れば再び開く');

    // 普通の操作の許可
    const dir = path.join(h.dir, 'u_materials');
    const { request_id: p } = await o.do('wk_chat_send', { unit_id: 'u_materials', ai: 'フギン', text: '許可テスト' });
    const ask = await o.until(() => o.of(p, 'ask').find((m) => m.data.status === 'pending'), '許可待ち');
    assert.strictEqual(ask.text, 'touch made.txt'); assert.ok(!fs.existsSync(path.join(dir, 'made.txt')));
    assert.strictEqual(o.home[p].chat.state, 'ask');
    await o.do('wk_chat_answer', { message_id: ask.id, decision: 'deny' }); await idle(o, p, '断った後');
    assert.ok(!fs.existsSync(path.join(dir, 'made.txt')));
    assert.strictEqual((await o.raw('wk_chat_answer', { message_id: ask.id, decision: 'allow' })).code, 'ALREADY_DECIDED');
    await o.do('wk_chat_send', { request_id: p, ai: 'フギン', text: '許可テスト' });
    const ask2 = await o.until(() => o.of(p, 'ask').find((m) => m.data.status === 'pending'), '2回目');
    await o.do('wk_chat_answer', { message_id: ask2.id, decision: 'allow_thread' }); await idle(o, p, '許可後');
    assert.ok(fs.existsSync(path.join(dir, 'made.txt'))); fs.unlinkSync(path.join(dir, 'made.txt'));
    await o.do('wk_chat_send', { request_id: p, ai: 'フギン', text: '許可テスト' });
    await o.until(() => fs.existsSync(path.join(dir, 'made.txt')), '自動許可'); await idle(o, p, '自動許可後');
    ok('A5. コマンドは許可するまで動かない。断る・許可・この会話では許可が効く');

    // 承認ゲート
    fs.writeFileSync(path.join(dir, 'wrangler'), '#!/bin/sh\necho deployed >> deployed.txt\n', { mode: 0o755 });
    await o.do('wk_chat_send', { request_id: p, ai: 'フギン', text: '反映テスト' });
    const card = await o.until(() => o.home[p].pending_gate, '承認カード');
    assert.deepStrictEqual([card.kind, o.home[p].status], ['deploy', 'あなた待ち']);
    await o.until(() => o.home[p].chat.state === 'idle', 'カード後の終了');
    assert.ok(!fs.existsSync(path.join(dir, 'deployed.txt')));
    assert.strictEqual(o.of(p, 'gate').at(-1).text, './wrangler deploy');
    await o.do('wk_decide', { approval_id: card.id, decision: 'approve', hash: card.hash });
    await o.until(() => fs.existsSync(path.join(dir, 'deployed.txt')), '承認後の反映'); await idle(o, p, '反映後');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'deployed.txt'), 'utf8'), 'deployed\n');
    await o.do('wk_chat_send', { request_id: p, ai: 'フギン', text: '反映テスト' });
    const card2 = await o.until(() => o.home[p].pending_gate && o.home[p].pending_gate.id !== card.id && o.home[p].pending_gate, '2枚目');
    await o.until(() => o.home[p].chat.state === 'idle', '2枚目後');
    await o.do('wk_decide', { approval_id: card2.id, decision: 'reject', hash: card2.hash }); await sleep(500);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'deployed.txt'), 'utf8'), 'deployed\n');
    assert.strictEqual(o.home[p].status, '完了');
    ok('A6. 本番反映は既存の承認カードになり、承認で1回だけ実行。使い回せず、却下なら実行しない');

    // CLIが自動で許可しがちな読み取りも、鍵らしいファイルなら必ず確認へ回る
    fs.writeFileSync(path.join(dir, '.env'), 'FAKE_ENV_VALUE=1\n');
    const { request_id: e } = await o.do('wk_chat_send', { unit_id: 'u_materials', ai: 'フギン', text: '鍵の読取テスト PATH=' + path.join(dir, '.env') });
    const e1 = await o.until(() => o.of(e, 'ask').at(-1), '.envの読み取り確認');
    await o.do('wk_chat_answer', { message_id: e1.id, decision: 'deny' }); await idle(o, e, '断った後');
    await o.do('wk_chat_send', { request_id: e, ai: 'フギン', text: '鍵のcatテスト' });
    const e2 = await o.until(() => o.of(e, 'ask').length === 2 && o.of(e, 'ask').at(-1), 'cat .env の確認');
    await o.do('wk_chat_answer', { message_id: e2.id, decision: 'deny' }); await idle(o, e, 'cat後');
    assert.ok(!JSON.stringify([...o.msgs.values()]).includes('FAKE_ENV_VALUE'));
    ok('A6b. .env の読み取りは、作業フォルダの中でも本人の確認が要る');

    // 秘密値
    const all = h.ai.seen.map((s) => s.words + s.system).join('\n');
    assert.ok(!all.includes('TEST_HOST_') && !all.includes('must-not-leak'));
    const n = await w.ai('フギン', 'wk_next', {}); assert.ok(!n.data.items.some((i) => [id, p].includes(i.id)));
    assert.strictEqual((await w.ai('フギン', 'wk_next', { request_id: p, start: true })).code, 'CHAT_THREAD');
    assert.strictEqual((await w.ai('フギン', 'wk_chat_answer', { message_id: 'x' })).code, 'FORBIDDEN_AI_KEY');
    ok('A7. AIに鍵を渡さない。会話は従来の受け箱（掲示板・見張り側）へ流れず、AIの鍵では許可もできない');
  } finally { await end(); }
}

async function groupB() {
  const { w, h, o, board, end } = await setup({ env: { WORK_LAYER_OFFLINE_STOP_MS: '700' } });
  try {
    // おまかせ → 掲示板のムニンが振り分け → Antigravity（ACP）が起動
    const { request_id: m } = await o.do('wk_chat_send', { unit_id: 'u_hakosuu', text: 'コードを作ってください（Antigravityで許可テスト）' });
    const ask = await o.until(() => o.of(m, 'ask').find((x) => x.data.status === 'pending'), 'ACPの許可待ち');
    assert.strictEqual(ask.who, 'Antigravity');
    await o.do('wk_chat_answer', { message_id: ask.id, decision: 'allow' });
    await idle(o, m, 'ACPの返答');
    await o.until(() => o.agents.agents.find((a) => a.ai === 'Antigravity').limits === 'Pro 残り78%', 'agyの残量');
    assert.ok(fs.existsSync(path.join(h.dir, 'u_hakosuu', 'acp.txt')));
    assert.ok(o.of(m, 'note').some((x) => /ムニンが Antigravity に振り分けました/.test(x.text)) && o.of(m, 'text').at(-1).text === 'コードを作りました。');
    assert.ok(board.posts.some((x) => x.id === m && /コードを作ってください/.test(x.body)) && !/起動 ムニン/.test(h.log()));
    ok('B1. おまかせは掲示板のムニンへ届き、振り分けた直後にAntigravity（ACP方式）が常駐サーバーで起動する');
    const { request_id: talk } = await o.do('wk_chat_send', { unit_id: 'u_hakosuu', ai: 'ムニン', text: '相談です' }); await idle(o, talk, 'ムニンの返答');
    assert.deepStrictEqual([o.of(talk, 'text').at(-1).who, o.of(talk, 'text').at(-1).text], ['ムニン', 'ムニンの返答です。']);
    ok('B1b. ムニンを名指しした会話も掲示板経由で返事が届く');

    // 停止ボタンと追記
    const dir = path.join(h.dir, 'u_lms');
    const longJob = async () => {
      const before = o.of(L, 'ask').length;
      await o.do('wk_chat_send', { request_id: L, ai: 'フギン', text: '長い作業' });
      const a = await o.until(() => o.of(L, 'ask').length > before && o.of(L, 'ask').at(-1), '長い作業の許可');
      await o.do('wk_chat_answer', { message_id: a.id, decision: 'allow' });
      await o.until(() => fs.existsSync(path.join(dir, 'started.txt')), '開始'); fs.unlinkSync(path.join(dir, 'started.txt'));
    };
    const sleeping = () => { try { return require('child_process').execFileSync('pgrep', ['-f', '^sleep 61.73$']).toString().trim(); } catch { return ''; } };
    const { request_id: L } = await o.do('wk_chat_send', { unit_id: 'u_lms', ai: 'フギン', text: 'はじめ' }); await idle(o, L, '準備');
    await longJob();
    assert.ok(sleeping());
    assert.strictEqual((await o.do('wk_chat_send', { request_id: L, ai: 'フギン', text: '追記です' })).queued, true);
    let t = performance.now();
    await o.do('wk_chat_stop', { request_id: L });
    await o.until(() => !sleeping(), 'プロセスの停止', 9000);
    console.log(`      停止ボタン→AIのコマンドが終了 ${Math.round(performance.now() - t)}ms`);
    assert.strictEqual(o.home[L].status, 'あなた待ち'); await sleep(300); assert.strictEqual(o.home[L].chat.state, 'idle');
    ok('B2. 停止ボタンでAIと実行中のコマンドが本当に止まる。止めた後に勝手に再開しない');

    // 全体停止
    await longJob(); await o.do('wk_stop', { all: true, reason: '架空' });
    await o.until(() => !sleeping(), '全体停止', 9000);
    assert.strictEqual((await o.raw('wk_chat_send', { request_id: L, ai: 'フギン', text: 'x' })).code, 'GLOBAL_STOPPED');
    await o.do('wk_resume', { all: true }); await sleep(400); assert.strictEqual(o.home[L].chat.state, 'idle');
    ok('B3. 全体停止で動いているAIも止まり、再開しただけでは走り出さない');

    // 個人情報
    const { request_id: q } = await o.do('wk_chat_send', { unit_id: 'u_textbook', ai: 'フギン', text: '番号テスト' });
    await o.until(() => o.stop === true, '個人情報で全体停止');
    await sleep(300);
    const stored = JSON.stringify([...o.msgs.values()]) + JSON.stringify(o.partials) + JSON.stringify(await o.do('wk_chat_open', { request_id: q }));
    assert.ok(!stored.includes('1234-5678') && !stored.includes('090-1234'));
    assert.strictEqual((await o.raw('wk_chat_send', { unit_id: 'u_lms', ai: 'フギン', text: '電話 090-1234-5678' })).code, 'PII_DETECTED');
    await o.do('wk_resume', { all: true });
    ok('B4. AIの返答に個人情報があれば、表示も保存もせず全体停止。本人の入力も保存前に断る');

    // 常駐サーバーの異常終了
    await longJob(); h.proc.kill('SIGKILL'); await h.proc.done;
    await o.until(() => !o.agents.online, '切断の表示');
    await o.do('wk_chat_send', { unit_id: 'u_materials', ai: 'フギン', text: '切断中に送信' });
    try { require('child_process').execFileSync('pkill', ['-f', '^sleep 61.73$']); } catch { /* 無ければよい */ }
    h.start();
    await o.until(() => o.of(L, 'note').some((x) => /再起動したため/.test(x.text)), '中断の記録');
    const late = Object.values(o.home).find((r) => r.body === '切断中に送信'); await idle(o, late.id, '再接続後に開始');
    ok('B5. 常駐サーバーが落ちたら中断と表示。切断中に送った分は、つながると始まる');

    // 見張り（Discord通知）には承認と停止だけ
    await longJob(); const v = new WebSocket(w.url.replace(/^http/, 'ws') + '/ws'); await new Promise((r) => { v.onopen = r; });
    const view = new Promise((r) => { v.onmessage = (e) => r(JSON.parse(e.data)); }); v.send(JSON.stringify({ type: 'auth', watch: true, wkey: WATCH_KEY }));
    assert.deepStrictEqual((await view).requests, []); v.close();
    ok('B6. 見張りには会話の起動を渡さない（掲示板経由の二重起動が起きない）');

    // 誤った鍵・二重起動
    const bad = await startAgents(w.url, { key: 'x'.repeat(40), api: h.ai }); assert.strictEqual(await bad.proc.done, 2);
    assert.ok(!bad.log().includes('x'.repeat(40))); fs.rmSync(bad.dir, { recursive: true, force: true });
    // 通信断: 作業層だけ落とす → 自分で止める
    await w.mf.dispose(); await o.until(() => !sleeping(), '通信断で停止', 9000);
    ok('B7. 誤った鍵では起動せず終了。作業層と切れたままなら、動いているAIを自分で止める');
  } finally { await end().catch(() => {}); }
}

// 席の区別: Claude席／Claude Code、Gemini席／Antigravity
async function groupD() {
  const { w, h, o, board, end } = await setup();
  try {
    const mem = () => o.do('wk_graph', {}), until = async (fn, label) => { for (let i = 0; i < 200; i++) { const g = await mem(); if (fn(g)) return g; await sleep(50); } throw new Error('時間切れ: ' + label + JSON.stringify(await mem())); };
    const { request_id: id } = await o.do('wk_chat_send', { unit_id: 'u_lms', ai: 'フギン', text: '記憶テスト' });
    await idle(o, id, '候補出し');
    const g = await until((x) => x.memories.length === 1 && !x.candidates.length, 'ムニンの整理');
    assert.strictEqual(g.memories[0].summary, '同期は60分ごとに動かす');
    assert.ok(/制限にかかる/.test((await o.do('wk_memory_open', { id: 'M001' })).text));
    assert.strictEqual(o.of(id, 'note').filter((m) => /記憶の候補/.test(m.text)).length, 2);
    ok('D1. AIは候補を出すだけ。掲示板のムニンへ知らせが届き、残す候補を書き、残さない候補を見送る');

    const { request_id: use } = await o.do('wk_chat_send', { unit_id: 'u_lms', ai: 'フギン', text: '記憶を使うテスト' });
    await o.until(() => o.of(use, 'step').some((m) => /記憶を参照: M001/.test(m.text)), '参照の表示'); await idle(o, use, '参照');
    const g2 = await mem();
    assert.deepStrictEqual(g2.memories[0].used_by, ['フギン']);
    assert.deepStrictEqual(g2.memories[0].used_in, ['u_lms']);
    assert.ok(/work_recall/.test(h.ai.seen.at(-2).system + h.ai.seen.at(-2).words) && /M001/.test(h.ai.seen.at(-2).system + h.ai.seen.at(-2).words));
    ok('D2. 次の会話へ索引が渡り、本文を開いた記憶だけが使用として記録される');

    // 会話中のAIが、いま有効な事実と似た記憶を調べる
    await w.ai('ムニン', 'wk_fact', { subject: 'u_lms', predicate: '決まり', topic: '間隔', object: '90分', valid_from: '2026-01-01', valid_to: '2026-06-01', source: ['M001'] });
    await w.ai('ムニン', 'wk_fact', { subject: 'u_lms', predicate: '決まり', topic: '間隔', object: '60分', valid_from: '2026-06-01', source: ['M001'] });
    const { request_id: look } = await o.do('wk_chat_send', { unit_id: 'u_lms', ai: 'フギン', text: '記憶を探すテスト' });
    await idle(o, look, '検索');
    const said = o.of(look, 'text').at(-1).text;
    assert.ok(/60分/.test(said) && !/90分/.test(said), said);
    assert.deepStrictEqual((await mem()).memories[0].used_by, ['フギン']);
    ok('D2b. 会話中のAIは work_search で、いま有効な事実だけを受け取る');

    // 整理に失敗しても起動を繰り返さない。次の候補が来たときに残りも一緒に扱う
    const starts = () => board.posts.filter((p) => /^MEM-/.test(p.id)).length, before = starts();
    await w.ai('フギン', 'wk_propose', { unit_id: 'u_lms', summary: '失敗する候補' });
    for (let i = 0; i < 100 && starts() === before; i++) await sleep(50);
    await sleep(1200); assert.strictEqual(starts(), before + 1); assert.strictEqual((await mem()).candidates.length, 1);
    await w.ai('フギン', 'wk_propose', { unit_id: 'u_lms', summary: '新しい候補' });
    await until((x) => x.memories.length === 2 && x.candidates.length === 1, '次の候補');
    assert.strictEqual(starts(), before + 2);
    ok('D3. 整理が済まない候補があっても知らせを繰り返さず、候補は残る');

    // 全体停止中は書けず、整理も起動しない
    await o.do('wk_stop', { scope: 'global', reason: '架空の停止' });
    assert.strictEqual((await w.ai('フギン', 'wk_propose', { unit_id: 'u_lms', summary: '停止中の候補' })).code, 'GLOBAL_STOPPED');
    assert.strictEqual((await w.ai('フギン', 'wk_memory', { unit_id: 'u_lms', summary: '直接書く' })).code, 'FORBIDDEN_ROLE');
    ok('D4. 停止中は候補も受け付けず、ムニン以外は記憶に書けない');
  } finally { await end(); }
}

async function groupC() {
  const { w, h, o, end } = await setup(), gemini = startApp(w);
  try {
    const of = (ai) => o.agents.agents.find((a) => a.ai === ai);
    assert.deepStrictEqual([of('Gemini').launch, of('Antigravity').launch, of('Claude Code').launch, of('Claude').launch], ['Geminiアプリ', 'agy', 'claude', 'Claudeアプリ']);
    ok('C1. 起動先が別々に伝わる。Claude席は、設定がClaude Codeでもそれを起動先にしない');

    const { request_id: id } = await o.do('wk_chat_send', { unit_id: 'u_hakosuu', ai: 'Antigravity', text: '許可テスト' });
    const ask = await o.until(() => o.of(id, 'ask').at(-1), 'Antigravityの許可待ち');
    assert.strictEqual(ask.who, 'Antigravity');
    await o.do('wk_chat_answer', { message_id: ask.id, decision: 'allow' }); await idle(o, id, 'コード制作');
    assert.strictEqual(o.of(id, 'text').at(-1).text, 'コードを作りました。');
    ok('C2. 名指しすればAntigravityがコード制作に動く。CLIが自動承認の状態でも、許可を尋ねる状態に戻す');

    await o.do('wk_chat_send', { request_id: id, text: '続きの相談です' });
    await o.until(() => o.of(id, 'text').at(-1).who === 'Gemini' && o.home[id].status === 'あなた待ち', '会話用AIの返答'); await idle(o, id, '続き');
    assert.strictEqual(o.of(id, 'text').filter((m) => m.who === 'Antigravity').length, 1);
    const before = h.ai.seen.length;
    await o.do('wk_chat_send', { request_id: id, ai: 'Claude Code', text: '許可テスト' });
    const ask2 = await o.until(() => o.of(id, 'ask').length === 2 && o.of(id, 'ask').at(-1), 'Claude Codeの許可待ち');
    assert.strictEqual(ask2.who, 'Claude Code');
    await o.do('wk_chat_answer', { message_id: ask2.id, decision: 'allow' }); await idle(o, id, 'Claude Code');
    assert.ok(h.ai.seen.slice(before).some((s) => /コード制作専用です/.test(s.system)));
    const used = h.ai.seen.length;
    await o.do('wk_chat_send', { request_id: id, text: 'もう一度相談です' });
    await o.until(() => o.of(id, 'text').at(-1).who === 'Gemini' && o.home[id].status === 'あなた待ち', 'Claude Codeの後の続き'); await idle(o, id, '続き2');
    assert.strictEqual(h.ai.seen.length, used, 'Claude Codeを呼んでいない');
    const { request_id: n } = await o.do('wk_chat_send', { unit_id: 'u_latency', text: 'おまかせの相談です' });
    await o.until(() => o.of(n, 'text').at(-1)?.who === 'Gemini' && o.home[n].status === 'あなた待ち', 'おまかせ'); await idle(o, n, 'おまかせ後');
    assert.ok(![...o.msgs.values()].some((m) => m.request_id === n && ['Antigravity', 'Claude Code'].includes(m.who)));
    ok('C3. おまかせと名指しのない続きでは、宣言なしにコード専用AIへ回らない。会話はGeminiが答える');

    const { request_id: k } = await o.do('wk_chat_send', { unit_id: 'u_latency', text: 'コードを作ってください' });
    await o.until(() => o.of(k, 'text').at(-1)?.who === 'Claude Code', 'ムニンの振り分け'); await idle(o, k, '振り分け後');
    assert.ok(o.of(k, 'note').some((m) => /Claude Code に振り分けました（コード制作）/.test(m.text)));
    const once = h.ai.seen.length;
    await o.do('wk_chat_send', { request_id: k, text: 'これは相談です' });
    await o.until(() => o.of(k, 'text').at(-1).who === 'Gemini' && o.home[k].status === 'あなた待ち', '振り分け後の相談'); await idle(o, k, '相談後');
    assert.strictEqual(h.ai.seen.length, once);
    await o.do('wk_chat_send', { request_id: k, text: '続けてコードを作ってください' });
    await o.until(() => o.of(k, 'text').at(-1).who === 'Claude Code', 'コードの続き'); await idle(o, k, 'コードの続き後');
    ok('C3b. ムニンがコード制作と判断した依頼は、コード専用AIへ振り分けて動く。続きは毎回ムニンが判断する');

    const { request_id: x } = await o.do('wk_chat_send', { unit_id: 'u_report', ai: 'Gemini', text: '許可テスト' }); await idle(o, x, 'Gemini席');
    assert.ok(o.of(x, 'text').at(-1).text === 'Geminiの返答です。' && !/起動 Gemini/.test(h.log()));
    for (const u of o.units.values()) {
      if (u.assignees.includes('Antigravity')) assert.ok(u.assignees.includes('Gemini'), u.name);
      if (u.assignees.includes('Claude Code')) assert.ok(u.assignees.includes('Claude'), u.name);
    }
    ok('C3c. コード役がいる全単位にGemini／Claudeの席がある。Gemini席はPCで何も起動しない');

    const n0 = h.ai.seen.length;
    const { request_id: c } = await o.do('wk_chat_send', { unit_id: 'u_report', ai: 'Claude', text: 'Claudeとして相談' }); await sleep(600);
    assert.deepStrictEqual([o.home[c].assignee, o.home[c].status, o.home[c].chat.state, o.of(c).length, h.ai.seen.length], ['Claude', '作業中', 'idle', 1, n0]);
    ok('C4. Claude席へ頼んでもClaude Codeは起動しない。代用せずClaudeアプリの返事を待つ');

    const check = (agents) => {
      const f = path.join(h.dir, 'check.json'); fs.writeFileSync(f, JSON.stringify({ api: 'http://x', agents }));
      const r = require('child_process').spawnSync(process.execPath, [path.join(__dirname, '../agent-server/server.mjs'), '--check', '--config', f, '--key', path.join(h.dir, 'key')], { env: { PATH: h.dir + ':' + process.env.PATH, HOME: h.dir } });
      return r.stdout.toString() + r.stderr;
    };
    for (const n of ['agy', 'gemini']) fs.writeFileSync(path.join(h.dir, n), '#!/bin/sh\n', { mode: 0o755 });
    const agy = { type: 'acp', command: 'agy', args: ['acp'] }, cc = { type: 'claude' }, no = (ai, c, why) => assert.ok(new RegExp('起動できません  ' + ai + ' .*' + why).test(check({ [ai]: c })), ai + JSON.stringify(c) + check({ [ai]: c }));
    assert.ok(!/起動できません/.test(check({ Gemini: { type: 'app' }, Claude: { type: 'app' }, 'ムニン': { type: 'board' }, Antigravity: agy, 'Claude Code': cc })));
    for (const ai of ['Claude', 'Gemini']) for (const c of [cc, agy, { type: 'acp', command: 'gemini' }]) no(ai, c, '本人の' + ai + 'アプリが答える席');
    no('Antigravity', { type: 'acp', command: 'gemini' }, 'Gemini CLI'); no('ムニン', cc, '別アカウント');
    fs.unlinkSync(path.join(h.dir, 'gemini')); fs.symlinkSync(path.join(h.dir, 'agy'), path.join(h.dir, 'gemini-x')); fs.writeFileSync(path.join(h.dir, 'gemini'), '', { mode: 0o755 });
    fs.symlinkSync(path.join(h.dir, 'gemini'), path.join(h.dir, 'other')); no('Grok', { type: 'acp', command: 'other' }, 'Gemini CLI');
    ok('C5. 起動先を取り違えた設定（別名のリンクも含む）では、その席を起動しない');

    // 使った分だけ請求される動かし方は、どの席でも起動しない
    no('Claude', { type: 'claude_api' }, '請求されるため使えません');
    for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'GEMINI_API_KEY', 'GOOGLE_CLOUD_PROJECT', 'OPENAI_API_KEY']) { no('Claude Code', { ...cc, pass_env: [k] }, k + '.*料金'); no('Antigravity', { ...agy, env: { [k]: 'x' } }, k + '.*料金'); }
    no('Claude Code', { ...cc, env: { ANTHROPIC_BASE_URL: 'https://example.test' } }, '料金'); no('Antigravity', { ...agy, args: ['--api-key=SECRET_ARG'] }, '料金');
    assert.ok(!/SECRET_ARG/.test(check({ Antigravity: { ...agy, args: ['--api-key=SECRET_ARG'] } })));
    ok('C6. APIキー・クラウド契約を渡す設定は、料金がかかりうるため起動しない');
  } finally { gemini.close(); await end(); }

  // 残したプロセス・Grok Build・料金のかかりうるCLI側の設定
  const g = await setup({ agents: { Grok: { type: 'acp', command: path.join(__dirname, 'fakes/grok'), args: ['agent', 'stdio'] } }, conf: { keep_minutes: 0.02 } });
  try {
    const { o: p, h: k } = g, last = (id) => p.of(id, 'text').at(-1).text;
    const go = async (params, label) => { const { request_id: id } = await p.do('wk_chat_send', params); await p.until(() => p.of(id, 'text').at(-1)?.who !== '本人' || p.of(id, 'note').length > (params.notes || 0), label); await idle(p, id, label); return id; };
    const id = await go({ unit_id: 'u_hakosuu', ai: 'Antigravity', text: '回数テスト' }, '1回目'), one = last(id);
    await go({ request_id: id, ai: 'Antigravity', text: '回数テスト' }, '2回目'); assert.strictEqual(last(id), one.replace('1 回目', '2 回目'));
    const pid = Number(one.match(/pid (\d+)/)[1]); await sleep(2000);
    assert.throws(() => process.kill(pid, 0), '時間が過ぎたら終わる');
    await go({ request_id: id, ai: 'Antigravity', text: '回数テスト' }, '終わった後'); assert.ok(/ 1 回目/.test(last(id)) && !last(id).includes(String(pid)));
    ok('C9. 続きは同じプロセスが答え、使わない時間が過ぎると終わる。その後も会話は続けられる');

    const gr = await go({ unit_id: 'u_aitips', ai: 'Grok', text: '相談です' }, 'Grok');
    assert.strictEqual(last(gr), 'Grokの返答です。'); await p.until(() => /^週の枠 残り58%・/.test(p.agents.agents.find((a) => a.ai === 'Grok').limits || ''), 'Grokの残量');
    const stopped = async (ai, why) => { const x = await go({ unit_id: ai === 'Grok' ? 'u_aitips' : 'u_hakosuu', ai, text: '回数テスト' }, why); assert.ok(p.of(x, 'text').at(-1).text === '回数テスト' && p.of(x, 'note').some((m) => m.text.includes(why)), JSON.stringify(p.of(x))); };
    const put = (f, t) => { fs.mkdirSync(path.dirname(path.join(k.dir, f)), { recursive: true }); fs.writeFileSync(path.join(k.dir, f), t); };
    put('grok-payg', ''); await stopped('Grok', '従量課金'); put('grok-signed-out', ''); await stopped('Grok', 'サインインしていません');
    put('.grok/config.toml', '[ui]\npermission_mode = "always-approve"\n'); await stopped('Grok', '許可を尋ねない設定'); put('.grok/config.toml', 'api_key = "x"\n'); await stopped('Grok', 'APIキー');
    put('agy-signed-out', ''); await stopped('Antigravity', 'サインインしていません');
    put('.gemini/antigravity-cli/settings.json', '{"useG1Credits": true}'); await stopped('Antigravity', 'AIクレジット');
    ok('C10. Grok BuildもACPで動き、枠の残りが出る。従量課金・AIクレジット・APIキー・自動承認が有効なら、依頼を送らずに止める');
  } finally { await g.end(); }

  // 設定では分からない場合（PCのログインがAPIキー）も、依頼を送る前に止める
  const t = await setup({ login: false });
  try {
    fs.writeFileSync(path.join(t.h.dir, '.claude/.claude.json'), JSON.stringify({ primaryApiKey: 'sk-ant-api03-FAKE', hasCompletedOnboarding: true }));
    const { request_id: id } = await t.o.do('wk_chat_send', { unit_id: 'u_lms', ai: 'フギン', text: '相談です' }); await idle(t.o, id, 'APIキーのログイン');
    assert.ok(t.o.of(id, 'text').length === 1 && t.o.of(id, 'note').some((m) => /追加の費用がかかるため止めました（APIキー/.test(m.text)), JSON.stringify(t.o.of(id)));
    assert.ok(!t.h.ai.seen.some((s) => /相談です/.test(s.words)));
    ok('C7. PCのClaude CodeがAPIキーでログインされていたら、依頼を送らずに止めて表示する');
  } finally { await t.end(); }

  // プランの枠を超えた追加使用に入ったら、その場で止める
  const v = await setup();
  try {
    v.h.ai.overage = true;
    const { request_id: id } = await v.o.do('wk_chat_send', { unit_id: 'u_lms', ai: 'フギン', text: '長文テスト' }); await idle(v.o, id, '追加使用');
    assert.ok(v.o.of(id, 'note').some((m) => /プランの枠を超えた追加使用/.test(m.text)), JSON.stringify(v.o.of(id)));
    ok('C8. プランの枠を超えた追加使用に入ると、その場で止めて表示する');
  } finally { await v.end(); }
}

// Claude席・Gemini席: アプリのコネクタ（MCP）とサインイン・貼り付け。もう1つ、Muse方式（Muse Code・ガジェット）もここで確かめる
async function groupE() {
  const { w, h, o, end } = await setup();
  try {
    let n = 0;
    const raw = (body, key = KEYS.Claude, headers = {}) => fetch(w.url + '/mcp', { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(key ? { Authorization: 'Bearer ' + key } : {}), ...headers } });
    const use = async (name, args = {}) => (await (await raw({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } })).json()).result;
    for (const k of ['', 'x'.repeat(40), KEYS['フギン'], WATCH_KEY]) assert.strictEqual((await raw({ jsonrpc: '2.0', id: 1, method: 'initialize' }, k)).status, 401);
    assert.strictEqual((await fetch(w.url + '/mcp?key=' + KEYS.Claude, { method: 'POST', body: '{}' })).status, 401);
    // 公式のMCPクライアントで接続できる（Claudeアプリと同じ通信形式）
    const { Client } = await import('../agent-server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js');
    const { StreamableHTTPClientTransport } = await import('../agent-server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js');
    const app = new Client({ name: 'test', version: '1' });
    await app.connect(new StreamableHTTPClientTransport(new URL(w.url + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + KEYS.Claude } } }));
    assert.deepStrictEqual((await app.listTools()).tools.map((t) => t.name), ['work_inbox', 'work_wait', 'work_reply', 'work_recall', 'work_remember', 'work_search', 'work_gate']);
    assert.ok(/事実（.*の時点）: 0件/.test((await app.callTool({ name: 'work_search', arguments: { predicate: '期日' } })).content[0].text));
    ok('E1. Claude席の鍵でだけコネクタにつながる（公式MCPクライアントで確認）。鍵なし・別の鍵・URLに書いた鍵は断る');

    const calls = h.ai.seen.length;
    const { request_id: id } = await o.do('wk_chat_send', { unit_id: 'u_report', ai: 'Claude', text: '架空の題材で相談です' });
    await o.do('wk_chat_send', { unit_id: 'u_report', ai: 'Gemini', text: 'Gemini宛て' });
    const items = async () => { const t = (await app.callTool({ name: 'work_inbox', arguments: {} })).content[0].text; return t.includes('[') ? JSON.parse(t.slice(t.indexOf('\n['))) : []; };
    const [it, ...rest] = await items();
    assert.ok(rest.length === 0 && it.request_id === id && /架空の題材で相談です/.test(it.conversation));
    await o.do('wk_chat_send', { request_id: id, ai: 'Claude', text: '追記です' });
    assert.ok((await use('work_reply', { request_id: id, version: it.version, text: '古い返答' })).isError);
    const [it2] = await items();
    assert.ok(!(await use('work_reply', { request_id: id, version: it2.version, text: 'Claudeアプリからの返答です。' })).isError);
    await idle(o, id, 'アプリの返答');
    assert.deepStrictEqual([o.of(id, 'text').at(-1).who, o.of(id, 'text').at(-1).text, (await items()).length, h.ai.seen.length], ['Claude', 'Claudeアプリからの返答です。', 0, calls]);
    assert.ok((await use('work_reply', { request_id: id, version: it2.version, text: '二重' })).isError);
    ok('E2. Claudeアプリが受け取って返答でき、会話に載る。読み落としと二重の返答は断る。Claude Codeは動かない');

    await waiting(w, o, app);

    await o.do('wk_chat_send', { request_id: id, ai: 'Claude', text: '案内を送って' });
    const gate = { request_id: id, kind: 'send', target: '架空の宛先', what_changes: '案内を送る', audit_result: '確認済み', rollback: '取り消せない', content: '架空の案内' };
    assert.ok((await use('work_gate', { ...gate, kind: 'deploy' })).isError);
    assert.ok(!(await use('work_gate', gate)).isError);
    await o.until(() => o.home[id].pending_gate && o.of(id, 'gate').length === 1, '承認カード');
    const { request_id: pii } = await o.do('wk_chat_send', { unit_id: 'u_report', ai: 'Claude', text: '番号の相談' });
    const v = (await items()).find((x) => x.request_id === pii).version;
    assert.ok((await use('work_reply', { request_id: pii, version: v, text: '電話 090-1234-5678' })).isError);
    await o.until(() => o.stop === true, '全体停止');
    assert.ok(!JSON.stringify(await o.do('wk_chat_open', { request_id: pii })).includes('1234-5678'));
    assert.ok((await use('work_inbox')).isError);
    await app.close(); await o.do('wk_resume', { all: true });
    ok('E3. アプリからも承認カード・個人情報での全体停止が効き、停止中は受け取れない');

    // Geminiアプリ: 公式MCPクライアントのサインイン（登録→許可→引き換え）でつなぐ
    const { UnauthorizedError } = await import('../agent-server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/auth.js');
    const back = 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-test';
    const store = {}, auth = {
      redirectUrl: back, clientMetadata: { client_name: 'Gemini', redirect_uris: [back, back.replace('oauth-redirect.', 'oauth-redirect-sandbox.'), back.replace('/r/', '/a/')], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] },
      clientInformation: () => store.client, saveClientInformation: (c) => { store.client = c; }, tokens: () => store.tokens, saveTokens: (x) => { store.tokens = x; },
      redirectToAuthorization: (u) => { store.url = u; }, saveCodeVerifier: (x) => { store.verifier = x; }, codeVerifier: () => store.verifier
    };
    const link = () => new StreamableHTTPClientTransport(new URL(w.url + '/mcp'), { authProvider: auth });
    const first = link();
    await assert.rejects(new Client({ name: 'gemini', version: '1' }).connect(first), UnauthorizedError);
    const form = await fetch(store.url), html = await form.text();
    assert.ok(form.status === 200 && /Geminiアプリ/.test(html) && /frame-ancestors 'none'/.test(form.headers.get('content-security-policy')) && html.includes(back));
    const press = (key, q = store.url.searchParams) => fetch(w.url + '/oauth/authorize', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams([...q, ['key', key]]) });
    for (const k of ['', 'x'.repeat(40), KEYS.Claude, KEYS['ムニン'], WATCH_KEY]) assert.strictEqual((await press(k)).status, 403);
    const evil = new URLSearchParams(store.url.searchParams); evil.set('redirect_uri', 'https://evil.example/cb');
    assert.strictEqual((await press(KEYS.Gemini, evil)).status, 400);
    assert.strictEqual((await fetch(w.url + '/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [back, 'https://evil.example/cb'] }) })).status, 400);
    const to = new URL((await press(KEYS.Gemini)).headers.get('location')), code = to.searchParams.get('code');
    assert.ok(to.href.startsWith(back) && to.searchParams.get('state') === store.url.searchParams.get('state'));
    await first.finishAuth(code);
    const token = (p) => fetch(w.url + '/oauth/token', { method: 'POST', body: new URLSearchParams(p) }).then(async (r) => [r.status, await r.json()]);
    assert.strictEqual((await token({ grant_type: 'authorization_code', code, code_verifier: store.verifier, redirect_uri: back, client_id: store.client.client_id }))[0], 400, 'コードは1回だけ');
    const code2 = new URL((await press(KEYS.Gemini)).headers.get('location')).searchParams.get('code');
    assert.strictEqual((await token({ grant_type: 'authorization_code', code: code2, code_verifier: 'x'.repeat(43), redirect_uri: back, client_id: store.client.client_id }))[0], 400, 'PKCE');
    const old = store.tokens; assert.ok(!JSON.stringify(old).includes(KEYS.Gemini));
    const [st, renewed] = await token({ grant_type: 'refresh_token', refresh_token: old.refresh_token, client_id: store.client.client_id });
    assert.ok(st === 200 && renewed.access_token !== old.access_token);
    assert.strictEqual((await raw({ jsonrpc: '2.0', id: 1, method: 'ping' }, old.refresh_token)).status, 401);
    const gem = new Client({ name: 'gemini', version: '1' }); await gem.connect(link());
    const { request_id: g } = await o.do('wk_chat_send', { unit_id: 'u_exam', ai: 'Gemini', text: '架空の相談' });
    const box = (await gem.callTool({ name: 'work_inbox', arguments: {} })).content[0].text, mine = JSON.parse(box.slice(box.indexOf('\n['))).find((x) => x.request_id === g);
    assert.ok(!(await gem.callTool({ name: 'work_reply', arguments: { request_id: g, version: mine.version, text: 'Geminiアプリからの返答です。' } })).isError); await idle(o, g, 'Geminiの返答');
    assert.strictEqual(o.of(g, 'text').at(-1).who, 'Gemini'); await gem.close();
    ok('E4. Geminiアプリはサインインでつながる（公式MCPクライアントで確認）。別の席の鍵・別の戻り先・使い回しのコード・PKCE違いは断る');

    // コネクタが無くても、本人が貼り付けて続けられる
    await o.do('wk_chat_send', { request_id: g, ai: 'Gemini', text: '続きの相談' });
    const ver = String(o.of(g, 'text').at(-1).seq);
    assert.strictEqual((await o.raw('wk_chat_paste', { request_id: g, version: mine.version, text: '古い' })).code, 'NEW_MESSAGE');
    assert.strictEqual((await o.raw('wk_chat_paste', { request_id: g, version: ver, text: '電話 090-1234-5678' })).code, 'PII_DETECTED');
    assert.strictEqual((await w.ai('Gemini', 'wk_chat_paste', { request_id: g, version: ver, text: 'x' })).code, 'FORBIDDEN_AI_KEY');
    await o.do('wk_chat_paste', { request_id: g, version: ver, text: '貼り付けた返答' }); await idle(o, g, '貼り付け');
    assert.deepStrictEqual([o.of(g, 'text').at(-1).who, o.of(g, 'text').at(-1).data.pasted], ['Gemini', true]);
    const { request_id: hu } = await o.do('wk_chat_send', { unit_id: 'u_lms', ai: 'フギン', text: '長文テスト' });
    assert.strictEqual((await o.raw('wk_chat_paste', { request_id: hu, version: '1', text: 'x' })).code, 'INVALID_STATE');
    ok('E5. コネクタなしでも、アプリの返答を本人が貼り付けて続けられる。古い会話への返答と個人情報は断る');
  } finally { await end(); }

  const dir = fs.mkdtempSync('/tmp/wk-gadget-'), sock = path.join(dir, 'a.sock'), own = path.join(dir, 'b.sock');
  const gadget = await startGadget(sock), mineOwn = await startGadget(own, { gid: process.getgid() });
  const t = await setup({ agents: { 'ムニン': { type: 'muse_gadget', socket: sock, muse_name: '偽ムニン' }, 'フギン': { type: 'muse', command: path.join(__dirname, 'fakes/muse') } } });
  try {
    const { o: p, h: k } = t, of = (ai) => p.agents.agents.find((a) => a.ai === ai);
    const { request_id: m } = await p.do('wk_chat_send', { unit_id: 'u_lms', ai: 'フギン', text: '相談' }); await idle(p, m, 'Muse');
    assert.strictEqual(p.of(m, 'text').at(-1).text, '承知しました。');
    ok('E6. フギンをMuse Codeで起動する設定でも会話できる');

    assert.deepStrictEqual([of('ムニン').ready, of('ムニン').launch, of('ムニン').via], [true, 'Museガジェット', undefined]);
    const t0 = performance.now();
    const { request_id: id } = await p.do('wk_chat_send', { unit_id: 'u_hakosuu', ai: 'ムニン', text: '相談です' });
    const part = await p.until(() => p.partials.find((x) => x.request_id === id), '書きかけ'); await idle(p, id, 'ムニンの返答');
    assert.ok(/偽ムニンが直接答えます/.test(p.of(id, 'text').at(-1).text) && part._t < p.of(id, 'text').at(-1)._t && !part.text.includes('作業層 '));
    console.log(`      ムニン: 送信→書き始め ${Math.round(part._t - t0)}ms（偽のMuseが考える500msを含む）`);
    await p.do('wk_chat_send', { request_id: id, ai: 'ムニン', text: '続きです' }); await p.until(() => p.of(id, 'text').length === 4, '続き'); await idle(p, id, '続き');
    assert.ok(gadget.seen.at(-1).session_id === gadget.seen.at(-2).session_id && !/相談です/.test(gadget.seen.at(-1).message));
    assert.ok(!t.board.posts.some((x) => x.id === id));
    ok('E7. ムニンへ掲示板を通さず直接届き、書きながら返る。続きは同じ会話になる');
    const { chatId } = await import('../agent-server/providers/muse_gadget.mjs'), fixed = gadget.seen.at(-1).session_id;
    assert.ok(fixed === chatId('ムニン', 'u_hakosuu', 'work') && /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/.test(fixed) && fixed !== chatId('フギン', 'u_hakosuu', 'work'));
    const at = gadget.seen.length; // 同じ単位の別の会話を2つ同時に送る → 同じチャットで1件ずつ
    const two = await Promise.all(['並び1', '並び2'].map((text) => p.do('wk_chat_send', { unit_id: 'u_hakosuu', ai: 'ムニン', text }))); await sleep(300);
    assert.strictEqual(gadget.seen.length, at + 1); for (const x of two) await idle(p, x.request_id, '並び');
    assert.ok(gadget.seen.slice(at).every((x) => x.session_id === fixed) && gadget.seen.length === at + 2);
    await p.do('wk_chat_send', { request_id: id, ai: 'ムニン', text: '間に別の会話' }); await p.until(() => p.of(id, 'text').length === 6, '間'); await idle(p, id, '間');
    assert.ok(/相談です/.test(gadget.seen.at(-1).message), '別の会話が間に入ったら全文を渡す');
    ok('E7b. Museのチャットは単位ごとに固定。同じ単位の会話は1件ずつ送り、別の会話が間に入ったら文脈を渡し直す');

    const { request_id: c } = await p.do('wk_chat_send', { unit_id: 'u_hakosuu', text: 'コードを作ってください' });
    await p.until(() => p.of(c, 'text').at(-1)?.who === 'Antigravity', '直接の振り分け'); await idle(p, c, '振り分け後');
    assert.ok(p.of(c, 'note').some((x) => /ムニンが Antigravity に振り分けました（コード制作）/.test(x.text)) && !p.of(c, 'text').some((x) => x.who === 'ムニン') && !t.board.posts.some((x) => x.id === c));
    const { request_id: g } = await p.do('wk_chat_send', { unit_id: 'u_hakosuu', text: '相談したいです' });
    await p.until(() => p.home[g] && p.home[g].assignee === 'Gemini' && p.home[g].status === '作業中', 'Geminiへ');
    ok('E8. おまかせもムニンが直接振り分ける。コード制作の宣言が無い振り分けは断られ、直してから通る');

    await p.do('wk_chat_send', { request_id: id, ai: 'ムニン', text: '送信カードテスト' }); await p.until(() => p.home[id].pending_gate, 'カード');
    const { request_id: q } = await p.do('wk_chat_send', { unit_id: 'u_hakosuu', ai: 'ムニン', text: '無言テスト' }); await idle(p, q, '無言');
    assert.ok(p.of(q, 'note').some((x) => /返答を受け取れませんでした/.test(x.text)));
    const { request_id: z } = await p.do('wk_chat_send', { unit_id: 'u_hakosuu', ai: 'ムニン', text: '止める' }); await p.until(() => p.partials.find((x) => x.request_id === z), '開始');
    await p.do('wk_chat_stop', { request_id: z }); await idle(p, z, '停止'); await sleep(300); assert.strictEqual(p.of(z, 'text').length, 1);
    await w0(k, gadget);
    ok('E9. ガジェットでも承認カード・停止ボタン・返答が無いときの表示が働く。待ち受けは残らない');

    const check = (agents) => { const f = path.join(dir, 'c.json'); fs.writeFileSync(f, JSON.stringify({ api: 'http://x', agents })); return require('child_process').spawn(process.execPath, [path.join(__dirname, '../agent-server/server.mjs'), '--check', '--config', f, '--key', path.join(k.dir, 'key')]); };
    const say = (agents) => new Promise((r) => { let s = ''; const c = check(agents); c.stdout.on('data', (d) => { s += d; }); c.on('close', () => r(s)); });
    const gad = (socket, x) => ({ type: 'muse_gadget', socket, ...x });
    assert.ok(/起動できます  ムニン → Museガジェット/.test(await say({ 'ムニン': gad(sock) })));
    assert.ok(/起動できません  ムニン .*本人のアカウントで動いています/.test(await say({ 'ムニン': gad(own) })));
    assert.ok(/起動できません  ムニン .*名前が設定と違います/.test(await say({ 'ムニン': gad(sock, { muse_name: '別のMuse' }) })));
    assert.ok(/起動できません  フギン .*同じガジェット/.test(await say({ 'フギン': gad(sock), 'ムニン': gad(sock) })));
    assert.ok(/起動できません  Grok .*フギンとムニンだけ/.test(await say({ Grok: gad(sock) })) && /起動できません  ムニン .*ソケットがありません/.test(await say({ 'ムニン': gad(path.join(dir, 'none')) })));
    ok('E10. 本人のアカウントで動くガジェット・アカウントの取り違え・2席での共用は起動しない');
  } finally { await t.end(); gadget.close(); mineOwn.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}
/** Claudeアプリの待機（MCP Tasks, 2026-07-28） */
async function waiting(w, o, old) {
  const M = 'io.modelcontextprotocol/', T = M + 'tasks';
  let n = 0;
  const rpc = async (method, params = {}, { key = KEYS.Claude, tasks = true, version = '2026-07-28', headers = {} } = {}) => {
    const r = await fetch(w.url + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': version, 'Mcp-Method': method, ...(method === 'tools/call' ? { 'Mcp-Name': params.name } : {}), ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params: { ...params, _meta: { [M + 'protocolVersion']: version, [M + 'clientInfo']: { name: 't', version: '1' }, [M + 'clientCapabilities']: tasks ? { extensions: { [T]: {} } } : {} } } }) });
    return { status: r.status, ...(await r.json()) };
  };
  const tool = (name, args, opt) => rpc('tools/call', { name, arguments: args || {} }, opt).then((r) => r.result), get = (taskId, opt) => rpc('tasks/get', { taskId }, opt);
  const seat = () => o.agents.agents.find((a) => a.ai === 'Claude').wait, items = (t) => JSON.parse(t.slice(t.indexOf('\n['), t.lastIndexOf(']') + 1));

  const d = (await rpc('server/discover')).result;
  assert.ok(d.resultType === 'complete' && d.supportedVersions.includes('2026-07-28') && d.capabilities.extensions[T] && d.ttlMs >= 0 && d.cacheScope === 'private');
  const bad = await rpc('server/discover', {}, { version: '1900-01-01' }); assert.deepStrictEqual([bad.status, bad.error.code], [400, -32022]);
  assert.strictEqual((await rpc('tools/list', {}, { headers: { 'Mcp-Method': 'x' } })).error.code, -32020);
  assert.ok(!(await rpc('tools/list', {}, { key: KEYS.Gemini })).result.tools.some((t) => t.name === 'work_wait'));
  assert.ok(/待機できない/.test((await tool('work_wait', {}, { tasks: false })).content[0].text) && !seat());
  assert.ok(/待機できない/.test((await old.callTool({ name: 'work_wait', arguments: {} })).content[0].text));

  const t = await tool('work_wait');
  assert.ok(t.resultType === 'task' && t.status === 'working' && t.ttlMs === null && t.pollIntervalMs >= 1000 && !('content' in t));
  await o.until(() => seat() && seat().state === 'waiting', '待機の表示');
  assert.strictEqual((await get(t.taskId)).result.status, 'working');
  const { request_id: id } = await o.do('wk_chat_send', { unit_id: 'u_report', ai: 'Claude', text: '待機中に届く相談' });
  const g = (await get(t.taskId)).result; assert.deepStrictEqual([g.resultType, g.status, g.result.isError], ['complete', 'completed', false]);
  const [it] = items(g.result.content[0].text); assert.ok(it.request_id === id && /待機中に届く相談/.test(it.conversation));
  await o.until(() => seat().state === 'taken', '考え中の表示');
  assert.strictEqual((await get(t.taskId)).result.result.content[0].text, g.result.content[0].text, '結果は取り直せる');
  assert.ok(!(await tool('work_reply', { request_id: id, version: it.version, text: '待機からの返答です。' })).isError); await idle(o, id, '待機の返答');
  ok('E2b. Claudeアプリが待機していれば、送るだけで依頼が渡り、返答が会話に載る（MCP Tasks）');

  const a = await tool('work_wait'), b = await tool('work_wait');
  assert.ok(/別の会話が待機を引き継ぎました/.test((await get(a.taskId)).result.result.content[0].text) && (await get(b.taskId)).result.status === 'working');
  assert.strictEqual((await get('wait-x')).error.code, -32602); assert.strictEqual((await get(b.taskId, { key: KEYS.Gemini })).error.code, -32601);
  const { request_id: skip } = await o.do('wk_chat_send', { unit_id: 'u_report', ai: 'Claude', text: '答えない相談' });
  assert.strictEqual((await get(b.taskId)).result.status, 'completed');
  const c = await tool('work_wait'); assert.strictEqual(c.resultType, 'task', '答えなかった依頼を何度も渡さない');
  await o.do('wk_chat_send', { request_id: skip, ai: 'Claude', text: '追記' }); assert.strictEqual((await get(c.taskId)).result.status, 'completed');
  const e = await tool('work_wait'); await rpc('tasks/cancel', { taskId: e.taskId });
  assert.strictEqual((await get(e.taskId)).result.status, 'cancelled'); await o.until(() => !seat(), '待機の終了');
  const [left] = items((await tool('work_inbox')).content[0].text); await tool('work_reply', { request_id: skip, version: left.version, text: '返答' }); await idle(o, skip, '片付け');
  let end; for (let i = 0; i < 40 && !end; i++) { const { request_id: r } = await o.do('wk_chat_send', { unit_id: 'u_report', ai: 'Claude', text: '続き' + i }); const x = await tool('work_wait'); if (x.content && /待機を終えてください/.test(x.content[0].text)) end = i; const y = items((await tool('work_inbox')).content[0].text)[0]; await tool('work_reply', { request_id: r, version: y.version, text: 'はい' }); }
  assert.strictEqual(end, 30);
  ok('E2c. 待機は席に1つ。新しい会話が引き継ぎ、30回で区切る。同じ依頼を何度も渡さず、使用量を無駄にしない');
}
async function w0(h, gadget) { for (let i = 0; i < 40 && gadget.open.size; i++) await sleep(50); assert.strictEqual(gadget.open.size, 0, '残った接続' + h.log()); }

(async () => {
  for (const [k, f] of [['a', groupA], ['b', groupB], ['c', groupC], ['d', groupD], ['e', groupE]]) if (!only || only === k) await f();
  console.log(ok.n + ' 件 ok');
  process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
