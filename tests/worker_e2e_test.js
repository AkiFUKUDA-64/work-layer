// Cloudflare版の通し試験（本物の実行環境 workerd ＋ 実Chrome）。すべて架空データ。
// 実行: (cd worker && npm ci) && node tests/worker_e2e_test.js
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const { launch } = require('./browser');
const { servePage, startWorker, aiSocket } = require('./worker_runtime');

let pass = 0;
const ok = (s) => { pass++; console.log('  ok  ' + s); };
const SHOT = process.env.SHOT_DIR;

(async () => {
  const persist = fs.mkdtempSync(path.join(os.tmpdir(), 'wk-do-'));
  let w, page, b;
  try {
    const port = 20000 + Math.floor(Math.random() * 20000);
    w = await startWorker({ origin: 'http://127.0.0.1:' + (port + 1), persist, port });
    page = await servePage({ backend: 'worker', apiUrl: w.url, port: port + 1 });

    // ---- 入口の防御 ----
    assert.strictEqual((await fetch(w.url + '/', { method: 'POST', body: '{}', headers: { Origin: 'https://evil.example' } })).status, 403);
    assert.strictEqual(await w.post({ action: 'wk_home', key: 'f'.repeat(96) }), null);
    assert.strictEqual((await w.post({ action: 'login', params: { credential: 'BAD' } })).code, 'LOGIN_FAILED');
    assert.strictEqual((await w.ai('フギン', 'wk_decide', {})).code, 'FORBIDDEN_AI_KEY');
    assert.strictEqual((await w.admin('export', {}, 'x'.repeat(40))).status, 403);
    assert.strictEqual(await (await aiSocket(w.url, 'ムニン', 'z'.repeat(40))).closed, 4401);
    ok('1. 許可外の画面・無効セッション・不正ログイン・AI鍵での判断・誤った移行鍵・誤ったAI鍵の接続を拒否');

    const login = await w.post({ action: 'login', params: { credential: 'VALID_FAKE_TOKEN' } });
    assert.ok(login.ok, JSON.stringify(login));
    assert.strictEqual((await w.post({ action: 'wk_bridge_rules', key: login.data.key })).data.connected, true);
    ok('2. Googleログイン検証と管理API連携（応答待ちの外部通信）が動く');

    b = await launch(page.url);
    await b.until(`document.readyState === 'complete' && !!window.api`);
    await b.js(`localStorage.setItem('worklayer_session_worker', '${JSON.stringify(login.data)}')`);
    await b.send('Page.reload');
    await b.until(`document.getElementById('headerSync').textContent === '即時同期' && !!document.getElementById('wkOpenComp')`);
    ok('3. 画面が即時同期でつながる（本番と同じCSPのまま）');

    // ---- 送信 → 受領 → AIが受け取り → 進捗 → 承認 ----
    const munin = await aiSocket(w.url, 'ムニン'), hugin = await aiSocket(w.url, 'フギン');
    await munin.until((m) => m.type === 'inbox');
    await b.js(`document.getElementById('wkOpenComp').click()`);
    b.requests.length = 0;
    const t = await b.js(`new Promise((res) => {
      document.getElementById('wkNewUnit').value = 'u_ikkatsu';
      document.getElementById('wkNewBody').value = '【架空】通し試験の依頼';
      const r = {}, t0 = performance.now();
      document.getElementById('wkCompSend').click();
      (function chk() {
        const row = document.querySelector('.wk-req-row'), th = document.getElementById('wkThinking'), d = performance.now() - t0;
        if (r.shown == null && th && row) r.shown = d;
        if (r.ack == null && row && !row.dataset.req.startsWith('tmp_')) r.ack = d;
        if (r.ack != null && th && /考え中/.test(th.innerText)) { r.thinking = d; return res(r); }
        if (d > 4000) return res(r);
        requestAnimationFrame(chk);
      })();
    })`);
    assert.ok(t.shown < 100 && t.ack < 1000 && t.thinking, JSON.stringify(t));
    const inbox = await munin.until((m) => m.items && m.items.length);
    const rid = inbox.items[0].id;
    assert.ok(inbox.items[0].progress_md.includes('一括管理'));
    assert.strictEqual(await b.js(`document.querySelectorAll('.wk-req-row').length`), 1, '仮表示と本物が二重に出ない');
    ok(`4. 送信→考え中表示 ${Math.round(t.shown)}ms → 受領 ${Math.round(t.ack)}ms → ムニンの受け取りが画面に出る ${Math.round(t.thinking)}ms`);
    if (SHOT) await b.shot(path.join(SHOT, 'thinking.png'));

    const seen = async (fn, expr) => {
      await b.js(`window.__t = null; (function chk() { if (${expr}) window.__t = performance.timeOrigin + performance.now(); else requestAnimationFrame(chk); })()`);
      const s = performance.timeOrigin + performance.now();
      const r = await fn();
      assert.ok(r.ok, JSON.stringify(r));
      return [r, Math.round(await b.until('window.__t', 3000, expr) - s)];
    };
    const [, ms1] = await seen(() => w.ai('ムニン', 'wk_route', { request_id: rid, assignee: 'フギン' }), `/フギンが考え中/.test(document.body.innerText)`);
    await hugin.until((m) => m.items && m.items.some((i) => i.id === rid));
    await w.ai('フギン', 'wk_next', { request_id: rid, start: true });
    const [, ms2] = await seen(() => w.ai('フギン', 'wk_progress', { request_id: rid, text: '差分を読んでいます' }), `/差分を読んでいます/.test((document.getElementById('wkThinking')||{}).innerText)`);
    ok(`5. AIの振り分け・進捗が画面へ自動反映（${ms1}ms・${ms2}ms、AIのAPI呼び出し開始から）`);

    // ---- 入力中でも他の場所は更新され、書きかけは消えない ----
    await b.js(`const i = document.getElementById('wkSideInput'); i.focus(); i.value = '書きかけの文章'; i.setSelectionRange(3, 3);`);
    const [gate, ms3] = await seen(() => w.ai('フギン', 'wk_gate', { request_id: rid, kind: 'deploy', target: '架空の本番反映', what_changes: '変更', audit_result: '監査OK', rollback: 'revert', content: 'bundle' }), `!!document.querySelector('[data-decide="approve"]')`);
    const typing = await b.js(`({ v: document.getElementById('wkSideInput').value, f: document.activeElement.id, c: document.getElementById('wkSideInput').selectionStart })`);
    assert.deepStrictEqual(typing, { v: '書きかけの文章', f: 'wkSideInput', c: 3 });
    ok(`6. 承認カードが入力中でも即時に出る（${ms3}ms）。書きかけ・カーソル位置は保たれる`);
    if (SHOT) await b.shot(path.join(SHOT, 'gate.png'));

    // ---- 判断 → AIへ即時に届く ----
    const nHugin = hugin.got.length;
    const d = await b.js(`new Promise((res) => {
      const r = {}, t0 = performance.now(), th = () => document.getElementById('wkThinking');
      document.querySelector('[data-decide="approve"]').click();
      (function chk() {
        const d = performance.now() - t0;
        if (r.shown == null && !document.querySelector('[data-decide="approve"]')) r.shown = d;
        if (th() && /フギンが考え中/.test(th().innerText)) { r.reflect = d; return res(r); }
        if (d > 4000) return res(r);
        requestAnimationFrame(chk);
      })();
    })`);
    assert.ok(d.shown < 100 && d.reflect, JSON.stringify(d));
    assert.ok(hugin.got.length > nHugin && hugin.got.at(-1).items.some((i) => i.id === rid));
    assert.strictEqual(await b.js(`document.getElementById('wkSideInput').value`), '書きかけの文章');
    const claim = await w.ai('フギン', 'wk_claim', { approval_id: gate.data.approval_id, content: 'bundle' });
    assert.strictEqual(claim.data.claimed, true);
    assert.strictEqual((await w.ai('フギン', 'wk_claim', { approval_id: gate.data.approval_id, content: 'bundle' })).code, 'ALREADY_USED');
    ok(`7. 承認→画面 ${Math.round(d.shown)}ms → 確定とフギンの受け取りまで ${Math.round(d.reflect)}ms。受領は1回だけ`);

    const calls = b.requests.map((r) => { try { return JSON.parse(r.body).action; } catch { return r.url; } });
    assert.strictEqual(calls.filter((c) => c === 'wk_home').length, 0, calls.join());
    assert.strictEqual(calls.filter((c) => /events/.test(c)).length, 0);
    ok('8. ここまで一覧の読み直し0回・中継ポーリング0回（すべてサーバーからの配信で反映）');

    // ---- 個人情報の拒否では入力を失わない ----
    await b.js(`document.getElementById('wkSideInput').value = '電話 090-1234-5678 へ'; document.getElementById('wkSideSend').click();`);
    await b.until(`/個人情報/.test(document.body.innerText) && document.getElementById('wkSideInput').value.includes('090')`);
    assert.strictEqual(await b.js(`[...document.querySelectorAll('.wk-req-row')].filter(r => r.dataset.req.startsWith('tmp_')).length`), 0);
    ok('9. 個人情報を含む送信は拒否され、仮表示は消え、書いた文章は入力欄に戻る');
    await b.js(`document.getElementById('wkSideInput').value = ''`);

    // ---- 切断 → 復帰で追いつく / 応答が失われた送信は二重登録しない ----
    await w.mf.dispose();
    await b.until(`document.getElementById('headerSync').textContent === '再接続中'`);
    w = await startWorker({ origin: page.url, persist, port });
    await w.ai('フギン', 'wk_next', { request_id: rid, start: true });
    const r2 = await w.ai('フギン', 'wk_report', { request_id: rid, result: '架空の結果' });
    assert.ok(r2.ok, JSON.stringify(r2));
    await b.until(`document.getElementById('headerSync').textContent === '即時同期'`, 15000);
    await b.until(`/フギンが内容を確認中|フギンへ受け渡し中/.test(document.body.innerText)`);
    ok('10. サーバー再起動後も台帳は残り、画面は自動で再接続して切断中の変化に追いつく');

    await b.js(`(() => { const f = window.fetch; let n = 0; window.fetch = (...a) => { const p = f(...a); return JSON.parse(a[1].body).action === 'wk_submit' && n++ === 0 ? p.then(() => { throw new TypeError('応答が失われた'); }) : p; }; })()`);
    await b.js(`document.getElementById('wkSideInput').value = '全く別の架空の送信テスト'; document.getElementById('wkSideSend').click();`);
    await b.until(`document.querySelector('.wk-req-row.active') && !document.querySelector('.wk-req-row.active').dataset.req.startsWith('tmp_') && !document.querySelector('.wk-spin')`);
    const home = (await w.post({ action: 'wk_home', key: login.data.key })).data;
    assert.strictEqual(home.requests.filter((r) => r.body === '全く別の架空の送信テスト').length, 1);
    ok('11. 応答だけ失われた送信は自動で送り直され、登録は1件だけ');

    // ---- 停止・通知 ----
    await b.js(`window.confirm = () => true; document.getElementById('wkGlobalStopBtn').click()`);
    await b.until(`!!document.getElementById('wkGlobalStopBanner') && !document.getElementById('wkThinking')`);
    for (let i = 0; i < 100 && !w.outbound.some((o) => o.url.endsWith('/general')); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(w.outbound.some((o) => o.url.endsWith('/general') && o.body.includes('全体停止')));
    assert.strictEqual((await w.ai('フギン', 'wk_verify', { request_id: rid, pass: true })).code, 'GLOBAL_STOPPED');
    await b.js(`document.getElementById('wkGlobalResumeBtn').click()`);
    await b.until(`!document.getElementById('wkGlobalStopBanner')`);
    ok('12. 全体停止が即時に効き、通知が送られ、再開できる');

    // ---- 移行入口: 使用中の台帳は上書きできない ----
    const exp = (await (await w.admin('export')).json()).data;
    assert.strictEqual((await w.admin('import', { ledger: exp })).status, 409);
    assert.strictEqual((await w.admin('import', { ledger: exp, replace: true })).status, 200);
    ok('13. 使用中の台帳への取り込みは拒否、明示した場合だけ入れ直す');

    // ---- 記録タブの実測表・スマホ幅 ----
    await b.js(`document.querySelector('[data-wktab="records"]').click()`);
    await b.until(`/送信→受領/.test((document.getElementById('wkTimings')||{}).innerText)`);
    await b.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await b.js(`document.querySelector('.wk-nav-bottom [data-wktab="home"]').click(); document.querySelector('.wk-req-row').click()`);
    await b.until(`!!document.querySelector('.mobile-open #wkThinking')`);
    assert.ok(await b.js(`document.documentElement.scrollWidth <= 390`));
    if (SHOT) await b.shot(path.join(SHOT, 'mobile.png'));
    ok('14. 反応時間の実測表が出る。幅390pxで考え中表示を含め横はみ出しなし');

    // ---- ログアウトで配信も止まる ----
    await w.post({ action: 'logout', key: login.data.key });
    await w.ai('ムニン', 'wk_next', {});
    await w.ai('ムニン', 'wk_memory', { unit_id: 'u_lms', summary: '架空の記憶' });
    await b.until(`!document.getElementById('loginView').classList.contains('hidden')`);
    ok('15. 失効したセッションには以後の変化を配信せず、ログイン画面へ戻す');

    const bad = b.errors.filter((e) => !/ERR_CONNECTION_REFUSED|WebSocket connection|ERR_NETWORK_CHANGED|ERR_EMPTY_RESPONSE|ERR_CONNECTION_RESET/.test(e)); // 10. で意図的に切断した分を除く
    assert.deepStrictEqual(bad, []);
    ok('16. 画面エラー0件');
    console.log(pass + ' 件 ok');
  } finally {
    if (b) b.close();
    if (page) page.server.close();
    if (w) await w.mf.dispose().catch(() => {});
    fs.rmSync(persist, { recursive: true, force: true });
  }
  process.exit(0);
})().catch((e) => { console.error('FAIL:', e.stack || e); process.exit(1); });
