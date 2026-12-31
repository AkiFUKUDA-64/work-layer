// 移行前後の反応時間の比較。同じ画面操作を「v2＋GAS」「PR #3相当＋GAS」「v4＋Cloudflare版」で行い、実Chromeで測る。すべて架空データ。
// 実行: (cd worker && npm ci) && GAS_DELAY_MS=900 WORKER_RTT_MS=50 node tests/bench_compare.js
// ・画面とサーバーの処理は本物のコード。ネットワークとGASの起動待ちは手元に無いので、上の2つの値で足す（既定の900ms・50msは 2026-12-31 に本番GAS・既存中継を外から測った値に合わせた）
// ・GAS側の中継は「変化と同時に知らせが届く」最良の条件で模擬する（画面が見に行く間隔は各版の設定どおり）
'use strict';
const fs = require('fs'), net = require('net'), os = require('os'), path = require('path');
const { execSync } = require('child_process');
const { launch } = require('./browser');
const { servePage, startWorker } = require('./worker_runtime');
const { gasHarness, OWNER_KEY } = require('./worker_harness');

const D = Number(process.env.GAS_DELAY_MS || 900), RTT = Number(process.env.WORKER_RTT_MS || 50), N = Number(process.env.N || 5);
const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const med = (a) => { const s = [...a].sort((x, y) => x - y); return `${Math.round(s[s.length >> 1])}（最大 ${Math.round(s.at(-1))}）`; };

/** 指定した版の画面だけを取り出す */
function checkout(ref) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wk-bench-'));
  execSync(`git archive ${ref} | tar -x -C ${dir}`, { cwd: ROOT });
  return dir;
}

/** GAS側: 本物の gas/ コード＋応答の遅れ＋中継 */
async function gasSide(ref) {
  const h = gasHarness()('2026-12-31T10:00:00+09:00'), dir = checkout(ref);
  h.ctx.wkInit();
  let latest = 1;
  const call = async (fn) => { await sleep(D); const r = fn(); latest++; return r; };
  const page = await servePage({ backend: 'gas', apiUrl: '/__api', dir, extra: (req, res, u) => {
    if (u.pathname === '/__relay/events') {
      const since = Number(u.searchParams.get('since') || 0);
      const events = since && since < latest ? [{ id: latest, kind: 'changed' }] : [];
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, latest, events }));
      return true;
    }
    if (u.pathname !== '/__api') return false;
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', async () => { await sleep(D); const o = h.ctx.doPost({ postData: { contents: b } }); if (/wk_(submit|decide)/.test(b)) latest++; res.end(o.text !== undefined ? o.text : o.getContent()); });
    return true;
  } });
  const cfg = fs.readFileSync(path.join(dir, 'config.js'), 'utf8');
  return {
    url: page.url, store: 'worklayer_session', session: { key: OWNER_KEY, exp: Date.now() + 86400000 },
    ai: (n, a, p) => call(() => h.ai(n, a, p)), poll: Number(cfg.match(/EVENTS_POLL_MS: (\d+)/)[1]),
    close: async () => { page.server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  };
}

