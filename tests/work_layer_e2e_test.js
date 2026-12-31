// 独立「作業層」PWA E2E 検証（実 Chrome CDP ＋ gas/ 9ファイル分割 doPost）
// ・幅 390px（固定値 390 比較）と 1280px（固定値 1280 比較）で横はみ出しゼロ
// ・5画面（ホーム・グループ・承認箱・記録・スマホ全画面詳細）と下部4ボタン
// ・管理API連携経由の ops_view 機械層表示＋ルール提案（前後比較・10秒取り消し・連続「1件目失敗→2件目成功」での失敗維持＆成功除外）
// ・承認・全停止・全体再開・本人確認待ち3パターン完了・無効/期限切れ復帰・単位停止/再開の実クリック
// ・XSS遮断＆コンソール/ページエラー0件
// 実行: node tests/work_layer_e2e_test.js
'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawn } = require('child_process');
const { makeGas } = require('./fake_gas');

const WEB = path.join(__dirname, '..');
const GAS_DIR = path.join(WEB, 'gas');
const GAS_FILES = ['定義.js', '認証.js', '台帳.js', '通知.js', '記憶.js', '事実.js', '承認.js', '依頼.js', '連携.js', 'API.js'];
const CHROME = process.env.CHROME ||
  (fs.existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome'
    : '/opt/ms-playwright/chromium-1255/chrome-linux64/chrome');

const OWNER_KEY = 'a'.repeat(96);

