// 偽の掲示板とムニン。見張り（WORK_KEY_WATCH の常駐接続）と同じ形で知らせを受け、ムニンの鍵で作業層APIを呼ぶ。
'use strict';
const { WATCH_KEY } = require('../worker_runtime');
module.exports = async function startBoard(w) {
  const posts = [], seen = new Set();
  const ws = new WebSocket(w.url.replace(/^http/, 'ws') + '/ws');
  await new Promise((r) => { ws.onopen = r; });
  ws.onmessage = async (e) => {
    for (const r of JSON.parse(e.data).requests || []) {
      const tag = r.id + r.status;
      if (r.assignee !== 'ムニン' || r.noted || r.unit_stopped || !/振り分け待ち|作業中/.test(r.status) || seen.has(tag)) continue;
      seen.add(tag);
      posts.push(r);
      await w.post({ action: 'wk_watch_note', wkey: WATCH_KEY, params: { id: r.id, status: r.status, assignee: r.assignee, delivered: true } });
      if (/^MEM-/.test(r.id)) {
        for (const c of (await w.ai('ムニン', 'wk_next', {})).data.memory_candidates || []) if (!/失敗/.test(c.summary)) await w.ai('ムニン', 'wk_memory', /見送る/.test(c.summary) ? { candidate_id: c.id, reject: true, reason: '一時的' } : { candidate_id: c.id });
        continue;
      }
      const it = (await w.ai('ムニン', 'wk_next', { request_id: r.id })).data.items[0];
      const last = it.body.split('【本人】').at(-1);
      if (r.status === '作業中') await w.ai('ムニン', 'wk_reply', { request_id: r.id, version: it.version, text: 'ムニンの返答です。' });
      else {
        // コードの依頼なら code: true。それ以外は、わざと宣言なしでコード制作専用のAIを先に選び、断られたら次を選ぶ
        const code = /コードを作って/.test(last);
        for (const assignee of code ? [/Antigravity/.test(last) ? 'Antigravity' : 'Claude Code'] : ['Antigravity', 'Claude Code', 'Gemini']) if ((await w.ai('ムニン', 'wk_route', { request_id: r.id, assignee, ...(code ? { code } : {}) })).ok) break;
      }
      seen.delete(tag); // 続きの発言でまた知らせが来る
    }
  };
  ws.send(JSON.stringify({ type: 'auth', watch: true, wkey: WATCH_KEY }));
  return { posts, close: () => ws.close() };
};
