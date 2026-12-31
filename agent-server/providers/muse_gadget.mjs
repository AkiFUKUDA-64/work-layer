// Museアカウントの本人のMuse（フギン・ムニン）と直接話す。公式の Muse Gadget SDK（https://github.com/meta/muse-gadget-sdk の linux/）の
// 常駐サービス `musegadget run` が開くローカルソケットへ、1行のJSONを送る。Museの認証情報はサービスだけが持ち、ここへは来ない。
// ・返答の確定は、サービスの wait（どの発言への返答かをサービスが判定する）に任せる。購読は書きかけの表示だけに使う
// ・Museアプリ側のチャットは、席と単位ごとに1つへ固定する（会話のたびに増やさない）。順番に1件ずつ使う
// ・Museに作業層の道具を直接渡す方法が無いため、返答の中の ```work の枠を道具の呼び出しとして扱う
import { connect } from 'node:net';
import { statSync } from 'node:fs';
import { createHash } from 'node:crypto';

const WAIT_S = 600, ROUNDS = 6;
const BLOCK = /```work[ \t]*\r?\n([\s\S]*?)```/g;
const chats = new Map(); // チャット → { tail: 前の利用が終わるのを待つ約束, last: 最後に使った依頼 }
const MUST = { route: 'work_route', verify: 'work_verify' };

/** 1行送り、届いた行を順に onLine へ渡す。onLine が値を返したら終わり */
function talk(path, request, onLine, { signal, ms }) {
  return new Promise((resolve, reject) => {
    const s = connect(path);
    let buf = '';
    const end = (f, v) => { clearTimeout(t); if (signal) signal.removeEventListener('abort', stop); s.destroy(); f(v); };
    const stop = () => end(reject, new Error('停止しました'));
    const t = setTimeout(() => end(reject, new Error('Museガジェットが応答しません')), ms);
    if (signal) { if (signal.aborted) return stop(); signal.addEventListener('abort', stop, { once: true }); }
    s.setEncoding('utf8');
    s.on('connect', () => s.write(JSON.stringify(request) + '\n'));
    s.on('error', (e) => end(reject, new Error('Museガジェットにつながりません（' + e.code + '）')));
    s.on('close', () => end(reject, new Error('Museガジェットとの接続が切れました')));
    s.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0;) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let v;
        try { v = onLine(JSON.parse(line)); } catch (e) { return end(reject, e); }
        if (v !== undefined) return end(resolve, v);
      }
    });
  });
}

/** 使える状態か。使えなければ理由 */
export async function check(c, path) {
  let st;
  try { st = statSync(path); } catch { return 'Museガジェットのソケットがありません（musegadget が動いていません）'; }
  if (!st.isSocket()) return 'socket がソケットではありません';
  // ガジェットのMuseは、そのアカウントの権限でコマンドを確認なしに実行できる。本人のアカウントで動かすと承認ゲートを通らない操作ができてしまう
  if (process.getuid && (st.gid === process.getgid() || (st.uid !== 0 && st.uid === process.getuid()))) return 'ガジェットが本人のアカウントで動いています。承認なしにPCを操作できてしまうため、専用アカウントで入れ直してください';
  try {
    const r = await talk(path, { op: 'muse_name' }, (m) => m, { ms: 4000 });
    if (!r.ok) return 'ガジェットがMuseにつながっていません';
    if (c.muse_name && r.muse_name !== c.muse_name) return `つながっているMuseの名前が設定と違います（${r.muse_name || '不明'}）。アカウントの取り違えを確かめてください`;
  } catch (e) { return e.message; }
  return '';
}

function parse(answer) {
  const calls = [];
  const text = answer.replace(BLOCK, (_, body) => {
    try { const j = JSON.parse(body); calls.push({ name: String(j.tool), args: j.args && typeof j.args === 'object' ? j.args : {} }); } catch { calls.push({ name: '', args: {} }); }
    return '';
  }).trim();
  return { text, calls };
}

const guide = (tools) => ['作業層の道具は、返答の最後に次の形の枠を書くと使えます（1つの枠に1回分のJSON）。結果は次の発言で返します。', '```work', '{"tool": "道具の名前", "args": { }}', '```',
  ...tools.map((t) => `- ${t.name}: ${t.description} args: ${JSON.stringify(t.inputSchema.properties)} 必須: ${(t.inputSchema.required || []).join(', ')}`)].join('\n');