function makeServerBackend() {
  const g = makeGas();
  const ctx = g.ctx;
  let nowMs = Date.parse('2026-12-31T10:00:00+09:00');
  const spreadsheets = {};
  const bridgeRuleCalls = [];
  const workCalls = [];

  const RealDate = Date;
  function FakeDate() {
    if (arguments.length === 0) return new RealDate(nowMs);
    if (arguments.length === 1) return new RealDate(arguments[0]);
    return new (Function.prototype.bind.apply(RealDate, [null].concat(Array.prototype.slice.call(arguments))))();
  }
  FakeDate.now = () => nowMs;
  FakeDate.parse = RealDate.parse;
  FakeDate.UTC = RealDate.UTC;
  FakeDate.prototype = RealDate.prototype;
  ctx.Date = FakeDate;
  ctx.aitNowIso_ = () => ctx.Utilities.formatDate(new FakeDate(), 'Asia/Tokyo', "yyyy-MM-dd'T'HH:mm:ssXXX");

  function makeSheet(name) {
    const rows = [];
    let maxRows = 1000;
    return {
      _rows: rows,
      getName: () => name,
      getLastRow: () => rows.length,
      getMaxRows: () => maxRows,
      insertRowsAfter: (after, howMany) => { maxRows += howMany; },
      appendRow: (arr) => rows.push(arr.slice()),
      getRange: (r, c, nr, nc) => ({
        setNumberFormat: () => {},
        getValues: () => {
          const out = [];
          for (let i = 0; i < nr; i++) {
            const src = rows[r - 1 + i] || [];
            const line = [];
            for (let j = 0; j < nc; j++) line.push(src[c - 1 + j] === undefined ? '' : src[c - 1 + j]);
            out.push(line);
          }
          return out;
        },
        setValues: (vals) => {
          for (let i = 0; i < vals.length; i++) {
            if (!rows[r - 1 + i]) rows[r - 1 + i] = [];
            for (let j = 0; j < vals[i].length; j++) rows[r - 1 + i][c - 1 + j] = vals[i][j];
          }
        }
      })
    };
  }
  ctx.SpreadsheetApp = {
    create: (name) => {
      const id = 'ss_e2e';
      const sheets = [makeSheet('シート1')];
      const ss = {
        getId: () => id,
        getSheets: () => sheets.slice(),
        getSheetByName: (n) => sheets.find((s) => s.getName() === n) || null,
        insertSheet: (n) => { const s = makeSheet(n); sheets.push(s); return s; },
        deleteSheet: (s) => { const idx = sheets.indexOf(s); if (idx >= 0) sheets.splice(idx, 1); }
      };
      spreadsheets[id] = ss;
      const f = g.addFile(name, ''); f.id = id; f.getId = () => id; f.moveTo = (fl) => { f.parent = fl.getId(); };
      g.files[id] = f;
      return ss;
    },
    openById: (id) => spreadsheets[id],
    flush: () => {}
  };

  let legacyRulesState = [
    { id: 'rp_undo', key: 'rule:rp_undo', tabName: 'LMS除外', row: 2, before: ['旧キーワード', 'ON'], after: ['新キーワード', 'OFF'], reason: '【架空】取り消し確認', source: 'フギン', count: 1, at: '2026-12-31T09:00:00+09:00' },
    { id: 'rp_seq_fail_first', key: 'rule:rp_seq_fail_first', tabName: '院試除外', row: 3, before: ['C'], after: ['D'], reason: '【架空】連続送信1(失敗応答)', source: 'フギン', count: 1, at: '2026-12-31T09:01:00+09:00' },
    { id: 'rp_seq_ok_after_fail', key: 'rule:rp_seq_ok_after_fail', tabName: 'LMS除外', row: 4, before: ['A'], after: ['B'], reason: '【架空】連続送信2(成功応答)', source: 'フギン', count: 1, at: '2026-12-31T09:02:00+09:00' }
  ];

  const opsViewData = () => {
    const iso = (minAgo) => new Date(Date.now() - minAgo * 60000).toISOString();
    return {
      ledger: { schema_version: 1, rev: 1, updated_at: iso(10), updated_by: 'テスト' },
      observed: { schema_version: 1, generated_at: iso(2), ledger_rev_seen: 1 },
      settings: { green_factor: 2, late_factor: 4, review_days: 30 },
      items: [
        { project: { id: 'lms', name: '大学課題同期', status: '稼働', kind: 'scheduled', expected_interval_min: 60, observe: [{ type: 'state_last_run' }] }, observed: { last_run_at: iso(15), source: 'state_last_run', ok: true } },
        { project: { id: 'ops_stopped', name: '架空停止ジョブ', status: '稼働', kind: 'scheduled', expected_interval_min: 15, observe: [{ type: 'heartbeat' }] }, observed: { last_run_at: iso(120), source: 'heartbeat', ok: true } }
      ]
    };
  };

  ctx.UrlFetchApp = {
    fetch: (url, opts) => {
      if (url === 'https://kanri.example.test/exec') {
        const req = JSON.parse(opts.payload);
        if (req.action === 'bridge_ops_view') {
          return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ ok: true, data: opsViewData() }) };
        }
        if (req.action === 'bridge_rules') {
          return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ ok: true, data: { rules: legacyRulesState } }) };
        }
        if (req.action === 'bridge_rule_decide') {
          bridgeRuleCalls.push(req.params);
          if (req.params.id === 'rp_seq_fail_first') {
            return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ ok: true, data: { ok: false, error: '模擬エラー：対象行が既に変更されています' } }) };
          }
          legacyRulesState = legacyRulesState.filter((x) => x.id !== req.params.id);
          return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ ok: true, data: { ok: true, id: req.params.id, yes: req.params.yes } }) };
        }
      }
      return { getResponseCode: () => 200, getContentText: () => '' };
    }
  };
  ctx.DriveApp.getFoldersByName = (name) => {
    const list = Object.keys(g.folders).map((k) => g.folders[k]).filter((f) => f.name === name);
    let i = 0;
    return { hasNext: () => i < list.length, next: () => list[i++] };
  };

  GAS_FILES.forEach((f) => g.load(path.join(GAS_DIR, f)));

  const sessions = {};
  sessions[ctx.wkSha256_(OWNER_KEY)] = { exp: nowMs + 30 * 86400 * 1000, created: '2026-12-31T00:00:00+09:00' };
  g.props.WORK_SESSIONS = JSON.stringify(sessions);
  g.props.KANRI_API_URL = 'https://kanri.example.test/exec';
  g.props.KANRI_BRIDGE_KEY = 'E2E_BRIDGE_KEY_' + '9'.repeat(32);
  g.props['WORK_KEY_ムニン'] = 'E2E_KEY_MUNIN_' + '1'.repeat(24);
  g.props['WORK_KEY_フギン'] = 'E2E_KEY_HUGIN_' + '2'.repeat(24);
  ctx.wkInit();

  // 1) 有効な deploy 承認カード（XSS ペイロード含む）
  ctx.wkMemory({ unit_id: 'u_ikkatsu', summary: '画面変更は幅390pxと1280pxで確認する', body: '架空記憶' }, 'ムニン');
  const sub1 = ctx.wkSubmit({ unit_id: 'u_ikkatsu', body: '【架空】テスト反映承認 <img src=x onerror="window.__xss=1">' });
  ctx.wkRoute({ request_id: sub1.request.id, assignee: 'フギン' }, 'ムニン');
  const gate1 = ctx.wkGate({
    request_id: sub1.request.id, kind: 'deploy',
    target: 'test-deploy <script>window.__xss=2</script>',
    what_changes: '作業層独立アプリをテスト反映', audit_result: '独立監査OK（秘密情報なし）',
    rollback: 'git revert で1手順復元', content: 'e2e-v1'
  }, 'フギン');

  // 2) 中身なし（has_content: false）の非deployカード
  const subNoContent = ctx.wkSubmit({ unit_id: 'u_daily', body: '【架空】中身なしカード確認' });
  ctx.wkRoute({ request_id: subNoContent.request.id, assignee: 'フギン' }, 'ムニン');
  const gateNoContent = ctx.wkGate({
    request_id: subNoContent.request.id, kind: 'send',
    target: 'notice-no-content', what_changes: '案内のみ', audit_result: '監査OK', rollback: '訂正'
  }, 'フギン');

  // 3) 期限切れ承認カード（26時間前）
  const subExp = ctx.wkSubmit({ unit_id: 'u_board', body: '【架空】期限切れカード表示確認' });
  ctx.wkRoute({ request_id: subExp.request.id, assignee: 'フギン' }, 'ムニン');
  const savedNow = nowMs;
  nowMs = savedNow - 26 * 3600 * 1000;
  const gateExp = ctx.wkGate({
    request_id: subExp.request.id, kind: 'deploy', target: 'expired-deploy-card',
    what_changes: '期限切れ検証', audit_result: '監査OK', rollback: '戻し方', content: 'exp-v1'
  }, 'フギン');
  nowMs = savedNow;

  // 4) 本人確認待ち3パターン（通常・使用済みカード26h後・過去期限切れカード残存）
  const subOwnerWait = ctx.wkSubmit({ unit_id: 'u_materials', body: '【架空】本人確認待ち（通常）' });
  ctx.wkNext({ start: true, request_id: subOwnerWait.request.id }, 'フギン');
  ctx.wkReport({ request_id: subOwnerWait.request.id, result: '資料整理完了' }, 'フギン');
  ctx.wkVerify({ request_id: subOwnerWait.request.id, pass: true, needs_owner: true, next_step: '出力を確認して完了' }, 'フギン');

  const subUsedThenConfirm = ctx.wkSubmit({ unit_id: 'u_focus', body: '【架空】使用済みカード26h後の本人確認待ち' });
  ctx.wkRoute({ request_id: subUsedThenConfirm.request.id, assignee: 'フギン' }, 'ムニン');
  nowMs = savedNow - 26 * 3600 * 1000;
  const gUsedOld = ctx.wkGate({
    request_id: subUsedThenConfirm.request.id, kind: 'deploy', target: 'used-old-deploy',
    what_changes: '旧反映', audit_result: '監査OK', rollback: '戻し方', content: 'used-v1'
  }, 'フギン');
  ctx.wkDecide({ approval_id: gUsedOld.approval_id, decision: 'approve', hash: gUsedOld.hash });
  ctx.wkClaim({ approval_id: gUsedOld.approval_id, content: 'used-v1' }, 'フギン');
  ctx.wkNext({ start: true, request_id: subUsedThenConfirm.request.id }, 'フギン');
  ctx.wkReport({ request_id: subUsedThenConfirm.request.id, result: '反映完了報告' }, 'フギン');
  ctx.wkVerify({ request_id: subUsedThenConfirm.request.id, pass: true, needs_owner: true, next_step: '反映後の確認をお願いします' }, 'フギン');
  nowMs = savedNow;

  const subPastExpThenConfirm = ctx.wkSubmit({ unit_id: 'u_sweep', body: '【架空】過去期限切れカード残存の本人確認待ち' });
  ctx.wkRoute({ request_id: subPastExpThenConfirm.request.id, assignee: 'フギン' }, 'ムニン');
  nowMs = savedNow - 26 * 3600 * 1000;
  ctx.wkGate({
    request_id: subPastExpThenConfirm.request.id, kind: 'deploy', target: 'past-exp-card',
    what_changes: '旧試行', audit_result: '監査OK', rollback: '戻し方', content: 'old-v1'
  }, 'フギン');
  nowMs = savedNow;
  ctx.wkAssign({ request_id: subPastExpThenConfirm.request.id, assignee: 'フギン', reopen_expired: true });
  ctx.wkNext({ start: true, request_id: subPastExpThenConfirm.request.id }, 'フギン');
  ctx.wkReport({ request_id: subPastExpThenConfirm.request.id, result: '再作業完了' }, 'フギン');
  ctx.wkVerify({ request_id: subPastExpThenConfirm.request.id, pass: true, needs_owner: true, next_step: '過去期限切れがあっても完了可能' }, 'フギン');

  // 5) 承認前改ざんで「無効」になった承認カードを持つ依頼
  const subInvalidGate = ctx.wkSubmit({ unit_id: 'u_textbook', body: '【架空】無効カード復帰確認' });
  const gInv = ctx.wkGate({
    request_id: subInvalidGate.request.id, kind: 'deploy', target: 'invalidated-card',
    what_changes: '改ざん検証', audit_result: '監査OK', rollback: '戻し方', content: 'inv-v1'
  }, 'フギン');
  const apSh = spreadsheets[g.props['WORK_SHEET_ID']].getSheetByName('承認');
  const invRowIdx = apSh._rows.findIndex((row) => row[0] === gInv.approval_id);
  apSh._rows[invRowIdx][3] = 'tampered-before-approve';
  try { ctx.wkDecide({ approval_id: gInv.approval_id, decision: 'approve', hash: gInv.hash }); } catch (e) {}

  // 6) 承認後に改ざんされた send カード（表示時に改ざん検知され「実行済みにする」が非表示になること）
  const subTamperedSend = ctx.wkSubmit({ unit_id: 'u_meal', body: '【架空】承認後改ざんsend表示検査' });
  ctx.wkRoute({ request_id: subTamperedSend.request.id, assignee: 'フギン' }, 'ムニン');
  const gateTamperedSend = ctx.wkGate({
    request_id: subTamperedSend.request.id, kind: 'send', target: 'tampered-send-target',
    what_changes: '外部送信内容', audit_result: '監査OK', rollback: '取り消し手順'
  }, 'フギン');
  ctx.wkDecide({ approval_id: gateTamperedSend.approval_id, decision: 'approve', hash: gateTamperedSend.hash });
  const tRowIdx = apSh._rows.findIndex((row) => row[0] === gateTamperedSend.approval_id);
  apSh._rows[tRowIdx][3] = 'tampered-after-approve-send';

  // 7) 通常のソロ稼働依頼
  ctx.wkSubmit({ unit_id: 'u_lms', body: '【架空】ソロ稼働テスト依頼' });

  function handle(body) {
    if (body && body.action) workCalls.push({ action: body.action, params: body.params || {} });
    const out = ctx.doPost({ postData: { contents: JSON.stringify(body) } });
    return out ? out.text : '';
  }

  return { handle, bridgeRuleCalls, workCalls, gate1, gateNoContent, gateExp, subExp, subOwnerWait, subUsedThenConfirm, subPastExpThenConfirm, subInvalidGate, subTamperedSend, gateTamperedSend };
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json', '.png': 'image/png' };

