// 常駐サーバーの通し試験: 本物のClaude CLI（通信先だけ偽物）＋偽ACP＋偽Muse ＋ 本物のworkerd。すべて架空データ。
// 実行: (cd worker && npm ci) && (cd agent-server && npm ci) && node tests/agent_server_test.js [組]   組 = a|b|c|d|e（省略で全部）
'use strict';
const fs = require('fs'), path = require('path'), assert = require('assert');
const { startWorker, WATCH_KEY, KEYS } = require('./worker_runtime');
const { startAgents, owner } = require('./agent_server');
const startBoard = require('./fakes/board');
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
    assert.deepStrictEqual(o.agents.agents.filter((a) => a.via).map((a) => [a.ai, a.via, a.launch]), [['Claude', 'app', 'Claudeアプリ'], ['ムニン', 'board', '掲示板']]);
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
    ok('A3. 続きの発言は同じセッションの続きになる');
    await o.do('wk_done', { request_id: id });
    await o.do('wk_chat_send', { request_id: id, ai: 'フギン', text: '完了後の質問' });
    await o.until(() => o.of(id, 'text').length === 6, '再開'); await idle(o, id, '再開後');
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
    assert.ok(/work_recall/.test(h.ai.seen.at(-2).system + h.ai.seen.at(-2).words) && /M001/.test(h.ai.seen.at(-2).system + h.ai.seen.at(-2).words));
    ok('D2. 次の会話へ索引が渡り、本文を開いた記憶だけが使用として記録される');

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
  const { h, o, end } = await setup();
  try {
    const of = (ai) => o.agents.agents.find((a) => a.ai === ai);
    assert.deepStrictEqual([of('Gemini').launch, of('Antigravity').launch, of('Claude Code').launch, of('Claude').launch], ['gemini', 'agy', 'claude', 'Claudeアプリ']);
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
    assert.ok(o.of(x, 'ask').length === 0 && !fs.existsSync(path.join(h.dir, 'u_report/acp.txt')));
    for (const u of o.units.values()) {
      if (u.assignees.includes('Antigravity')) assert.ok(u.assignees.includes('Gemini'), u.name);
      if (u.assignees.includes('Claude Code')) assert.ok(u.assignees.includes('Claude'), u.name);
    }
    ok('C3c. コード役がいる全単位にGemini／Claudeの席がある。Gemini席は編集・コマンドを実行できない');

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
    const agy = { type: 'acp', command: 'agy', args: ['acp'] }, gem = { type: 'acp', command: 'gemini', args: ['--acp'] }, cc = { type: 'claude' };
    assert.ok(!/起動できません/.test(check({ Gemini: gem, Antigravity: agy, 'Claude Code': cc })));
    assert.ok(/起動できません  Gemini .*Gemini CLIではありません/.test(check({ Gemini: agy })));
    assert.ok(/起動できません  Gemini .*Gemini CLIではありません/.test(check({ Gemini: cc })));
    assert.ok(/起動できません  Antigravity .*Gemini CLIになって/.test(check({ Antigravity: gem })));
    fs.unlinkSync(path.join(h.dir, 'gemini')); fs.symlinkSync(path.join(h.dir, 'agy'), path.join(h.dir, 'gemini'));
    assert.ok(/起動できません  Gemini .*別の担当と同じ/.test(check({ Gemini: gem, Antigravity: agy })));
    for (const x of [cc, gem, { type: 'acp', command: 'agy' }]) assert.ok(/起動できません  Claude /.test(check({ Claude: x })));
    assert.ok(/起動できません  ムニン .*別アカウント/.test(check({ 'ムニン': { type: 'claude' } })) && /起動できません  Gemini /.test(check({ Gemini: { type: 'claude_api' } })));
    assert.ok(/このPCでは起動しません  ムニン（掲示板/.test(check({ 'ムニン': { type: 'board' }, Gemini: gem })));
    assert.ok(/起動できません  Claude → Claude API（.*ログインしていません/.test(check({ Claude: { type: 'claude_api' } })));
    ok('C5. 起動先を取り違えた設定（別名のリンクも含む）では、その席を起動しない');
  } finally { await end(); }

  // 名前は gemini でも、中身がAntigravityなら何も頼まずに止める
  const t = await setup({ env: { FAKE_ACP_NAME: 'antigravity' } });
  try {
    const { request_id: id } = await t.o.do('wk_chat_send', { unit_id: 'u_report', ai: 'Gemini', text: '調べて' }); await idle(t.o, id, '偽物の検出');
    assert.ok(t.o.of(id, 'text').length === 1 && t.o.of(id, 'note').some((m) => /Gemini CLIだと確かめられない.*代用していません/.test(m.text)));
    ok('C6. 起動した相手がGemini CLIと名乗らなければ、依頼を送らずに止めて表示する');
  } finally { await t.end(); }
}

