// 送信 → 担当AIの見張りが受け取り、画面が「（担当AI）が考え中」になるまでを測る。実Chrome＋見張り用の部品（work_layer_ws.py）。すべて架空データ。
// 実行: (cd worker && npm ci) && node tests/ai_wait_test.js        … 手元の実行環境 workerd
// 本物のCloudflare上の試験用Workerで測るときは TARGET_URL / OWNER_KEY / HUGIN_KEY / MUNIN_KEY / PAGE_PORT を渡す（プロキシ経由なら NODE_USE_ENV_PROXY=1 も）
'use strict';
const path = require('path'), assert = require('assert');
const { spawn } = require('child_process');
const { launch } = require('./browser');
const { servePage, startWorker, KEYS } = require('./worker_runtime');
const N = Number(process.env.N || 10), REMOTE = process.env.TARGET_URL;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();

function watcher(url, ai, key) {
  const p = spawn('python3', ['-u', '-B', path.join(__dirname, '../worker/tools/work_layer_ws.py')], { env: { ...process.env, WORK_API: url, WORK_AI: ai, WORK_KEY: key, PYTHONIOENCODING: 'utf-8' } });
  const got = []; let buf = '', err = '';
  p.stdout.on('data', (c) => { const at = now(); buf += c; const l = buf.split('\n'); buf = l.pop(); l.forEach((x) => got.push({ at, item: JSON.parse(x) })); });
  p.stderr.on('data', (c) => { err += c; });
  return { got, stop: () => p.kill(), log: () => err, async until(id, status, ms = 10000) { const end = Date.now() + ms; for (;;) { const m = got.find((g) => g.item.id === id && (!status || g.item.status === status)); if (m) return m; if (Date.now() > end) throw new Error(ai + ' の見張りに届きません\n' + err); await sleep(3); } } };
}

