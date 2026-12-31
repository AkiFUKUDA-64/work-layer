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
    if (act === 'wk_records') {
      cb({ ok: true, data: { requests: [], approvals: [], events: [] } });
      return;
    }
    if (act === 'wk_graph') {
      cb({ ok: true, data: { measured: false, summary_label: '未計測', ais: [{ id: 'ムニン', name: 'ムニン', units: ['u_work'] }, { id: 'フギン', name: 'フギン', units: ['u_work', 'u_lms'] }], memories: [{ id: 'M001', field: '窓口', summary: '画面方針', ai_count: 2 }], ai_edges: [{ a: 'ムニン', b: 'フギン', measured: false }], ai_memory_edges: [] } });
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
  const shotDir = process.env.SHOT_DIR || '';
  let chrome;
  let pass = 0;
  function ok(name) { pass++; console.log('  ok  ' + name); }

  try {
    chrome = await launchChrome(url);
    await chrome.setViewport(1280, 840);
    await chrome.send('Page.navigate', { url });
    await waitFor(() => chrome.evalJs(`location.origin.startsWith('http://127.0.0.1') && document.readyState === 'complete'`));
    await chrome.evalJs(`sessionStorage.clear(); localStorage.setItem('worklayer_session', JSON.stringify({ key: '${OWNER_KEY}', exp: Date.now() + 86400000 }));`);
    await chrome.send('Page.reload', { ignoreCache: true });

    // 1. 骨格ローディングが遅延中に表示され、データ到達後に本表示へ切り替わる
    await waitFor(() => chrome.evalJs(`document.querySelectorAll('#workPage .wk-skel').length >= 3`), 3000);
    ok('1. 初回読込中に骨格ローディング（.wk-skel）が表示される');

    await waitFor(() => chrome.evalJs(`document.querySelectorAll('#workPage .wk-req-row').length === 2 && !!document.getElementById('wkDecisionBox')`));
    await chrome.evalJs(`window.confirm = () => true;`);
    if (shotDir) await chrome.screenshot(path.join(shotDir, 'work_layer_desktop_1280.png'));

    // 2. Apple HIG 質感チェック（半透明ブラー・角丸・影・SVGナビアイコン・横はみ出しゼロ）
    const styleCheck = await chrome.evalJs(`(() => {
      const hd = getComputedStyle(document.querySelector('.wl-header'));
      const pane = getComputedStyle(document.querySelector('.wk-pane-left'));
      const icons = document.querySelectorAll('.wk-nav-top .wk-nav-ico svg').length;
      const bf = hd.backdropFilter || hd.webkitBackdropFilter || '';
      return {
        headerBlur: bf.includes('blur'),
        paneRadius: parseFloat(pane.borderTopLeftRadius),
        paneShadow: pane.boxShadow !== 'none',
        navIcons: icons,
        overflow1280: document.documentElement.scrollWidth > 1280
      };
    })()`);
    assert.strictEqual(styleCheck.headerBlur, true, 'ヘッダの半透明ブラーが無効');
    assert.ok(styleCheck.paneRadius >= 16, 'ペイン角丸が小さい: ' + styleCheck.paneRadius);
    assert.strictEqual(styleCheck.paneShadow, true, 'ペインの影がない');
    assert.strictEqual(styleCheck.navIcons, 4, 'ナビアイコン数が4でない');
    assert.strictEqual(styleCheck.overflow1280, false, '1280pxで横はみ出し');
    ok('2. Apple HIG 質感（半透明ブラー・角丸>=16px・多層影・SVGアイコン・1280pxはみ出し0）');

    // 3. 不要な再読み込み削減（詳細キャッシュ＆タブ切替TTL）
    const homeBeforeTab = mock.counts.wk_home;
    await chrome.evalJs(`document.querySelector('.wk-nav-top [data-wktab="approvals"]').click();`);
    await waitFor(() => chrome.evalJs(`!!document.getElementById('wkApprovalsView')`));
    await new Promise((r) => setTimeout(r, 80));
    assert.strictEqual(mock.counts.wk_home, homeBeforeTab, '鮮度内の承認箱タブ切替で不要な wk_home が走った');

    await chrome.evalJs(`document.querySelector('.wk-nav-top [data-wktab="home"]').click();`);
    await waitFor(() => chrome.evalJs(`document.querySelectorAll('.wk-req-row').length === 2`));
    const unitCallsBeforeSwitch = mock.counts.wk_unit;
    await chrome.evalJs(`document.querySelector('.wk-req-row[data-req="req_2"]').click();`);
    await waitFor(() => chrome.evalJs(`document.getElementById('wkRightPane').textContent.includes('LMS同期・課題管理')`));
    assert.strictEqual(mock.counts.wk_unit, unitCallsBeforeSwitch + 1, '初回未キャッシュ単位は1回取得');
    const unitCallsAfterB = mock.counts.wk_unit;
    await chrome.evalJs(`document.querySelector('.wk-req-row[data-req="req_1"]').click();`);
    await waitFor(() => chrome.evalJs(`document.getElementById('wkRightPane').textContent.includes('work-layer-ui-v2')`));
    await new Promise((r) => setTimeout(r, 80));
    assert.strictEqual(mock.counts.wk_unit, unitCallsAfterB, 'キャッシュ鮮度内の既読単位へ戻った際に不要な wk_unit を呼ばない');
    ok('3. 不要な再読み込み削減（承認箱タブ切替0回・既読単位詳細0msキャッシュ表示）');

    // 4. 楽観的更新＋失敗時の自動ロールバック（全停止ボタン→即時バナー表示→模擬失敗で自動復帰）
    await chrome.evalJs(`document.getElementById('wkGlobalStopBtn').click();`);
    const instantBanner = await chrome.evalJs(`!!document.getElementById('wkGlobalStopBanner')`);
    assert.strictEqual(instantBanner, true, '全停止押下直後に楽観的バナーが出ていない');
    await waitFor(() => chrome.evalJs(`!document.getElementById('wkGlobalStopBanner') && !!document.querySelector('.wk-notice-err')`), 3000);
    const errText = await chrome.evalJs(`document.querySelector('.wk-notice-err').textContent`);
    assert.ok(errText.includes('模擬ロールバック検証エラー'), 'ロールバック後のエラー表示: ' + errText);
    ok('4. 楽観的更新（即時反映）と API 失敗時の自動ロールバック＋エラー通知');

    // 5. 楽観的更新（承認ボタン→遅延API応答前に即座にカード消滅＆承認待ち0件）
    await chrome.evalJs(`document.querySelector('[data-decide="approve"][data-aid="ap_1"]').click();`);
    const instantDecide = await chrome.evalJs(`({
      btnGone: !document.querySelector('[data-decide="approve"][data-aid="ap_1"]'),
      apprText: document.getElementById('wkStatAppr').textContent
    })`);
    assert.strictEqual(instantDecide.btnGone, true, '承認直後にカードが即座に更新されていない');
    assert.ok(instantDecide.apprText.includes('0'), '承認待ち件数が即座に0になっていない: ' + instantDecide.apprText);
    await waitFor(() => Promise.resolve(mock.counts.wk_decide === 1), 3000);
    ok('5. 承認操作の楽観的更新（API完了前に即時反映・裏で確定）');

    // 6. Cloudflare中継 /events 自動同期（ベースライン0再読込 → 304で0再読込 → 変化検知で自動再読込）
    await waitFor(() => chrome.evalJs(`document.getElementById('headerSync').textContent.includes('自動同期')`), 3000);
    await new Promise((r) => setTimeout(r, 120));
    const homeBefore304 = mock.counts.wk_home;
    mock.setEventMode('not_modified');
    await chrome.evalJs(`window.WorkEvents.pollNow()`);
    await new Promise((r) => setTimeout(r, 120));
    assert.strictEqual(mock.counts.wk_home, homeBefore304, '304 Not Modified で不要な再読み込みが走った');

    mock.setEventMode('updated');
    await chrome.evalJs(`window.WorkEvents.pollNow()`);
    await waitFor(() => chrome.evalJs(`document.getElementById('wkLeftPane').textContent.includes('【自動同期テスト】')`), 3000);
    assert.ok(mock.counts.wk_home > homeBefore304, '/events 変化検知で wk_home が自動再読み込みされた');
    ok('6. /events 自動同期（ベースライン＆304は再読込0回・変化検知で自動反映）');

    // 7. 390px モバイル縦画面の半透明下部タブバー＆全画面シート＆横はみ出しゼロ
    await chrome.setViewport(390, 844);
    await new Promise((r) => setTimeout(r, 100));
    if (shotDir) await chrome.screenshot(path.join(shotDir, 'work_layer_mobile_390.png'));
    const mobCheck = await chrome.evalJs(`(() => {
      const nav = getComputedStyle(document.querySelector('.wk-nav-bottom'));
      const bf = nav.backdropFilter || nav.webkitBackdropFilter || '';
      return {
        visible: nav.display === 'flex',
        blur: bf.includes('blur'),
        icons: document.querySelectorAll('.wk-nav-bottom .wk-nav-ico svg').length,
        overflow390: document.documentElement.scrollWidth > 390
      };
    })()`);
    assert.strictEqual(mobCheck.visible, true);
    assert.strictEqual(mobCheck.blur, true, 'スマホ下部バーの半透明ブラーが無効');
    assert.strictEqual(mobCheck.icons, 4);
    assert.strictEqual(mobCheck.overflow390, false, '390pxで横はみ出し');
    ok('7. 390px スマホ縦画面：半透明タブバー・SVGアイコン4種・横はみ出し0');

    assert.strictEqual(chrome.errors.length, 0, 'エラーあり: ' + chrome.errors.join(' | '));
    ok('8. 全操作通してコンソールエラー・未処理例外 0件');
    console.log(pass + ' 件 ok');
  } finally {
    if (chrome) await chrome.close();
    server.close();
  }
})().catch((e) => {
  console.error('FAIL:', e && e.stack ? e.stack : e);
  process.exit(1);
});
