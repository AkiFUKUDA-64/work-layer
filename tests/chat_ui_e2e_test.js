// 会話画面の通し試験（実Chrome ＋ 本物のworkerd ＋ 常駐サーバー ＋ 偽のAI）。すべて架空データ。
'use strict';
const fs = require('fs'), path = require('path'), assert = require('assert');
const { launch } = require('./browser');
const { servePage, startWorker, KEYS } = require('./worker_runtime');
const { startAgents } = require('./agent_server');
const startBoard = require('./fakes/board');
const ok = (s) => { ok.n = (ok.n || 0) + 1; console.log('  ok  ' + s); };
const SHOT = process.env.SHOT_DIR;

(async () => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const w = await startWorker({ origin: 'http://127.0.0.1:' + (port + 1), port });
  const page = await servePage({ backend: 'worker', apiUrl: w.url, port: port + 1, entry: 'index.html' });
  let h = null, b = null;
  try {
    const login = (await w.post({ action: 'login', params: { credential: 'VALID_FAKE_TOKEN' } })).data;
    const old = (await w.post({ action: 'wk_submit', key: login.key, params: { unit_id: 'u_lms', body: '【架空】以前の画面で作った依頼' } })).data.request.id;
    b = await launch(page.url);
    const shot = async (n) => { if (SHOT) { await new Promise((r) => setTimeout(r, 250)); await b.shot(path.join(SHOT, n + '.png')); } };
    const size = (width, mobile) => b.send('Emulation.setDeviceMetricsOverride', { width, height: mobile ? 844 : 840, deviceScaleFactor: SHOT ? 2 : 1, mobile: !!mobile });
    const text = () => b.js(`document.getElementById('timeline').innerText`);
    const say = async (t, ai) => { await b.js(`(() => { ${ai == null ? '' : `document.getElementById('aiSel').value = ${JSON.stringify(ai)};`} const i = document.getElementById('input'); i.value = ${JSON.stringify(t)}; i.dispatchEvent(new Event('input')); })()`); await b.until(`!document.getElementById('sendBtn').disabled && document.getElementById('sendBtn').dataset.mode === 'send'`); await b.js(`document.getElementById('sendBtn').click()`); };
    const fresh = (unit) => b.js(`(() => { document.getElementById('newBtn').click(); const s = document.getElementById('unitSel'); s.value = '${unit}'; s.dispatchEvent(new Event('change')); })()`).then(() => new Promise((r) => setTimeout(r, 60)));
    const idle = () => b.until(`document.querySelector('.row[aria-current] .st') && !/作業中|開始待ち|返事待ち|許可待ち/.test(document.querySelector('.row[aria-current] .st').textContent) && !document.getElementById('think')`, 15000, '終了');

    await b.until(`document.readyState === 'complete' && !!window.App`);
    assert.ok(await b.js(`!document.getElementById('loginView').hidden`));
    await b.js(`localStorage.setItem('worklayer_session_worker', '${JSON.stringify(login)}')`);
    if (SHOT) await size(1280);
    await b.send('Page.reload');
    await b.until(`document.querySelectorAll('.row').length === 1`);
    await b.until(`/常駐サーバーがつながっていません/.test(document.getElementById('banner').innerText)`);
    h = await startAgents(w.url); await startBoard(w);
    await b.until(`document.getElementById('banner').hidden`, 10000, '接続');
    ok('1. 一覧・会話・入力欄だけの画面が開き、常駐サーバーの切断と接続が分かる');

    await fresh('u_materials');
    const t = await b.js(`new Promise((res) => {
      document.getElementById('aiSel').value = 'フギン';
      const i = document.getElementById('input'); i.value = '長文テスト'; i.dispatchEvent(new Event('input'));
      requestAnimationFrame(() => requestAnimationFrame(() => { const t0 = performance.now(), r = {}; document.getElementById('sendBtn').click();
        (function chk() { const d = performance.now() - t0;
          if (r.mine == null && document.querySelector('.mine')) r.mine = d;
          if (r.think == null && document.getElementById('think')) r.think = d;
          if (document.querySelector('.say')) { r.say = d; return res(r); }
          if (d > 15000) return res(r); requestAnimationFrame(chk); })(); })); })`);
    assert.ok(t.mine < 100 && t.think && t.say, JSON.stringify(t));
    console.log(`      送信→自分の発言 ${Math.round(t.mine)}ms → 「考え中」${Math.round(t.think)}ms → 返答の書き始め ${Math.round(t.say)}ms（手元・通信の遅れなし）`);
    assert.strictEqual(await b.js(`document.getElementById('sendBtn').getAttribute('aria-label')`), 'AIを止める');
    await idle();
    assert.strictEqual(await b.js(`document.querySelectorAll('.say').length`), 1);
    ok('2. 送信直後に表示、考え中、書きながら返答。動作中は送信ボタンが停止ボタンになる');

    await say('許可テスト');
    await b.until(`!!document.querySelector('[data-ask="allow"]')`, 10000, '許可カード');
    assert.ok(/touch made\.txt/.test(await text())); await shot('1_操作の許可');
    await b.js(`document.querySelector('[data-ask="allow"]').click()`); await idle();
    assert.ok(fs.existsSync(path.join(h.dir, 'u_materials/made.txt')) && /許可しました/.test(await text()));
    ok('3. 普通の操作は会話の中のカードで許可できる');

    fs.writeFileSync(path.join(h.dir, 'u_materials/wrangler'), '#!/bin/sh\necho x >> deployed.txt\n', { mode: 0o755 });
    await say('反映テスト');
    await b.until(`!!document.querySelector('[data-gate="approve"]')`, 10000, '承認カード'); await b.until(`!document.getElementById('think')`);
    assert.ok(!fs.existsSync(path.join(h.dir, 'u_materials/deployed.txt'))); await shot('2_承認ゲート');
    await b.js(`document.querySelector('[data-gate="approve"]').click()`);
    await b.until(`!document.querySelector('[data-gate="approve"]')`, 5000); await idle();
    const end = Date.now() + 8000; while (!fs.existsSync(path.join(h.dir, 'u_materials/deployed.txt')) && Date.now() < end) await new Promise((r) => setTimeout(r, 30));
    assert.ok(fs.existsSync(path.join(h.dir, 'u_materials/deployed.txt'))); await idle();
    ok('4. 本番反映は承認カード。承認すると実行される');

    await fresh('u_lms'); await say('長い作業');
    await b.until(`!!document.querySelector('[data-ask="allow"]')`, 10000); await b.js(`document.querySelector('[data-ask="allow"]').click()`);
    await b.until(`document.getElementById('sendBtn').dataset.mode === 'stop'`); await b.js(`document.getElementById('sendBtn').click()`);
    await b.until(`/本人が止めました/.test(document.getElementById('timeline').innerText)`);
    ok('5. 停止ボタンで止まる');

    await fresh('u_lms'); await say('<img src=x onerror=window.__xss=1> **太字** `code`'); await idle();
    assert.ok(!(await b.js(`!!window.__xss || !!document.querySelector('#timeline img')`)));
    await say('電話 090-1234-5678'); await b.until(`/個人情報/.test(document.getElementById('banner').innerText)`);
    assert.strictEqual(await b.js(`document.getElementById('input').value`), '電話 090-1234-5678');
    ok('6. 文面をHTMLとして動かさない。個人情報は保存前に断り、入力は手元に残る');

    await b.js(`document.querySelector('.row[data-id="${old}"]').click()`);
    await b.until(`/以前の画面で作った依頼/.test(document.getElementById('timeline').innerText)`);
    await say('続きをお願いします', 'フギン'); await b.until(`document.querySelectorAll('.say').length === 1`, 10000); await idle();
    ok('7. 以前の依頼も、メッセージを送れば会話で続けられる');

    await fresh('u_hakosuu');
    const seats = await b.js(`[...document.querySelectorAll('#aiSel optgroup')].map((g) => [g.label, [...g.querySelectorAll('option')].map((o) => o.textContent)])`);
    assert.deepStrictEqual(seats, [['コード制作', ['Antigravity — agy', 'Claude Code — claude']], ['調査・文案・相談', ['Gemini席 — Geminiアプリ', 'Claude席 — Claudeアプリ', 'ムニン — 掲示板']]]);
    assert.strictEqual(await b.js(`document.getElementById('aiSel').value`), '');
    await b.js(`(() => { const s = document.getElementById('aiSel'); s.value = 'Antigravity'; s.dispatchEvent(new Event('change')); })()`);
    await b.until(`/コード制作専用/.test(document.getElementById('input').placeholder)`); await shot('7_Antigravity');
    await say('小さな関数を作って'); await b.until(`/コードを作りました/.test(document.getElementById('timeline').innerText)`, 10000); await idle();
    assert.strictEqual(await b.js(`document.getElementById('aiSel').value`), '');
    await fresh('u_report');
    await say('Claudeとして相談', 'Claude'); await b.until(`!!document.querySelector('[data-app=app]')`); await shot('8_Claude席');
    const link = await b.js(`document.querySelector('[data-app=app]').href`), rid = await b.js(`document.querySelector('.row[aria-current]').dataset.id`);
    assert.ok(link.startsWith('claude://claude.ai/new?q=') && decodeURIComponent(link).includes(rid) && !decodeURIComponent(link).includes('Claudeとして相談'));
    const inbox = (await w.ai('Claude', 'wk_inbox', {})).data.items.find((x) => x.request_id === rid);
    assert.ok((await w.ai('Claude', 'wk_reply', { request_id: rid, version: inbox.version, text: 'アプリからの返答' })).ok);
    await b.until(`/アプリからの返答/.test(document.getElementById('timeline').innerText) && !document.querySelector('[data-app]')`); await idle();
    // 待機中なら、開かずに届く（MCP Tasks）
    const M = 'io.modelcontextprotocol/', mcp = (method, params) => fetch(w.url + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + KEYS.Claude, 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': method, ...(params.name ? { 'Mcp-Name': params.name } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: { [M + 'protocolVersion']: '2026-07-28', [M + 'clientCapabilities']: { extensions: { [M + 'tasks']: {} } } } } }) }).then((r) => r.json());
    const task = (await mcp('tools/call', { name: 'work_wait', arguments: {} })).result.taskId;
    await b.until(`/Claude席 — Claudeアプリ（待機中）/.test(document.getElementById('aiSel').innerText)`);
    await say('待機中の相談', 'Claude'); await b.until(`/Claude席が受け取り中/.test(document.getElementById('timeline').innerText)`); assert.ok(!await b.js(`!!document.querySelector('[data-app]')`));
    await mcp('tasks/get', { taskId: task }); await b.until(`/Claude席が考え中/.test(document.getElementById('timeline').innerText)`); await shot('8a_Claude待機');
    const box = await w.ai('Claude', 'wk_inbox', {}); assert.ok((await w.ai('Claude', 'wk_reply', { request_id: rid, version: box.data.items.find((i) => i.request_id === rid).version, text: '待機からの返答' })).ok);
    await b.until(`/待機からの返答/.test(document.getElementById('timeline').innerText)`); await idle();
    await say('Geminiとして相談', 'Gemini'); await b.until(`!!document.querySelector('[data-app=copy]')`);
    assert.strictEqual(await b.js(`document.querySelector('[data-app=copy]').href`), 'https://gemini.google.com/app');
    await b.js(`window.__copied = ''; Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: (t) => { window.__copied = t; return Promise.resolve(); } } }); document.querySelector('[data-app=copy]').addEventListener('click', (e) => e.preventDefault()); document.querySelector('[data-app=copy]').click()`);
    assert.ok(await b.js(`window.__copied.includes('Geminiとして相談') && window.__copied.includes('アプリからの返答') && window.__copied.includes('${rid}')`)); await shot('8b_Gemini席');
    await b.js(`document.querySelector('.card details').open = true; document.querySelector('[data-paste=text]').value = '電話 090-1234-5678'; document.querySelector('[data-paste=send]').click()`);
    await b.until(`/個人情報/.test(document.getElementById('banner').innerText)`); assert.strictEqual(await b.js(`document.querySelector('[data-paste=text]').value`), '電話 090-1234-5678');
    await shot('8c_貼り付け'); await b.js(`document.querySelector('[data-paste=text]').value = '**貼り付けた**返答'; document.querySelector('[data-paste=send]').click()`);
    await b.until(`/貼り付けた返答/.test(document.getElementById('timeline').innerText) && !document.querySelector('[data-app]')`); await idle();
    ok('7b. 席と起動先を分けて表示。Antigravity・Claude Codeは自動で選ばれず、送った後はおまかせに戻る');

    // 記憶: 2つのサイドチャットで同じ記憶を使うと、つながり・索引・候補が画面に出る
    await fresh('u_lms'); await say('記憶テスト', 'フギン'); await b.until(`/記憶の候補を出しました/.test(document.getElementById('timeline').innerText)`, 10000); await idle();
    const seen = () => w.post({ action: 'wk_graph', key: login.key, params: {} }).then((r) => r.data);
    for (let i = 0; i < 100 && !(await seen()).memories.length; i++) await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual((await seen()).memories.length, 1);
    await w.ai('フギン', 'wk_propose', { unit_id: 'u_lms', summary: '<img src=x onerror=window.__xss=1> 見送る候補', body: '架空の詳細' });
    for (const [unit, ai] of [['u_lms', 'フギン'], ['u_hakosuu', 'Claude Code']]) { await fresh(unit); await say('記憶を使うテスト', ai); await b.until(`/記憶を参照: M001/.test(document.getElementById('timeline').textContent) `, 10000); await idle(); }
    await b.js(`document.getElementById('memBtn').click()`); const mem = () => b.js(`document.getElementById('memView').innerText`);
    await b.until(`!!document.querySelector('.mem-table')`, 10000, '強さの表');
    assert.ok(/1\.00/.test(await mem())); await shot('9_記憶_つながり');
    await b.js(`document.querySelector('.mem-graph [data-chat=u_lms]').dispatchEvent(new MouseEvent('click'))`);
    await b.until(`/M001 /.test(document.querySelector('.mem-used').innerText)`);
    await b.js(`document.querySelector('[data-tab=index]').click()`); await b.js(`document.querySelector('.mem-item').open = true`);
    await b.until(`/60分ごと/.test(document.querySelector('.mem-body').innerText)`); await shot('10_記憶_索引');
    // 事実: はじめは今日有効なものだけ。日付を変えるとその時点が出る
    await w.ai('ムニン', 'wk_fact', { facts: [{ subject: 'u_lms', predicate: '決まり', topic: '同期の間隔', object: '架空90分', valid_from: '2026-01-01', source: ['M001'] }, { subject: 'u_lms', predicate: '決まり', topic: '同期の間隔', object: '架空60分', valid_from: '2026-06-01', source: ['M001'] }] });
    await b.js(`document.querySelector('[data-tab=facts]').click()`); await b.until(`!!document.querySelector('.mem-fact')`, 10000, '事実');
    const factText = () => b.js(`[...document.querySelectorAll('.mem-fact')].map((x) => x.innerText).join('|')`);
    assert.ok(/架空60分/.test(await factText()) && !/架空90分/.test(await factText())); await shot('10b_記憶_事実');
    await b.js(`(() => { const i = document.querySelector('[data-when]'); i.value = '2026-03-01'; i.dispatchEvent(new Event('change')); })()`);
    assert.ok(/架空90分/.test(await factText()) && !/架空60分/.test(await factText()));
    await b.js(`(() => { const i = document.querySelector('[data-when]'); i.value = ''; i.dispatchEvent(new Event('change')); document.querySelector('[data-ended]').click(); })()`);
    assert.ok(/終了: .*架空90分/.test(await factText()) && /架空60分/.test(await factText())); await shot('10c_記憶_終わった事実');
    if (SHOT) { await size(390, true); await shot('11b_事実_スマホ'); await size(1280); }
    await b.js(`document.querySelector('[data-tab=cand]').click()`); await mem();
    assert.ok(!(await b.js(`!!window.__xss`)));
    if (SHOT) { await b.js(`document.querySelector('[data-tab=graph]').click()`); await size(390, true); await shot('11_記憶_スマホ'); await size(1280); }
    await b.js(`document.querySelector('.row').click()`);
    assert.ok(await b.js(`document.getElementById('memView').hidden && !document.getElementById('chatView').hidden`));
    ok('7c. 記憶: サイドチャットどうしの共有が線と表で出て、事実は時点で切り替わり、索引から本文を読める。会話を選ぶと戻る');

    const tips = () => b.js(`[...document.querySelectorAll('.row')].filter((x) => /AI活用カード/.test(x.innerText)).length`);
    await fresh('u_aitips'); await say('【架空】1通目'); await b.until(`document.getElementById('headName').textContent === 'AI活用カード'`, 10000, '題名');
    await b.js(`document.getElementById('newBtn').click(); (() => { const i = document.getElementById('input'); i.value = '書きかけ'; const s = document.getElementById('unitSel'); s.value = 'u_aitips'; s.dispatchEvent(new Event('change')); })()`);
    await b.until(`document.querySelectorAll('.mine').length === 1 && document.getElementById('headName').textContent === 'AI活用カード'`, 10000, '今ある会話へ移る');
    assert.strictEqual(await b.js(`document.getElementById('input').value`), '書きかけ');
    await say('【架空】2通目'); await b.until(`document.querySelectorAll('.mine').length === 2`, 10000, '同じ会話に続く');
    await new Promise((r) => setTimeout(r, 300)); assert.strictEqual(await tips(), 1); await shot('12_AI活用カード');
    ok('7d. AI活用カードは「新しい会話」から何度送っても1つだけ。書きかけの文章も引き継ぐ');

    await b.js(`window.confirm = () => true; document.getElementById('stopAll').click()`);
    await b.until(`/すべて停止中/.test(document.getElementById('banner').innerText)`);
    await b.js(`document.querySelector('#banner button').click()`); await b.until(`document.getElementById('banner').hidden`);
    ok('8. 一覧の下から全停止と再開ができる');

    const first = await b.js(`[...document.querySelectorAll('.row')].find((x) => /授業資料/.test(x.innerText)).dataset.id`);
    await b.js(`document.querySelector('.row[data-id="${first}"]').click()`); await b.until(`document.querySelectorAll('.say').length > 2`);
    await shot('3_会話');
    if (SHOT) { await b.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] }); await shot('4_会話_暗い配色'); }
    for (const [px, m] of [[1280, false], [390, true]]) {
      await size(px, m); await new Promise((r) => setTimeout(r, 100));
      assert.ok(await b.js(`document.documentElement.scrollWidth <= innerWidth`), px + 'px 横はみ出し');
    }
    await shot('5_スマホ_会話');
    await b.js(`document.getElementById('backBtn').click()`);
    assert.ok(await b.js(`document.querySelector('.side').offsetWidth === innerWidth && document.getElementById('chatView').offsetWidth === 0`)); await shot('6_スマホ_一覧');
    ok('9. 1280px・390pxとも横はみ出しなし。スマホは一覧と会話を1画面ずつ');
    assert.deepStrictEqual(b.errors.filter((e) => !/favicon|accounts\.google/.test(e)), []);
    ok('10. 画面のエラー0件（本番と同じCSP）');
    console.log(ok.n + ' 件 ok');
  } finally { if (b) b.close(); page.server.close(); if (h) await h.close(); await w.mf.dispose(); }
  process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
