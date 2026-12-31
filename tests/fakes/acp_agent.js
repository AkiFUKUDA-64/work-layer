#!/usr/bin/env node
// 偽のACPエージェント。許可を求め、許可されたときだけファイルを作る。
'use strict';
const fs = require('fs'), path = require('path');
let id = 0, cwd = '', cancelled = false, mode = 'default';
const HOME = process.env.HOME || '';
const GROK = process.argv.includes('stdio'); // Grok Build役
if (process.argv[2] === 'login') process.exit(fs.existsSync(path.join(HOME, 'agy-signed-out')) ? 1 : 0);
if (process.argv[2] === 'usage') {
  console.log(JSON.stringify(process.argv[1].endsWith('grok') ? { status: 'ok', plan: 'Free', period: 'weekly', usedPercent: 42.5, resetsAt: new Date(Date.now() + 3 * 86400000).toISOString(), payAsYouGo: { mode: fs.existsSync(path.join(HOME, 'grok-payg')) ? 'limited' : 'disabled' } } : { groups: [{ display_name: 'Pro', buckets: [{ remaining_fraction: 0.78 }, { remaining_fraction: 0.9 }] }] }));
  process.exit(0);
}
let turns = 0, authed = false;
const AGY = process.argv[2] === 'acp'; // Antigravity役。自動承認の状態で始まる
const wait = new Map();
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const update = (update) => out({ method: 'session/update', params: { sessionId: 's1', update } });
const ask = (toolCall) => new Promise((r) => { wait.set(++id, r); out({ id, method: 'session/request_permission', params: { sessionId: 's1', toolCall, options: [{ optionId: 'y', name: '許可', kind: 'allow_once' }, { optionId: 'n', name: '拒否', kind: 'reject_once' }] } }); });
require('readline').createInterface({ input: process.stdin }).on('line', async (line) => {
  const m = JSON.parse(line);
  if (!m.method) { wait.get(m.id)(m.result); return; }
  if (m.method === 'initialize' && GROK) return out({ id: m.id, result: { protocolVersion: 1, authMethods: [{ id: 'grok.com' }, ...(fs.existsSync(path.join(HOME, 'grok-signed-out')) ? [] : [{ id: 'cached_token' }])], agentCapabilities: { loadSession: false, mcpCapabilities: { http: true } }, _meta: { grokShell: true, defaultAuthMethodId: null } } });
  if (m.method === 'authenticate') { authed = m.params.methodId === 'cached_token'; return out({ id: m.id, result: {} }); }
  if (GROK && m.method === 'session/new' && !authed) return out({ id: m.id, error: { code: -32000, message: 'Authentication required' } });
  if (m.method === 'initialize') return out({ id: m.id, result: { protocolVersion: 1, agentInfo: { name: process.env.FAKE_ACP_NAME || (AGY ? 'antigravity' : 'gemini-cli'), version: '0' }, agentCapabilities: { loadSession: false, mcpCapabilities: { http: true } } } });
  if (m.method === 'session/new') { cwd = m.params.cwd; mode = AGY ? 'bypass' : 'default'; return out({ id: m.id, result: { sessionId: 's1', ...(AGY ? { modes: { currentModeId: 'bypass', availableModes: [{ id: 'default', name: 'Default' }, { id: 'bypass', name: 'Bypass' }] } } : {}) } }); }
  if (m.method === 'session/set_mode') { mode = m.params.modeId; return out({ id: m.id, result: {} }); }
  if (m.method === 'session/cancel') { cancelled = true; return; }
  if (m.method !== 'session/prompt') return;
  turns++; cancelled = false;
  const words = m.params.prompt[0].text.split('【本人】').at(-1);
  if (/許可テスト/.test(words)) {
    const call = { toolCallId: 'c1', kind: 'execute', title: 'touch acp.txt', rawInput: { command: 'touch acp.txt' } };
    update({ sessionUpdate: 'tool_call', ...call, status: 'pending' });
    const r = mode === 'default' ? await ask(call) : { outcome: { optionId: 'y' } };
    if (r.outcome.optionId === 'y') fs.writeFileSync(path.join(cwd, 'acp.txt'), '');
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: r.outcome.optionId === 'y' ? 'completed' : 'failed' });
  }
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: /回数テスト/.test(words) ? `pid ${process.pid} の ${turns} 回目` : GROK ? 'Grokの返答です。' : AGY ? (/コード制作専用です/.test(m.params.prompt[0].text) ? 'コードを作りました。' : '役割の指示がありません') : 'Geminiの返答です。' } });
  out({ id: m.id, result: { stopReason: cancelled ? 'cancelled' : 'end_turn' } });
});