function startServer(backend) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/__api' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          const outText = backend.handle(JSON.parse(body));
          const delay = body.includes('wk_bridge_rule_decide') ? 120 : 0;
          setTimeout(() => {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(outText);
          }, delay);
        });
        return;
      }
      let p = u.pathname === '/' ? '/classic.html' : u.pathname;
      const fp = path.join(WEB, p.replace(/^\/+/, ''));
      if (!fp.startsWith(WEB) || !fs.existsSync(fp)) { res.writeHead(404); res.end('not found'); return; }
      let data = fs.readFileSync(fp);
      if (p === '/config.js') {
        data = Buffer.from(data.toString('utf8').replace(/BACKEND: '\w+'/, "BACKEND: 'gas'").replace(/API_URL:\s*'[^']+'/, "API_URL: '/__api'").replace(/RELAY_URL:\s*'[^']*'/, "RELAY_URL: ''"));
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wk-app-e2e-'));
  const proc = spawn(CHROME, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`, url
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const t = setTimeout(() => reject(new Error('Chrome startup timeout: ' + buf)), 15000);
    proc.stderr.on('data', (c) => {
      buf += c.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(t); resolve(m[1]); }
    });
    proc.on('exit', (code) => { clearTimeout(t); reject(new Error('Chrome exited ' + code + ': ' + buf)); });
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
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 700 });
  }
  async function close() {
    try { ws.close(); } catch (e) {}
    try { proc.kill('SIGKILL'); } catch (e) {}
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch (e) {}
  }
  return { send, evalJs, setViewport, errors, close };
}

async function waitFor(fn, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < (timeoutMs || 6000)) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('waitFor timed out');
}

(async function main() {
  const backend = makeServerBackend();
  const { server, port } = await startServer(backend);
  const url = 'http://127.0.0.1:' + port + '/';
  let chrome;
  try {
    chrome = await launchChrome(url);
    await chrome.setViewport(1280, 800);
    await chrome.send('Page.navigate', { url });
    await waitFor(() => chrome.evalJs(`location.origin.startsWith('http://127.0.0.1') && document.readyState === 'complete'`));
    await chrome.evalJs(`localStorage.setItem('worklayer_session', JSON.stringify({ key: '${OWNER_KEY}', exp: Date.now() + 86400000 }));`);
    await chrome.send('Page.reload', { ignoreCache: true });
    await waitFor(() => chrome.evalJs(`document.querySelectorAll('#workPage .wk-req-row').length >= 6`));
    await waitFor(() => chrome.evalJs(`!!document.getElementById('wkDecisionBox')`));
    await chrome.evalJs(`window.confirm = () => true;`);

    const checkNoOverflow = async (expectedWidth, label) => {
      const m = await chrome.evalJs(`({ inner: window.innerWidth, scroll: document.documentElement.scrollWidth })`);
      assert.strictEqual(m.inner, expectedWidth, `viewport幅不一致 (${label}): ${m.inner} !== ${expectedWidth}`);
      assert.ok(m.scroll <= expectedWidth, `横はみ出し検知 (${label}): scrollWidth=${m.scroll} > ${expectedWidth}`);
    };

    assert.strictEqual(await chrome.evalJs(`document.title`), '作業層');
    assert.strictEqual(await chrome.evalJs(`window.__xss || null`), null);
    // 機械層表示（管理API連携経由 ops_view 判定）で停止1件が表示される
    const machTxt = await chrome.evalJs(`document.getElementById('wkStatMach').textContent`);
    assert.ok(machTxt.includes('停止中の機械: 1件'), '機械層停止件数表示: ' + machTxt);
    await checkNoOverflow(1280, '1280px ホーム');

    // グループ一覧（6分野22単位）
    await chrome.evalJs(`document.querySelector('.wk-nav-top [data-wktab="groups"]').click();`);
    await waitFor(() => chrome.evalJs(`document.querySelectorAll('.wk-unit-card').length === 22`));
    await checkNoOverflow(1280, '1280px グループ一覧');

    // 承認箱: 中身なし・期限切れ復帰・管理連携ルール提案（取り消し＋1件目失敗→2件目成功）
    await chrome.evalJs(`document.querySelector('.wk-nav-top [data-wktab="approvals"]').click();`);
    await waitFor(() => chrome.evalJs(`!!document.getElementById('wkApprovalsView')`));
    await checkNoOverflow(1280, '1280px 承認箱');

    const apCheck = await chrome.evalJs(`(() => {
      const hasXBtn = !!document.querySelector('[data-sp-id]');
      const noContentCard = document.querySelector('[data-gate-id="${backend.gateNoContent.approval_id}"]');
      const expCard = document.querySelector('[data-gate-id="${backend.gateExp.approval_id}"]');
      const diffTable = document.querySelector('.wk-rule-diff');
      const apViewText = document.getElementById('wkApprovalsView').textContent;
      const tamperedHasDoneBtn = !!document.querySelector('[data-done-aid="${backend.gateTamperedSend.approval_id}"]');
      const tamperedHasBadge = apViewText.includes('改ざん検知・無効') && apViewText.includes('tampered-after-approve-send');
      return {
        hasXBtn,
        noContentBadge: noContentCard ? noContentCard.textContent.includes('中身なし') : false,
        expHasDecideBtn: expCard ? !!expCard.querySelector('[data-decide]') : true,
        expHasReopenBtn: expCard ? !!expCard.querySelector('[data-reopen-rid]') : false,
        hasDiff: !!diffTable && diffTable.textContent.includes('旧キーワード') && diffTable.textContent.includes('新キーワード'),
        tamperedHasDoneBtn,
        tamperedHasBadge
      };
    })()`);
    console.log('  [承認箱チェック]', JSON.stringify(apCheck));
    assert.strictEqual(apCheck.hasXBtn, false);
    assert.strictEqual(apCheck.noContentBadge, true);
    assert.strictEqual(apCheck.expHasDecideBtn, false);
    assert.strictEqual(apCheck.expHasReopenBtn, true);
    assert.strictEqual(apCheck.hasDiff, true);
    assert.strictEqual(apCheck.tamperedHasDoneBtn, false);
    assert.strictEqual(apCheck.tamperedHasBadge, true);

    await chrome.evalJs(`document.querySelector('[data-reopen-rid="${backend.subExp.request.id}"]').click();`);
    await waitFor(() => chrome.evalJs(`!document.querySelector('[data-reopen-rid="${backend.subExp.request.id}"]')`));

    // ルール提案取り消し
    await chrome.evalJs(`document.querySelector('[data-rp-id="rp_undo"][data-rp-yes="1"]').click();`);
    await waitFor(() => chrome.evalJs(`!!document.getElementById('wkRuleUndoBar')`));
    await chrome.evalJs(`document.getElementById('wkRuleUndoBtn').click();`);
    await waitFor(() => chrome.evalJs(`!document.getElementById('wkRuleUndoBar') && !!document.querySelector('[data-rp-id="rp_undo"]')`));
    assert.strictEqual(backend.bridgeRuleCalls.length, 0);

    // ルール提案連続判断（1件目失敗→2件目成功：失敗維持＆成功即時除外）
    await chrome.evalJs(`window.WorkLayer._setRuleUndoMs(150);`);
    await chrome.evalJs(`document.querySelector('[data-rp-id="rp_seq_fail_first"][data-rp-yes="1"]').click();`);
    await new Promise((r) => setTimeout(r, 50));
    await chrome.evalJs(`document.querySelector('[data-rp-id="rp_seq_ok_after_fail"][data-rp-yes="1"]').click();`);
    await waitFor(() => Promise.resolve(backend.bridgeRuleCalls.length === 2), 4000);
    await waitFor(() => chrome.evalJs(`(() => {
      const err = document.querySelector('.wk-notice-err');
      const okGone = !document.querySelector('[data-rule-id="rp_seq_ok_after_fail"]');
      const failLeft = !!document.querySelector('[data-rule-id="rp_seq_fail_first"]');
      return !!err && err.textContent.includes('模擬エラー') && err.textContent.includes('成功 1件') && okGone && failLeft;
    })()`), 4000);
    assert.deepStrictEqual(backend.bridgeRuleCalls.map((c) => c.id), ['rp_seq_fail_first', 'rp_seq_ok_after_fail']);
    await chrome.evalJs(`window.WorkLayer._setRuleUndoMs(10000);`);

    // 承認・全停止・全体再開
    await chrome.evalJs(`document.querySelector('[data-decide="approve"][data-aid="${backend.gate1.approval_id}"]').click();`);
    await waitFor(() => chrome.evalJs(`!document.querySelector('[data-decide="approve"][data-aid="${backend.gate1.approval_id}"]')`));
    await chrome.evalJs(`document.getElementById('wkGlobalStopBtn').click();`);
    await waitFor(() => chrome.evalJs(`!!document.getElementById('wkGlobalStopBanner')`));
    await chrome.evalJs(`document.getElementById('wkBannerResumeBtn').click();`);
    await waitFor(() => chrome.evalJs(`!document.getElementById('wkGlobalStopBanner')`));

    // 本人確認待ち3パターンすべての「確認して完了にする」実クリック
    await chrome.evalJs(`document.querySelector('.wk-nav-top [data-wktab="home"]').click();`);
    for (const rid of [backend.subOwnerWait.request.id, backend.subUsedThenConfirm.request.id, backend.subPastExpThenConfirm.request.id]) {
      await waitFor(() => chrome.evalJs(`!!document.querySelector('.wk-req-row[data-req="${rid}"]')`));
      await chrome.evalJs(`document.querySelector('.wk-req-row[data-req="${rid}"]').click();`);
      await waitFor(() => chrome.evalJs(`!!document.getElementById('wkOwnerConfirmDoneBtn') && document.getElementById('wkOwnerConfirmDoneBtn').dataset.rid === '${rid}' && !document.getElementById('wkDecisionBox').textContent.includes('有効期限切れ')`));
      await chrome.evalJs(`document.getElementById('wkOwnerConfirmDoneBtn').click();`);
      await waitFor(() => chrome.evalJs(`!document.getElementById('wkOwnerConfirmDoneBtn')`));
      await waitFor(() => backend.workCalls.some((c) => c.action === 'wk_done' && c.params.request_id === rid)); // 画面は先に変わるので到着を待つ
    }

    // 承認後改ざん send カードの詳細ペイン表示：改ざん検知表示＆実行済みボタン非表示＆再作業戻しボタンあり
    await chrome.evalJs(`document.querySelector('.wk-req-row[data-req="${backend.subTamperedSend.request.id}"]').click();`);
    await waitFor(() => chrome.evalJs(`(() => {
      const box = document.getElementById('wkDecisionBox');
      return !!box && box.textContent.includes('改ざん検知・無効') && !document.getElementById('wkDoneBtn') && !!box.querySelector('[data-reopen-rid="${backend.subTamperedSend.request.id}"]');
    })()`));

    // 無効カード復帰＋単位停止・再開
    await chrome.evalJs(`document.querySelector('.wk-req-row[data-req="${backend.subInvalidGate.request.id}"]').click();`);
    await waitFor(() => chrome.evalJs(`!!document.querySelector('#wkDecisionBox [data-reopen-rid="${backend.subInvalidGate.request.id}"]') && document.getElementById('wkDecisionBox').textContent.includes('無効')`));
    await chrome.evalJs(`document.querySelector('#wkDecisionBox [data-reopen-rid="${backend.subInvalidGate.request.id}"]').click();`);
    await waitFor(() => chrome.evalJs(`!document.querySelector('#wkDecisionBox [data-reopen-rid="${backend.subInvalidGate.request.id}"]')`));

    await waitFor(() => chrome.evalJs(`!!document.getElementById('wkUnitStopBtn')`));
    await chrome.evalJs(`document.getElementById('wkUnitStopBtn').click();`);
    await waitFor(() => chrome.evalJs(`!!document.getElementById('wkUnitResumeBtn')`));
    await chrome.evalJs(`document.getElementById('wkUnitResumeBtn').click();`);
    await waitFor(() => chrome.evalJs(`!document.getElementById('wkUnitResumeBtn')`));

    // 記録＋2D記憶グラフ（1280px）
    await chrome.evalJs(`document.querySelector('.wk-nav-top [data-wktab="records"]').click();`);
    await waitFor(() => chrome.evalJs(`!!document.querySelector('.wk-svg')`));
    await checkNoOverflow(1280, '1280px 記録・記憶グラフ');

    // 390px スマホ下部4ボタン＋全画面詳細の横はみ出しゼロ確認
    await chrome.setViewport(390, 844);
    await chrome.evalJs(`document.querySelector('.wk-nav-bottom [data-wktab="home"]').click();`);
    await checkNoOverflow(390, '390px ホーム');
    await chrome.evalJs(`document.querySelector('#workPage .wk-req-row').click();`);
    await waitFor(() => chrome.evalJs(`document.getElementById('wkRightPane').classList.contains('mobile-open')`));
    await checkNoOverflow(390, '390px 全画面詳細');
    await chrome.evalJs(`document.getElementById('wkCloseMobDetail').click();`);
    for (const tab of ['groups', 'approvals', 'records']) {
      await chrome.evalJs(`document.querySelector('.wk-nav-bottom [data-wktab="${tab}"]').click();`);
      await new Promise((r) => setTimeout(r, 120));
      await checkNoOverflow(390, '390px ' + tab);
    }

    assert.strictEqual(chrome.errors.length, 0, 'コンソール/ページエラーあり: ' + chrome.errors.join(' | '));
    console.log('\n[PASS] 独立「作業層」PWA E2E: 幅390px/1280px固定値比較・5画面＆6分野22単位・管理API連携・連続ルール失敗維持＆成功除外・本人確認待ち3種完了・無効/期限切れ復帰・承認/停止/再開実操作・XSS遮断（エラー0件）');
  } finally {
    if (chrome) await chrome.close();
    server.close();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
