// 偽の `musegadget run`。公式の Muse Gadget SDK（linux/）と同じローカルソケットの形式で話す。
'use strict';
const net = require('net'), fs = require('fs');
/** gid: ソケットの持ち主グループ。本物は専用アカウントのグループになる（既定は自分と違う番号） */
module.exports = (file, { name = '偽ムニン', gid = process.getgid() + 4321 } = {}) => new Promise((ready) => {
  const seen = [], known = new Set(), subs = new Map(), open = new Set(), routing = new Set();
  const emit = (sid, event, payload) => { for (const s of subs.get(sid) || []) s.write(JSON.stringify({ type: 'chat_event', event: { type: 'event', event, payload: { session_id: sid, ...payload } } }) + '\n'); };
  const server = net.createServer((s) => {
    open.add(s); s.on('error', () => {}); s.on('close', () => { open.delete(s); for (const x of subs.values()) x.delete(s); });
    let buf = '';
    s.on('data', async (d) => {
      buf += d;
      if (!buf.includes('\n')) return;
      const m = JSON.parse(buf.slice(0, buf.indexOf('\n'))); buf = '';
      const reply = (o) => s.end(JSON.stringify(o) + '\n');
      if (m.op === 'muse_name') return reply({ ok: true, muse_name: name });
      if (m.op === 'subscribe_chat') {
        if (!known.has(m.session_id)) return reply({ type: 'error', error: '404' });
        if (!subs.has(m.session_id)) subs.set(m.session_id, new Set());
        subs.get(m.session_id).add(s); return s.write('{"type":"ready"}\n');
      }
      seen.push(m); known.add(m.session_id);
      const words = m.message, last = words.split('【本人】').at(-1), id = 'm' + seen.length;
      let text = name + 'が直接答えます。'.repeat(8);
      if (/- work_route:/.test(words) || (routing.has(m.session_id) && /道具の結果/.test(words))) {
        routing.add(m.session_id);
        const again = /道具の結果/.test(words); // コードの宣言を1回目は忘れる。断られたら付ける
        text = 'では振り分けます。\n```work\n' + JSON.stringify({ tool: 'work_route', args: { assignee: /コードを作って/.test(last) || again ? 'Antigravity' : 'Gemini', ...(again ? { code: true } : {}) } }) + '\n```';
      } else if (/無言テスト/.test(last)) return reply({ ok: true, reply: null });
      else if (/送信カードテスト/.test(last)) text = '確認します。\n```work\n' + JSON.stringify({ tool: 'work_gate', args: { kind: 'send', target: '架空の宛先', what_changes: '案内を送る', audit_result: '確認済み', rollback: '取り消せない', content: '架空の案内' } }) + '\n```';
      else {
        await new Promise((r) => setTimeout(r, 500));
        emit(m.session_id, 'message.user', { content: words });
        for (const part of text.match(/[\s\S]{1,8}/g)) { emit(m.session_id, 'delta.text_append', { message_id: id, text: part }); await new Promise((r) => setTimeout(r, 40)); }
      }
      return reply({ ok: true, reply: text, partial: false });
    });
  });
  server.listen(file, () => { fs.chownSync(file, 0, gid); ready({ seen, open, close: () => { for (const s of open) s.destroy(); server.close(); } }); });
});
