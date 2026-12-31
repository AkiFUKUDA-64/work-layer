// 実Chromeを操作する小さな補助（外部ライブラリなし・CDP直結）
'use strict';
const fs = require('fs'), os = require('os'), path = require('path');
const { spawn } = require('child_process');
const CHROME = process.env.CHROME || ['/usr/bin/google-chrome', '/opt/pw-browsers/chromium', '/opt/ms-playwright/chromium-1255/chrome-linux64/chrome'].find((p) => fs.existsSync(p));

async function launch(url, w = 1280, h = 840) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wk-e2e-'));
  const proc = spawn(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--remote-debugging-port=0', `--user-data-dir=${dir}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const browserWs = await new Promise((res, rej) => {
    let buf = '';
    const t = setTimeout(() => rej(new Error('Chromeが起動しません')), 15000);
    proc.stderr.on('data', (c) => { buf += c; const m = buf.match(/DevTools listening on (ws:\S+)/); if (m) { clearTimeout(t); res(m[1]); } });
  });
  const list = await (await fetch('http://' + new URL(browserWs).host + '/json/list')).json();
  const ws = new WebSocket(list.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  let seq = 0;
  const wait = new Map(), errors = [], requests = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id) { const p = wait.get(m.id); wait.delete(m.id); if (m.error) p[1](new Error(m.error.message)); else p[0](m.result); }
    else if (m.method === 'Runtime.exceptionThrown') errors.push('例外: ' + JSON.stringify(m.params.exceptionDetails).slice(0, 300));
    else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push(m.params.entry.text + ' ' + (m.params.entry.url || ''));
    else if (m.method === 'Network.requestWillBeSent') requests.push({ url: m.params.request.url, body: m.params.request.postData || '' });
  };
  const send = (method, params) => new Promise((a, b) => { wait.set(++seq, [a, b]); ws.send(JSON.stringify({ id: seq, method, params: params || {} })); });
  for (const d of ['Page', 'Runtime', 'Log', 'Network']) await send(d + '.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 700 });
  const js = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('画面内エラー: ' + JSON.stringify(r.exceptionDetails).slice(0, 500));
    return r.result.value;
  };
  const until = async (expression, ms = 6000, label = expression) => {
    const end = Date.now() + ms;
    for (;;) { const v = await js(expression).catch(() => null); if (v) return v; if (Date.now() > end) throw new Error('待ち時間切れ: ' + label + '\n' + await js('document.body.innerText.slice(0, 900)')); await new Promise((r) => setTimeout(r, 15)); }
  };
  await send('Page.navigate', { url });
  return {
    send, js, until, errors, requests,
    shot: async (f) => fs.writeFileSync(f, Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64')),
    close: () => { try { ws.close(); } catch {} proc.kill('SIGKILL'); try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* 一時フォルダの消し残しは試験結果に影響しない */ } }
  };
}
module.exports = { launch };