(async () => {
  let w, page, b, hugin, munin;
  try {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const pagePort = Number(process.env.PAGE_PORT) || port + 1;
    let url = REMOTE, session = { key: process.env.OWNER_KEY, exp: Date.now() + 3600000 }, keys = { 'フギン': process.env.HUGIN_KEY, 'ムニン': process.env.MUNIN_KEY };
    if (!REMOTE) {
      w = await startWorker({ origin: 'http://127.0.0.1:' + pagePort, port });
      url = w.url; keys = KEYS;
      session = (await w.post({ action: 'login', params: { credential: 'VALID_FAKE_TOKEN' } })).data;
    }
    const ai = async (name, action, params) => (await fetch(url + '/', { method: 'POST', body: JSON.stringify({ action, ai: name, wkey: keys[name], params }) })).json();
    page = await servePage({ backend: 'worker', apiUrl: url, port: pagePort });
    hugin = watcher(url, 'フギン', keys['フギン']); munin = watcher(url, 'ムニン', keys['ムニン']);
    b = await launch(page.url);
    await b.until(`document.readyState === 'complete' && !!window.api`, 15000);
    await b.js(`localStorage.setItem('worklayer_session_worker', '${JSON.stringify(session)}')`);
    await b.send('Page.reload');
    await b.until(`document.getElementById('headerSync').textContent === '即時同期' && !!document.getElementById('wkOpenComp')`, 15000);
    await b.js(`window.confirm = () => false`);
    await sleep(1500);

    const out = { shown: [], ack: [], watch: [], think: [], mThink: [], mWatch: [] };
    const send = async (unit, who, i) => {
      await b.js(`document.getElementById('wkOpenComp').click()`);
      // 画面とこの試験の時計の差を毎回測る（往復が最も短かった回を採用）
      let gap = 0, best = 1e9;
      for (let k = 0; k < 8; k++) { const a = now(), t = await b.js('performance.now()'), z = now(); if (z - a < best) { best = z - a; gap = (a + z) / 2 - t; } }
      const r = await b.js(`new Promise((res) => {
        document.getElementById('wkNewUnit').value = '${unit}'; document.getElementById('wkNewBody').value = '【架空】着手待ち計測「${i}」';
        const t0 = performance.now(), r = { at: t0 };
        document.getElementById('wkCompSend').click();
        (function chk() {
          const d = performance.now() - t0, th = document.getElementById('wkThinking'), row = [...document.querySelectorAll('.wk-req-row')].find((e) => e.innerText.includes('計測「${i}」'));
          if (row && th && r.shown == null) r.shown = d;
          if (r.shown != null && !th && r.gone == null) { r.gone = d; r.goneView = (document.getElementById('wkRightPane') || {innerText: '欄なし'}).innerText.replace(/\\s+/g, ' ').slice(0, 200); }
          if (row && !row.dataset.req.startsWith('tmp_')) { if (r.ack == null) { r.ack = d; r.id = row.dataset.req; } if (th && th.innerText.includes('${who}')) { r.think = d; return res(r); } }
          if (d > 10000) return res({ ...r, text: th && th.innerText });
          requestAnimationFrame(chk);
        })();
      })`);
      assert.ok(r.think != null, '考え中表示になりません ' + JSON.stringify(r));
      assert.ok(r.gone == null, '途中で考え中表示が消えた ' + JSON.stringify(r));
      r.at += gap;
      return r;
    };
    for (let i = 0; i < N; i++) {
      const r = await send('u_lms', 'フギンが考え中', i);                   // 担当が1人の単位: 担当AIへ直行
      const g = await hugin.until(r.id);
      out.shown.push(r.shown); out.ack.push(r.ack); out.think.push(r.think); out.watch.push(g.at - r.at);
      const m = await send('u_board', 'ムニンが担当を考え中', 'M' + i);      // 担当が複数の単位: まずムニンへ
      out.mThink.push(m.think); out.mWatch.push((await munin.until(m.id)).at - m.at);
      await sleep(150);
    }
    const line = (k, a) => { const s = [...a].sort((x, y) => x - y); console.log(`  ${k}: 中央値 ${Math.round(s[s.length >> 1])}ms / 最小 ${Math.round(s[0])}ms / 最大 ${Math.round(s.at(-1))}ms`); };
    console.log(`${REMOTE ? '本物のCloudflare' : '手元のworkerd（通信の遅れなし）'}・各${N}回・送信ボタンを押した瞬間から`);
    line('画面に出る', out.shown); line('受領', out.ack); line('担当AIの見張りが受け取る', out.watch); line('「フギンが考え中」表示', out.think);
    line('［担当複数］ムニンの見張りが受け取る', out.mWatch); line('［担当複数］「ムニンが担当を考え中」表示', out.mThink);

    // 二重起動しない・始めた依頼は再起動後も起動しない・差し戻しでは再び起動する
    const first = hugin.got[0].item;
    assert.strictEqual(new Set(hugin.got.map((g) => g.item.id)).size, hugin.got.length, '同じ依頼が2回届いた');
    assert.ok((await ai('フギン', 'wk_next', { request_id: first.id, start: true })).ok);
    const again = watcher(url, 'フギン', keys['フギン']);
    try {
      await again.until(hugin.got.at(-1).item.id);
      assert.ok(!again.got.some((g) => g.item.id === first.id), '開始済みの依頼をもう一度起動しようとした');
    } finally { again.stop(); }
    const rep = await ai('フギン', 'wk_report', { request_id: first.id, result: '架空の結果' });
    assert.ok(rep.ok, JSON.stringify(rep));
    await hugin.until(first.id, '確認中');
    const ng = await ai('フギン', 'wk_verify', { request_id: first.id, ok: false, pass: false, reason: '架空の不合格' });
    assert.ok(ng.ok, JSON.stringify(ng));
    const end = Date.now() + 5000;
    while (hugin.got.filter((g) => g.item.id === first.id && g.item.status === '作業中').length < 2) { if (Date.now() > end) throw new Error('差し戻しで起動されない ' + JSON.stringify(ng)); await sleep(10); }
    console.log('  ok  同じ依頼は1回だけ・開始済みは再起動後も起動しない・確認と差し戻しでは起動する');

    if (!REMOTE) {
      const bad = watcher(url, 'フギン', 'x'.repeat(40)); await sleep(1500);
      assert.ok(/AI鍵が正しくありません/.test(bad.log())); bad.stop();
      await w.mf.dispose(); await sleep(800);
      w = await startWorker({ origin: 'http://127.0.0.1:' + pagePort, port });   // 台帳は空の状態で再起動
      const s2 = (await w.post({ action: 'login', params: { credential: 'VALID_FAKE_TOKEN' } })).data;
      const r = await w.post({ action: 'wk_submit', key: s2.key, params: { unit_id: 'u_lms', body: '【架空】再接続後の依頼' } });
      await hugin.until(r.data.request.id, null, 20000);
      console.log('  ok  誤った鍵では終了し、サーバー再起動後は自動でつなぎ直して受け取る');
    }
    console.log('全件 ok');
  } catch (e) { console.error('FAIL', e); process.exitCode = 1; } finally {
    for (const x of [hugin, munin]) if (x) x.stop();
    if (b) b.close(); if (page) page.server.close(); if (w) await w.mf.dispose().catch(() => {});
    process.exit();
  }
})();