/** 往復 RTT ミリ秒ぶん遅らせる中継 */
function slowProxy(port) {
  return new Promise((resolve) => {
    const s = net.createServer((a) => {
      const b = net.connect(port, '127.0.0.1');
      for (const [x, y] of [[a, b], [b, a]]) {
        x.on('data', (c) => setTimeout(() => y.writable && y.write(c), RTT / 2));
        x.on('close', () => setTimeout(() => y.destroy(), RTT / 2)); x.on('error', () => {});
      }
    });
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
}

async function workerSide() {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const w = await startWorker({ origin: 'http://127.0.0.1:' + (port + 1), port });
  const proxy = await slowProxy(port), via = 'http://127.0.0.1:' + proxy.address().port;
  const page = await servePage({ backend: 'worker', apiUrl: via, port: port + 1 });
  const login = await w.post({ action: 'login', params: { credential: 'VALID_FAKE_TOKEN' } });
  return {
    url: page.url, store: 'worklayer_session_worker', session: login.data, poll: 0,
    ai: async (n, a, p) => { await sleep(RTT / 2); return w.ai(n, a, p); },
    close: async () => { page.server.close(); proxy.close(); await w.mf.dispose(); }
  };
}

async function measure(side) {
  const b = await launch(side.url), out = { shown: [], ack: [], decideShown: [], decideDone: [], ai: [] };
  try {
    await b.until(`document.readyState === 'complete' && !!window.api`);
    await b.js(`localStorage.setItem('${side.store}', '${JSON.stringify(side.session)}')`);
    await b.send('Page.reload');
    await b.until(`!!document.getElementById('wkOpenComp') && !document.querySelector('.wk-skeleton') && (document.getElementById('headerSync').textContent || '') !== ''`, 30000);
    await sleep(D + 500);
    // 似た依頼の確認には「新規で作る」と答える。通信の完了時刻も記録する
    await b.js(`window.confirm = () => false; window.__done = {}; (() => { const f = window.fetch; window.fetch = async (...a) => { const r = await f(...a); try { const act = JSON.parse(a[1].body).action; r.clone().text().then(() => { window.__done[act] = performance.now(); }); } catch {} return r; }; })()`);
    for (let i = 0; i < N; i++) {
      await b.js(`document.getElementById('wkOpenComp').click()`);
      const s = await b.js(`new Promise((res) => {
        document.getElementById('wkNewUnit').value = 'u_ikkatsu';
        document.getElementById('wkNewBody').value = '【架空】計測${i}';
        const old = new Set([...document.querySelectorAll('[data-req]')].map((e) => e.dataset.req)), r = {}, t0 = performance.now();
        document.getElementById('wkCompSend').click();
        (function chk() {
          const d = performance.now() - t0, row = [...document.querySelectorAll('.wk-req-row')].find((e) => !old.has(e.dataset.req));
          if (row && r.shown == null) r.shown = d;
          if (row && !row.dataset.req.startsWith('tmp_')) { r.ack = d; r.id = row.dataset.req; return res(r); }
          if (d > 30000) return res(r);
          requestAnimationFrame(chk);
        })();
      })`);
      if (!s.id) throw new Error('受領が表示されません ' + JSON.stringify(s));
      out.shown.push(s.shown); out.ack.push(s.ack);
      // 送信直後の追加確認が終わった後の、普段の状態で測る
      await sleep(side.poll ? 7000 + Math.random() * side.poll : 300);
      const t = performance.now();
      const routed = await side.ai('ムニン', 'wk_route', { request_id: s.id, assignee: 'フギン' });
      if (!routed.ok) throw new Error(JSON.stringify(routed));
      await b.until(`/フギン/.test((document.querySelector('[data-req="${s.id}"]') || {}).innerText)`, 40000);
      out.ai.push(performance.now() - t);
      const g = await side.ai('フギン', 'wk_gate', { request_id: s.id, kind: 'deploy', target: '架空' + i, what_changes: '変更', audit_result: '監査OK', rollback: 'revert', content: 'c' + i });
      if (!g.ok) throw new Error(JSON.stringify(g));
      await b.until(`!!document.querySelector('[data-decide="approve"]')`, 40000);
      const d = await b.js(`new Promise((res) => {
        const t0 = performance.now(), r = {};
        document.querySelector('[data-decide="approve"]').click();
        (function chk() {
          const d = performance.now() - t0;
          if (r.shown == null && !document.querySelector('[data-decide="approve"]')) r.shown = d;
          if (r.shown != null && window.__done.wk_decide > t0) { r.done = window.__done.wk_decide - t0; return res(r); }
          if (d > 30000) return res(r);
          requestAnimationFrame(chk);
        })();
      })`);
      if (d.done == null) throw new Error('判断が確定しません ' + JSON.stringify(d));
      out.decideShown.push(d.shown); out.decideDone.push(d.done);
      await sleep(D + 2500);
    }
    return out;
  } finally { b.close(); }
}

(async () => {
  console.log(`条件: GAS 1往復 ${D}ms / Cloudflare 1往復 ${RTT}ms、各${N}回。中央値ms（最大）`);
  console.log('| 版 | 送信→画面に出る | 送信→受領表示 | 判断→画面 | 判断→サーバー確定 | AI側の変化→画面 |\n|---|---|---|---|---|---|');
  const sides = [['移行前 v2＋GAS', () => gasSide('b1eef55')], ['PR #3 v3＋GAS', () => gasSide('dc6d2a3')], ['移行後 v4＋Cloudflare版', workerSide]];
  // 互いに独立なので同時に測る（各版ごとに別のChrome・別の台帳）。ONLY=2 のように1つだけ測ることもできる
  const lines = await Promise.all(sides.filter((_, i) => !process.env.ONLY || i === Number(process.env.ONLY)).map(async ([name, make]) => {
    const side = await make();
    try { const r = await measure(side); return `| ${name} | ${['shown', 'ack', 'decideShown', 'decideDone', 'ai'].map((k) => med(r[k])).join(' | ')} |`; } finally { await side.close(); }
  }));
  console.log(lines.join('\n'));
  process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
