// AI側の常駐受信（任意）。担当の依頼が来た瞬間に、受け箱を1行のJSONとして標準出力へ出す。定期確認は不要。
// 使い方: WORK_API=https://… WORK_AI=ムニン WORK_KEY=（本人が環境変数で渡す） node 受信待ち.mjs | あなたの起動処理
const { WORK_API, WORK_AI, WORK_KEY } = process.env;
if (!WORK_API || !WORK_AI || !WORK_KEY) { console.error('WORK_API / WORK_AI / WORK_KEY を環境変数で指定してください'); process.exit(1); }
const url = WORK_API.replace(/^http/, 'ws').replace(/\/+$/, '') + '/ws';
const WAIT = [200, 500, 1000, 2000, 5000, 10000];
let tries = 0;

function connect() {
  const ws = new WebSocket(url);
  let pong = true, timer;
  const again = () => { clearInterval(timer); ws.onclose = null; try { ws.close(); } catch {} setTimeout(connect, WAIT[Math.min(tries++, WAIT.length - 1)]); };
  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'auth', ai: WORK_AI, wkey: WORK_KEY }));
    timer = setInterval(() => { if (!pong) return again(); pong = false; ws.send('ping'); }, 25000);
  };
  ws.onmessage = (ev) => {
    if (ev.data === 'pong') { pong = true; return; }
    tries = 0;
    console.log(ev.data);
  };
  ws.onclose = (ev) => {
    if (ev.code === 4401) { console.error('AI鍵が正しくありません'); process.exit(1); }
    again();
  };
  ws.onerror = () => {};
}
connect();