/** 席・単位・用途から決まる、いつも同じチャットのid */
export function chatId(ai, unit, purpose) {
  const h = createHash('sha256').update(['work-layer', ai, purpose === 'work' ? unit : purpose].join('\n')).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export async function run(ctx, conf) {
  const id = chatId(ctx.run.ai, ctx.run.unit_id, ctx.run.purpose);
  const chat = chats.get(id) || { tail: Promise.resolve(), last: '' };
  chats.set(id, chat);
  const before = chat.tail;
  let free;
  chat.tail = new Promise((r) => { free = r; });
  try {
    await Promise.race([before, new Promise((r) => { if (ctx.signal.aborted) r(); else ctx.signal.addEventListener('abort', r, { once: true }); })]);
    if (!ctx.signal.aborted) await talkOver(ctx, conf, id, chat);
  } finally { before.then(free); }
}

async function talkOver(ctx, conf, session, chat) {
  if (ctx.run.gate) throw new Error('本番反映は、Muse Code（type: muse）で動くフギンだけが実行できます。承認はまだ使っていません');
  const path = conf.socket, must = MUST[ctx.run.purpose];
  // 直前も同じ依頼の会話なら続きだけ、別の会話が間に入ったなら全文を渡す
  const follows = !!ctx.run.request_id && ctx.run.session === session && chat.last === ctx.run.request_id;
  chat.last = ''; // 途中で終わったら、次は全文を渡す
  ctx.session(session);
  let message = [ctx.run.system, guide(ctx.mcp.tools), follows ? ctx.run.prompt : ctx.run.full].join('\n\n'), done = false;

  for (let round = 1; round <= ROUNDS; round++) {
    const item = 'g' + round, mark = `（作業層 ${ctx.run.id.slice(-12)}-${round}）`;
    const answer = await ask(ctx, path, session, mark + '\n' + message, mark, must ? null : item);
    const { text, calls } = parse(answer);
    if (must !== 'work_route' && text) ctx.text(item, text); // 振り分けは道具だけを使い、文章は会話に出さない
    const results = [];
    let gated = false;
    for (const c of calls.slice(0, 10)) {
      const r = c.name ? await ctx.mcp.use(c.name, c.args) : { text: '枠の中のJSONを読めませんでした。', isError: true };
      if (c.name === must && !r.isError) done = true;
      if (c.name === 'work_gate' && !r.isError) gated = true;
      results.push({ ...r, name: c.name });
    }
    if (gated || (must && done)) return;
    if (must) results.push({ name: must, text: `まだ記録されていません。${must} の枠を書いてください。`, isError: true });
    if (!results.some((r) => r.isError || r.name === 'work_recall')) {
      if (!text && !calls.length) throw new Error('Museが文章を返しませんでした');
      chat.last = ctx.run.request_id || '';
      return;
    }
    message = '道具の結果です。続けてください。\n\n' + results.map((r) => `[${r.name || '不明'}] ${r.text}`).join('\n\n');
  }
  throw new Error(must === 'work_route' ? 'ムニンが担当を決められませんでした。担当を選んで送ってください' : '道具のやり取りが長く続いたため止めました');
}

async function ask(ctx, path, session, message, mark, item) {
  const over = new AbortController();
  const signal = AbortSignal.any([ctx.signal, over.signal]);
  if (item) follow(ctx, path, session, mark, item, signal);
  try {
    const r = await talk(path, { message, session_id: session, wait: WAIT_S }, (m) => m, { signal: ctx.signal, ms: (WAIT_S + 30) * 1000 });
    if (!r.ok) throw new Error('Museへ送れませんでした: ' + String(r.error || '').slice(0, 200));
    if (typeof r.reply !== 'string') throw new Error('Museの返答を受け取れませんでした。Museアプリ側では続いている場合があります');
    if (r.partial) throw new Error('Museの返答が途中で切れました。Museアプリ側では続いている場合があります');
    return r.reply;
  } finally { over.abort(); }
}

/** 書きかけの表示。自分の発言（mark）より後ろだけを見る。失敗しても返答には影響しない */
async function follow(ctx, path, session, mark, item, signal) {
  const texts = new Map();
  let mine = false;
  while (!signal.aborted) {
    await talk(path, { op: 'subscribe_chat', session_id: session }, (m) => {
      const e = m.type === 'chat_event' && m.event, p = e && e.payload;
      if (m.type === 'error') return true; // 新しい会話は、最初の発言が届くまで購読できない
      if (!p || typeof p !== 'object') return undefined;
      if (e.event === 'message.user') mine = [p.display_text, p.content, p.text].some((x) => typeof x === 'string' && x.includes(mark));
      if (!mine || e.event !== 'delta.text_append' || typeof p.text !== 'string') return undefined;
      const id = String(p.message_id || e.message_id || '');
      texts.set(id, ((texts.get(id) || '') + p.text).slice(-100000));
      const shown = [...texts.values()].join('\n\n').split('```work')[0].replace(/`{1,3}w?o?r?$/, '');
      if (shown.trim() && !signal.aborted) ctx.partial(item, shown);
      return undefined;
    }, { signal, ms: WAIT_S * 1000 }).catch(() => {});
    texts.clear();
    if (!signal.aborted) await new Promise((r) => setTimeout(r, 300));
  }
}
