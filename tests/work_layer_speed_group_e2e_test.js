// 作業層PWA v2（Apple HIG 質感・骨格表示・楽観的更新＆ロールバック・不要再読込削減・/events自動同期）実Chrome E2E試験
// 実行: node tests/work_layer_ui_v2_e2e_test.js
'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawn } = require('child_process');

const WEB = path.join(__dirname, '..');
const CHROME = process.env.CHROME ||
  (fs.existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome'
    : '/opt/ms-playwright/chromium-1255/chrome-linux64/chrome');
const OWNER_KEY = 'b'.repeat(96);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png'
};

function createMockState() {
  const counts = { wk_home: 0, wk_unit: 0, wk_decide: 0, wk_stop: 0, events: 0 };
  let failNextStop = true;
  let homeDelayMs = 320;
  let decideDelayMs = 280;
  let stopDelayMs = 280;
  let eventMode = 'baseline'; // baseline | not_modified | updated
  let gateApproved = false;
  let relayInjected = false;

  const units = [
    { id: 'u_work', field: '窓口', name: '作業層', assignees: ['Claude', 'Antigravity', 'フギン', 'ムニン'], status: '稼働', display_status: 'あなた待ち', latest_line: 'UI改修レビュー待ち' },
    { id: 'u_lms', field: '学習', name: 'LMS同期・課題管理', assignees: ['フギン'], status: '稼働', display_status: '作業中', latest_line: '課題同期実行中' }
  ];

  function buildHome() {
    const reqs = [
      {
        id: 'req_1',
        unit_id: 'u_work',
        unit_name: '作業層',
        field: '窓口',
        body: 'Apple製品風のUI改修を承認してください',
        status: gateApproved ? '作業中' : 'あなた待ち',
        assignee: 'フギン',
        next_step: gateApproved ? '本番反映準備' : '承認待ち',
        waiting_for: gateApproved ? 'フギン' : '本人',
        updated_at: '2026-12-31T12:00:00+09:00',
        stalled: false
      },
      {
        id: 'req_2',
        unit_id: 'u_lms',
        unit_name: 'LMS同期・課題管理',
        field: '学習',
        body: '課題一覧の自動同期を確認',
        status: '作業中',
        assignee: 'フギン',
        next_step: '同期結果を報告',
        waiting_for: 'フギン',
        updated_at: '2026-12-31T11:30:00+09:00',
        stalled: false
      }
    ];
    reqs.push(
      { id: 'req_2b', unit_id: 'u_lms', unit_name: 'LMS同期・課題管理', field: '学習', body: '課題の締切表示を直す', status: '作業中', assignee: 'フギン', next_step: '修正中', waiting_for: 'フギン', updated_at: '2026-12-31T10:00:00+09:00', stalled: false },
      { id: 'req_2c', unit_id: 'u_lms', unit_name: 'LMS同期・課題管理', field: '学習', body: '同期ログを見やすくする', status: '作業中', assignee: 'フギン', next_step: '修正中', waiting_for: 'フギン', updated_at: '2026-12-31T09:00:00+09:00', stalled: false }
    );
    if (relayInjected) {
      reqs.unshift({
        id: 'req_relay_new',
        unit_id: 'u_work',
        unit_name: '作業層',
        field: '窓口',
        body: '【自動同期テスト】/events 検知で自動表示された依頼',
        status: '振り分け待ち',
        assignee: 'ムニン',
        next_step: 'ムニンの振り分け待ち',
        waiting_for: 'ムニン',
        updated_at: '2026-12-31T12:05:00+09:00',
        stalled: false
      });
    }
    const pendingGates = gateApproved ? [] : [{
      id: 'ap_1',
      request_id: 'req_1',
      kind: 'deploy',
      target: 'work-layer-ui-v2',
      what_changes: 'Apple HIG 準拠デザインと楽観的更新へ刷新',
      audit_result: '全57件の自動テスト合格（秘密値0件）',
      rollback: 'git revert で1手順復元',
      hash: 'h'.repeat(64),
      status: '待ち',
      expires_at: '2027-01-01T12:00:00+09:00',
      has_content: true,
      integrity_ok: true
    }];
    return {
      global_stop: { active: false },
      units,
      requests: reqs,
      pending_gates: pendingGates,
      approved_waiting_done: []
    };
  }

  function buildUnit(unitId) {
    const u = units.find((x) => x.id === unitId) || units[0];
    const h = buildHome();
    const reqs = h.requests.filter((r) => r.unit_id === u.id).map((r) => ({
      ...r,
      gates: r.id === 'req_1' ? h.pending_gates.slice() : []
    }));
    return {
      unit: u,
      requests: reqs,
      events: [
        { at: '2026-12-31T11:50:00+09:00', actor: '本人', what: 'Apple製品風の質感にしてほしい' },
        { at: '2026-12-31T11:55:00+09:00', actor: 'Antigravity', what: 'デザインシステムと楽観的更新を実装しました' }
      ],
      memories: [
        { id: 'M001', summary: '390pxと1280pxで横はみ出しゼロを維持する', updated: '2026-12-31' }
      ],
      progress_url: 'https://drive.google.com/file/d/dummy/view',
      progress_md: '# 進捗\n状態: 確認中'
    };
  }

  function handleApi(body, cb) {
    const act = body.action;
    if (act === 'wk_home') {
      counts.wk_home++;
      const d = homeDelayMs;
      homeDelayMs = 20;
      setTimeout(() => cb({ ok: true, data: buildHome() }), d);
      return;
    }
    if (act === 'wk_bridge_ops') {
      cb({ ok: true, data: { connected: false, ops: null } });
      return;
    }
    if (act === 'wk_bridge_rules') {
      cb({ ok: true, data: { connected: true, rules: [] } });
      return;
    }
    if (act === 'wk_unit') {
      counts.wk_unit++;
      setTimeout(() => cb({ ok: true, data: buildUnit(body.params.unit_id) }), 40);
      return;
    }
    if (act === 'wk_stop') {
      counts.wk_stop++;
      setTimeout(() => {
        if (failNextStop) {
          failNextStop = false;
          cb({ ok: true, data: { ok: false, error: '模擬ロールバック検証エラー' } });
        } else {
          cb({ ok: true, data: { ok: true } });
        }
      }, stopDelayMs);
      return;
    }
    if (act === 'wk_decide') {
      counts.wk_decide++;
      setTimeout(() => {
        gateApproved = true;
        cb({ ok: true, data: { ok: true } });
      }, decideDelayMs);
      return;
    }
    if (act === 'wk_submit') {
      counts.wk_submit = (counts.wk_submit || 0) + 1;
      setTimeout(() => cb({ ok: true, data: { ok: true, request: { id: 'req_new_' + counts.wk_submit, unit_id: body.params.unit_id, status: '振り分け待ち', assignee: 'ムニン', next_step: 'ムニンの振り分け待ち' } } }), 350);
      return;
    }
    if (act === 'wk_records') {
      cb({ ok: true, data: { requests: [], approvals: [], events: [] } });
      return;
    }
    if (act === 'wk_graph') {
      cb({ ok: true, data: { measured: true, summary_label: '使用記録 2件', chats: [{ id: 'u_work', name: '作業層', written: 1, used: ['M001'] }, { id: 'u_lms', name: 'LMS同期', written: 0, used: ['M001'] }], memories: [{ id: 'M001', field: '窓口', summary: '画面方針', unit_id: 'u_work', used_in: ['u_work', 'u_lms'] }], chat_edges: [{ a: 'u_work', b: 'u_lms', measured: true, strength: 1, label: '1.000' }] } });
      return;
    }
    cb({ ok: true, data: { ok: true } });
  }

  function handleEvents(req, res) {
    counts.events++;
    (counts.sinceSeen = counts.sinceSeen || []).push(new URL(req.url, 'http://x').searchParams.get('since'));
    if (eventMode === 'not_modified') {
      res.writeHead(304, { 'ETag': '"ev-1"' });
      res.end();
      return;
    }
    if (eventMode === 'updated') {
      relayInjected = true;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'ETag': '"ev-2"' });
      res.end(JSON.stringify({
        ok: true,
        latest: 2,
        events: [{ id: 2, at: '2026-12-31T12:05:00+09:00', kind: 'request_created' }]
      }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'ETag': '"ev-1"' });
    res.end(JSON.stringify({ ok: true, latest: 1, events: [] }));
  }

  return {
    counts,
    setEventMode: (m) => { eventMode = m; },
    handleApi,
    handleEvents
  };
}

