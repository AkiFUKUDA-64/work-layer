// 偽のGeminiアプリ。作業層のコネクタ（/mcp）で依頼を受け取り、返答する。
'use strict';
const { KEYS } = require('../worker_runtime');
module.exports = (w, ai = 'Gemini') => {
  let on = true, n = 0;
  const use = async (name, args = {}) => (await (await fetch(w.url + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + KEYS[ai], 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } }) })).json()).result.content[0].text;
  (async () => {
    while (on) {
      try { const t = await use('work_inbox'); if (t.includes('\n[')) for (const i of JSON.parse(t.slice(t.indexOf('\n['))) ) await use('work_reply', { request_id: i.request_id, version: i.version, text: ai + 'の返答です。' }); } catch { /* 終了中 */ }
      await new Promise((r) => setTimeout(r, 150));
    }
  })();
  return { close: () => { on = false; } };
};