// Claude席: アプリのコネクタ（MCP）と、Claude APIの直接呼び出し。もう1つ、Muse方式の起動もここで確かめる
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
    assert.deepStrictEqual((await app.listTools()).tools.map((t) => t.name), ['work_inbox', 'work_reply', 'work_recall', 'work_remember', 'work_gate']);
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
    await app.close();
    ok('E3. アプリからも承認カード・個人情報での全体停止が効き、停止中は受け取れない');
  } finally { await end(); }

  const t = await setup({ agents: { Claude: { type: 'claude_api' }, 'フギン': { type: 'muse', command: path.join(__dirname, 'fakes/muse') } } });
  try {
    const { o: p, h: k } = t, of = p.agents.agents.find((a) => a.ai === 'Claude');
    assert.deepStrictEqual([of.ready, of.launch, of.via], [true, 'Claude API', undefined]);
    const send = async (text, id) => { const r = await p.do('wk_chat_send', id ? { request_id: id, ai: 'Claude', text } : { unit_id: 'u_report', ai: 'Claude', text }); return r.request_id; };
    const id = await send('長文テスト');
    await p.until(() => p.partials.find((x) => x.request_id === id), '書きかけ'); await idle(p, id, 'APIの返答');
    const s = k.ai.seen.at(-1);
    assert.ok(!/claude-cli|claude-code/i.test(s.headers['user-agent']) && !s.tools.some((x) => /Bash|Edit|Read/.test(x)));
    assert.deepStrictEqual(s.tools, ['work_gate', 'work_report', 'work_recall', 'work_remember', 'web_search', 'web_fetch']);
    await send('検索テスト', id); await p.until(() => /検索して確かめました.*example\.test/.test(p.of(id, 'text').at(-1).text), '検索'); await idle(p, id, '検索後');
    assert.ok(p.of(id, 'step').some((m) => m.text === 'Web検索: 架空の話題' && m.data.status === 'done'));
    const [x, y] = k.ai.seen.slice(-2).map((q) => q.body);
    assert.ok(y.messages.length === x.messages.length + 1 && y.messages[1].content[0].signature === 'sig-1' && /一つ目の文/.test(x.messages[0].content));
    ok('E4. Claude席をClaude APIで起動。Claude Codeを使わず、書きながら返答し、検索と続きの会話ができる');

    await send('送信カードテスト', id); await p.until(() => p.home[id].pending_gate, 'カード'); await p.until(() => p.home[id].chat.state === 'idle', '終了');
    const r = await send('断りテスト'); await idle(p, r, '断り');
    assert.ok(p.of(r, 'note').some((m) => /回答を控えました/.test(m.text)) && p.of(r, 'text').length === 1);
    const q = await send('長文テスト'); await p.until(() => p.partials.find((m) => m.request_id === q), '開始'); await p.do('wk_chat_stop', { request_id: q }); await idle(p, q, '停止');
    await sleep(300); assert.strictEqual(p.of(q, 'text').length, 1);
    ok('E5. Claude APIでも承認カード・停止ボタン・回答を控えたときの表示が働く');
    const { request_id: m } = await p.do('wk_chat_send', { unit_id: 'u_lms', ai: 'フギン', text: '相談' }); await idle(p, m, 'Muse');
    assert.strictEqual(p.of(m, 'text').at(-1).text, '承知しました。');
    ok('E6. フギンをMuse Codeで起動する設定でも会話できる');
  } finally { await t.end(); }

  const bad = await setup({ env: { ANTHROPIC_API_KEY: 'bad-key' }, agents: { Claude: { type: 'claude_api' } } });
  try {
    assert.strictEqual(bad.o.agents.agents.find((a) => a.ai === 'Claude').via, 'app');
    assert.ok(!bad.h.log().includes('bad-key'));
    ok('E7. Claude APIのログインが無効なら起動先にせず、Claudeアプリの返事を待つ形になる');
  } finally { await bad.end(); }
}

(async () => {
  for (const [k, f] of [['a', groupA], ['b', groupB], ['c', groupC], ['d', groupD], ['e', groupE]]) if (!only || only === k) await f();
  console.log(ok.n + ' 件 ok');
  process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