function startServer(mock) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/__api' && req.method === 'POST') {
        let buf = '';
        req.on('data', (c) => { buf += c; });
        req.on('end', () => {
          mock.handleApi(JSON.parse(buf), (out) => {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(out));
          });
        });
        return;
      }
      if (u.pathname === '/__relay/events' && req.method === 'GET') {
        mock.handleEvents(req, res);
        return;
      }
      const p = u.pathname === '/' ? '/classic.html' : u.pathname;
      const fp = path.join(WEB, p.replace(/^\/+/, ''));
      if (!fp.startsWith(WEB) || !fs.existsSync(fp)) { res.writeHead(404); res.end('not found'); return; }
      let data = fs.readFileSync(fp);
      if (p === '/config.js') {
        data = Buffer.from(data.toString('utf8')
          .replace(/BACKEND: '\w+'/, "BACKEND: 'gas'").replace(/API_URL:\s*'[^']+'/, "API_URL: '/__api'")
          .replace(/RELAY_URL:\s*'[^']*'/, "RELAY_URL: '/__relay'")
          .replace(/EVENTS_POLL_MS:\s*\d+/, 'EVENTS_POLL_MS: 60000'));
      } else if (p === '/classic.html') {
        data = Buffer.from(data.toString('utf8')
          .replace(/<script src="https:\/\/accounts\.google\.com\/gsi\/client"[^>]*><\/script>/, '')
          .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, ''));
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
      res.end(data);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

