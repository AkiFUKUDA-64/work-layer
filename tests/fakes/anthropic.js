// 偽のAnthropic API。本物のClaude CLIを、通信先だけ差し替えて動かすために使う。応答は最後の発言の合言葉で決まる。
'use strict';
const http = require('http');
module.exports = () => new Promise((ready) => {
  const seen = [], self = { overage: false };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      if (!req.url.startsWith('/v1/messages') || req.url.includes('count_tokens')) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"input_tokens":1}'); }
      const b = JSON.parse(raw), last = b.messages.filter((m) => m.role === 'user').at(-1);
      const blocks = Array.isArray(last.content) ? last.content : [{ type: 'text', text: last.content }];
      const result = blocks.find((x) => x.type === 'tool_result');
      const words = blocks.filter((x) => x.type === 'text').map((x) => x.text).join('\n');
      const ask = words.includes('【本人】') ? words.slice(words.lastIndexOf('【本人】')) : result ? '' : words;
      seen.push({ words, messages: b.messages.length, system: JSON.stringify(b.system || '') });
      let out = [{ text: '承知しました。架空の返答です。' }];
      if (result && ask.length < 5) out = [{ text: '結果: ' + JSON.stringify(result.content).slice(0, 300) + (result.is_error ? '（失敗）' : '（成功）') + '。' }];
      else if (/本番反映が承認されました/.test(words)) out = [{ tool: 'Bash', input: { command: words.split('\n\n')[1] } }];
      else if (/反映テスト/.test(ask)) out = [{ text: '反映します。' }, { tool: 'Bash', input: { command: './wrangler deploy' } }];
      else if (/鍵の読取テスト/.test(ask)) out = [{ tool: 'Read', input: { file_path: words.match(/PATH=(\S+)/)[1] } }];
      else if (/鍵のcatテスト/.test(ask)) out = [{ tool: 'Bash', input: { command: 'cat .env' } }];
      else if (/許可テスト/.test(ask)) out = [{ tool: 'Bash', input: { command: 'touch made.txt' } }];
      else if (/長い作業/.test(ask)) out = [{ tool: 'Bash', input: { command: 'touch started.txt; sleep 61.73; touch finished.txt' } }];
      else if (/記憶テスト/.test(ask)) out = [{ tool: 'mcp__work__work_remember', input: { summary: '同期は60分ごとに動かす', body: '短くすると制限にかかる。60分ごとで安定。' } }, { tool: 'mcp__work__work_remember', input: { summary: '見送る: 今日だけの状況' } }];
      else if (/記憶を使うテスト/.test(ask)) out = [{ tool: 'mcp__work__work_recall', input: { ids: ['M001'] } }];
      else if (/記憶を探すテスト/.test(ask)) out = [{ tool: 'mcp__work__work_search', input: { subject: 'LMS同期・課題管理', predicate: '決まり' } }];
      else if (/番号テスト/.test(ask)) out = [{ text: '連絡先は 090-1234-5678 です。' }];
      else if (/長文テスト/.test(ask)) out = [{ text: '一つ目の文です。'.repeat(40), slow: 25 }];
      res.writeHead(200, { 'Content-Type': 'text/event-stream', ...(self.overage ? { 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-representative-claim': 'five_hour', 'anthropic-ratelimit-unified-reset': String(Math.floor(Date.now() / 1000) + 3600), 'anthropic-ratelimit-unified-overage-status': 'allowed', 'anthropic-ratelimit-unified-overage-in-use': 'true' } : {}) });
      const ev = (type, d) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
      ev('message_start', { message: { id: 'msg_' + seen.length, type: 'message', role: 'assistant', model: b.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
      for (const [index, o] of out.entries()) {
        if (o.tool) {
          ev('content_block_start', { index, content_block: { type: 'tool_use', id: `toolu_${seen.length}_${index}`, name: o.tool, input: {} } });
          ev('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(o.input) } });
        } else {
          ev('content_block_start', { index, content_block: { type: 'text', text: '' } });
          for (const part of o.text.match(/[\s\S]{1,8}/g)) { ev('content_block_delta', { index, delta: { type: 'text_delta', text: part } }); if (o.slow) await new Promise((r) => setTimeout(r, o.slow)); }
        }
        ev('content_block_stop', { index });
      }
      ev('message_delta', { delta: { stop_reason: out.some((o) => o.tool) ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
      ev('message_stop', {});
      res.end();
    });
  });
  server.listen(0, '127.0.0.1', () => ready(Object.assign(self, { url: 'http://127.0.0.1:' + server.address().port, seen, close: () => { server.closeAllConnections(); server.close(); } })));
});