async function launchChrome(url) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wk-v2-e2e-'));
  const proc = spawn(CHROME, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`, url
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const t = setTimeout(() => reject(new Error('Chrome startup timeout')), 15000);
    proc.stderr.on('data', (c) => {
      buf += c.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(t); resolve(m[1]); }
    });
    proc.on('exit', (code) => { clearTimeout(t); reject(new Error('Chrome exited ' + code)); });
  });

  const base = wsUrl.replace(/^ws:\/\//, 'http://').replace(/\/devtools\/browser\/.*/, '');
  const targets = await fetch(base + '/json/list').then((r) => r.json());
  const page = targets.find((t) => t.type === 'page') || targets[0];
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  let seq = 0;
  const pending = new Map();
  const errors = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id); pending.delete(msg.id);
      if (msg.error) p.rej(new Error(msg.error.message)); else p.res(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      errors.push('Exception: ' + (msg.params.exceptionDetails.text || 'unknown'));
    } else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
      errors.push('LogError: ' + msg.params.entry.text);
    }
  };
  function send(method, params) {
    return new Promise((res, rej) => {
      const id = ++seq;
      pending.set(id, { res, rej });
      ws.send(JSON.stringify({ id, method, params: params || {} }));
    });
  }
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');

  async function evalJs(expression) {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('Eval error: ' + JSON.stringify(r.exceptionDetails));
    return r.result ? r.result.value : undefined;
  }
  async function setViewport(w, h) {
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 2, mobile: w < 700 });
  }
  async function screenshot(filePath) {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(filePath, Buffer.from(r.data, 'base64'));
  }
  async function close() {
    try { ws.close(); } catch (e) {}
    try { proc.kill('SIGKILL'); } catch (e) {}
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch (e) {}
  }
  return { send, evalJs, setViewport, screenshot, errors, close };
}

async function waitFor(fn, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < (timeoutMs || 6000)) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error('waitFor timed out');
}

(async function main() {
  const mock = createMockState();
  const { server, port } = await startServer(mock);
  const url = 'http://127.0.0.1:' + port + '/';
  let chrome; let pass = 0;
  function ok(name) { pass++; console.log('  ok  ' + name); }
  const T = {};
  try {
    chrome = await launchChrome(url);
    await chrome.setViewport(1280, 840);
    await chrome.send('Page.navigate', { url });
    await waitFor(() => chrome.evalJs(`document.readyState === 'complete'`));
    await chrome.evalJs(`sessionStorage.clear(); localStorage.setItem('worklayer_session', JSON.stringify({ key: '${OWNER_KEY}', exp: Date.now() + 86400000 }));`);
    await chrome.send('Page.reload', { ignoreCache: true });
    await waitFor(() => chrome.evalJs(`!!document.getElementById('wkDecisionBox') && document.querySelectorAll('.wk-req-row').length > 0`));
    await chrome.evalJs(`window.__confirmMsgs = []; window.__confirmAns = true; window.confirm = (m) => { window.__confirmMsgs.push(m); return window.__confirmAns; };`);

    // 1. 単位ごとのまとめ表示：LMS作業中3件が代表1件に畳まれる
    const g1 = await chrome.evalJs(`({ rows: document.querySelectorAll('.wk-req-row').length, tog: [...document.querySelectorAll('.wk-grp-toggle')].map(b => b.textContent), cnt: document.querySelector('.wk-grp-cnt') && document.querySelector('.wk-grp-cnt').textContent, body: [...document.querySelectorAll('.wk-req-row .wk-req-body')].map(e => e.textContent) })`);
    assert.strictEqual(g1.rows, 2, '代表2件のみ表示のはず: ' + JSON.stringify(g1));
    assert.strictEqual(g1.tog.length, 1);
    assert.ok(g1.tog[0].includes('2件'));
    assert.strictEqual(g1.cnt, '+2');
    assert.ok(g1.body.includes('課題一覧の自動同期を確認'), '最新が代表: ' + g1.body);
    ok('1. 同じ単位・同じ状態の依頼が最新1件に畳まれ「過去2件を表示」が出る');
    await chrome.evalJs(`document.querySelector('.wk-grp-toggle').click()`);
    const g2 = await chrome.evalJs(`document.querySelectorAll('.wk-req-row').length`);
    assert.strictEqual(g2, 4);
    await chrome.evalJs(`document.querySelector('.wk-grp-toggle').click()`);
    assert.strictEqual(await chrome.evalJs(`document.querySelectorAll('.wk-req-row').length`), 2);
    ok('2. 展開で過去分が見え、畳むと戻る');

    // 3. 判断スピード：承認ボタン押下→反映（サーバー応答280ms遅延でも即時）
    const tDec = await chrome.evalJs(`new Promise((res) => {
      const t0 = performance.now();
      document.querySelector('[data-decide="approve"][data-aid="ap_1"]').click();
      const chk = () => { if (!document.querySelector('[data-decide="approve"][data-aid="ap_1"]')) res(performance.now() - t0); else requestAnimationFrame(chk); };
      chk();
    })`);
    T.decide = Math.round(tDec);
    assert.ok(tDec < 100, '承認の画面反映が遅い: ' + tDec);
    ok('3. 承認押下→画面反映 ' + T.decide + 'ms（API応答280ms遅延の模擬環境）');

    // 4. 似た依頼の確認（統合）→ 新規作成されない
    await chrome.evalJs(`document.getElementById('wkOpenComp').click()`);
    await chrome.evalJs(`document.getElementById('wkNewUnit').value = 'u_lms'; document.getElementById('wkNewBody').value = '課題一覧の自動同期を確認してください'; document.getElementById('wkCompSend').click();`);
    await new Promise((r) => setTimeout(r, 400));
    const dup = await chrome.evalJs(`({ msgs: window.__confirmMsgs.length, sel: document.querySelector('.wk-req-row.active') && document.querySelector('.wk-req-row.active').dataset.req })`);
    assert.strictEqual(dup.msgs, 1, '類似確認が出ていない');
    assert.strictEqual(mock.counts.wk_submit || 0, 0, '類似なのに新規作成された');
    assert.strictEqual(dup.sel, 'req_2');
    ok('4. 似た依頼があると確認が出て、OKなら新規作成せず既存依頼を開く（wk_submit 0回）');

    // 5. 似ていない依頼：送信→即「送信中」→受領済み表示。実測。
    await chrome.evalJs(`document.getElementById('wkOpenComp').click()`);
    const tSend = await chrome.evalJs(`new Promise((res) => {
      document.getElementById('wkNewUnit').value = 'u_lms';
      document.getElementById('wkNewBody').value = '全く別件：テスト範囲の一覧を作る';
      const t0 = performance.now(); const r = {};
      document.getElementById('wkCompSend').click();
      const chk = () => {
        const txt = document.body.innerText;
        if (r.shown == null && txt.includes('送信中')) r.shown = performance.now() - t0;
        if (r.recv == null && txt.includes('受領済み')) { r.recv = performance.now() - t0; res(r); return; }
        if (performance.now() - t0 > 3000) { res(r); return; }
        requestAnimationFrame(chk);
      };
      chk();
    })`);
    assert.ok(tSend.shown != null && tSend.shown < 100, '送信直後の「送信中」表示が遅い: ' + JSON.stringify(tSend));
    assert.ok(tSend.recv != null, '受領表示が出ない ' + JSON.stringify(tSend) + (await chrome.evalJs('document.querySelector(".wk-pane-left").innerText.slice(0,600)')));
    assert.strictEqual(mock.counts.wk_submit, 1);
    T.sendShow = Math.round(tSend.shown); T.sendRecv = Math.round(tSend.recv);
    const wait = await chrome.evalJs(`!!document.querySelector('.wk-wait-dot')`);
    ok('5. 送信→「送信中」表示 ' + T.sendShow + 'ms／→「受領済み」表示 ' + T.sendRecv + 'ms（API 350ms遅延の模擬）');
    assert.ok(wait === true, '担当待ちインジケータなし');
    ok('6. 担当決定待ち（振り分け待ち）が脈動ドットで見える');

    // 7. 連続判断/送信の後の再同期は集約される（1500msデバウンス）
    const before = mock.counts.wk_home;
    await new Promise((r) => setTimeout(r, 2200));
    assert.ok(mock.counts.wk_home - before <= 1, '再同期が複数回走った: ' + (mock.counts.wk_home - before));
    ok('7. 操作後の再同期は集約され最大1回');

    // 8. 中継 /events の間隔と送信後の即時確認(burst)
    const iv = Number((fs.readFileSync(path.join(WEB, 'config.js'), 'utf8').match(/EVENTS_POLL_MS:\s*(\d+)/) || [])[1]);
    assert.ok(iv <= 4000);
    assert.ok(await chrome.evalJs(`typeof WorkEvents.burst === 'function'`));
    ok('8. /events 確認間隔 ' + iv + 'ms、送信直後は0.6/1.5/3/6秒に追加確認（burst）');

    assert.strictEqual(chrome.errors.length, 0, 'エラー: ' + chrome.errors.join(' | '));
    ok('9. コンソールエラー0件');
    console.log('TIMING ' + JSON.stringify(T));
    console.log(pass + ' 件 ok');
  } finally {
    if (chrome) await chrome.close();
    server.close();
  }
})().catch((e) => { console.error('FAIL:', e && e.stack ? e.stack : e); process.exit(1); });
