// Muse Code（公式 @muse-code/sdk）。`muse serve` を直接起動する。
// 呼び出し順と許可の選択肢の扱いは T3 Code（MIT, Copyright (c) 2026 T3 Tools Inc.）の provider-muse にならう。
import { spawnMspConnection } from '@muse-code/sdk';
import { realpathSync } from 'node:fs';

const SHELL = /shell|bash|exec_command/i;
const args = (item) => { try { return JSON.parse(item.args || '{}'); } catch { return {}; } };
const itemOp = (item) => {
  const a = args(item);
  if (item.kind === 'userShell' || SHELL.test(item.tool || '')) return { kind: 'command', command: item.commandText || a.command || a.cmd || item.tool, tool: item.tool };
  const path = a.path || a.file_path || '';
  return { kind: /write|edit|patch/i.test(item.tool || '') ? 'edit' : 'other', path, tool: item.tool, detail: [item.tool, path].filter(Boolean).join(' ') };
};
const approvalOp = (p) => {
  const s = p.subject || {};
  if (s.kind === 'shell') return { kind: 'command', command: s.command || p.rawArgs || '', tool: p.toolName };
  if (s.kind === 'fileAccess') return { kind: s.access === 'read' ? 'read' : s.access === 'delete' ? 'delete' : 'edit', path: s.path || s.target || '', tool: p.toolName };
  return { kind: 'other', tool: p.toolName || s.kind, detail: [p.toolName || s.kind, s.host || s.target || s.path || p.rawArgs].filter(Boolean).join(' ') };
};
const pick = (choices, decisions) => choices.find((c) => decisions.includes(c.decision) && c.scope === 'once') || choices.find((c) => decisions.includes(c.decision));

export async function run(ctx, conf) {
  const cwd = realpathSync(ctx.cwd);
  const handshake = spawnMspConnection({ command: ctx.which(conf.command || 'muse'), args: [...(conf.args || []), 'serve', '--trust-workspace'], cwd, env: { ...ctx.env, MUSE_NO_AUTO_UPDATE: '1' }, shutdownTimeoutMs: 5000 });
  const timer = setTimeout(() => handshake.close().catch(() => {}), 20000);
  let host, stop;
  try {
    host = await handshake.initialize({ clientInfo: { name: 'work_layer', title: 'Work Layer', version: '1' }, capabilities: { requestedCapabilities: ['sessionMcp'] } });
    clearTimeout(timer);
    const c = host.connection;
    if (!(host.initializeResult.grantedCapabilities || []).includes('sessionMcp')) throw new Error('Muse Codeを更新してください（作業層の道具を渡せない版です）');
    const config = { mcpServers: { work: { transport: 'streamableHttp', mode: 'optional', url: ctx.mcp.url, headers: { Authorization: ctx.mcp.authorization } } } };
    const perm = { permissionProfile: ':ask-me' };

    let sessionId = '', prompt = ctx.run.full;
    if (ctx.run.session) {
      try {
        await c.command('session/resume', { sessionId: ctx.run.session, excludeItems: true, config, ...perm }, { maxAttempts: 1 });
        await c.command('session/setApprovalMode', { sessionId: ctx.run.session, mode: 'promptUnmatched' }, { maxAttempts: 1 });
        sessionId = ctx.run.session; prompt = ctx.run.prompt;
      } catch { /* 前の続きが無ければ新しく始める */ }
    }
    if (!sessionId) {
      const id = c.mintCommandId();
      const s = await c.command('session/start', { sessionId: id, workspaceRoot: cwd, config, providerId: 'meta', approvalMode: 'promptUnmatched', ...perm, ...(conf.model ? { modelId: conf.model } : {}) }, { maxAttempts: 1 });
      sessionId = s.session.sessionId;
    }
    ctx.session(sessionId);

    const turnId = c.mintCommandId();
    const texts = new Map(), asked = new Set();
    const done = new Promise((resolve, reject) => {
      const approve = async (p) => {
        const need = p.approvalId + '#' + JSON.stringify(p.currentRequirementId);
        if (asked.has(need)) return;
        asked.add(need);
        const op = approvalOp(p);
        const r = /^(?:mcp__)?work(?:__|[/.:])/.test(p.toolName || '') ? { allow: true } : await ctx.permit(op);
        const choice = r.allow ? pick(p.availableChoices, ['approved']) : pick(p.availableChoices, ['denied']) || pick(p.availableChoices, ['abort']);
        if (!choice) throw new Error('Museが選べる許可を示しませんでした');
        await c.command('approval/decide', { sessionId, approvalId: p.approvalId, requirementId: p.currentRequirementId, choiceId: choice.choiceId }, { maxAttempts: 1 });
      };
      c.onNotification(({ method, params: p }) => {
        if (!p || (p.sessionId && p.sessionId !== sessionId)) return;
        if (method === 'approval/requested' || method === 'approval/updated') approve(p).catch(reject);
        else if (method === 'userInput/requested') {
          // 選択式の質問は使わず、本文で尋ねさせる
          c.command('userInput/cancel', { sessionId, userInputId: p.userInputId }, { maxAttempts: 1 }).catch(() => c.command('turn/interrupt', { sessionId, turnId }, { maxAttempts: 1 }).catch(() => {}));
        } else if (method === 'item/delta' && (p.field || 'text') === 'text' && texts.has(p.itemId)) {
          texts.set(p.itemId, texts.get(p.itemId) + p.delta);
          ctx.partial(p.itemId, texts.get(p.itemId));
        } else if (/^item\/(?:started|updated|completed)$/.test(method)) {
          const it = p.item;
          if (it.turnId && it.turnId !== turnId) return;
          if (it.kind === 'agentMessage') {
            texts.set(it.itemId, it.text || texts.get(it.itemId) || '');
            if (method === 'item/completed') ctx.text(it.itemId, texts.get(it.itemId));
          } else if ((it.tool || it.kind === 'userShell') && !/^(?:mcp__)?work(?:__|[/.:])/.test(it.tool || '')) {
            ctx.step(it.itemId, itemOp(it), it.status === 'inProgress' || it.status === 'running' ? 'running' : it.status === 'completed' && !it.exitCode ? 'done' : 'failed');
          }
        } else if (method === 'turn/completed' && p.turnId === turnId) {
          if (p.terminal === 'completed' || ctx.signal.aborted) resolve(); else reject(new Error((p.error && p.error.message) || p.reason || 'Muse: ' + p.terminal));
        }
      });
      c.onServerRequest(async () => ({}));
      c.closed.then(() => reject(new Error('Museが途中で終了しました')), reject);
    });
    done.catch(() => {});
    stop = () => { c.command('turn/interrupt', { sessionId, turnId }, { maxAttempts: 1 }).catch(() => {}); };
    ctx.signal.addEventListener('abort', stop, { once: true });
    await c.command('turn/start', { sessionId, input: [{ type: 'text', text: ctx.run.system }, { type: 'text', text: prompt }], displayText: '作業層からの依頼', workspaceRoots: [cwd], ifBusy: 'queue' }, { commandId: turnId });
    await done;
  } finally {
    clearTimeout(timer);
    if (stop) ctx.signal.removeEventListener('abort', stop);
    await handshake.close().catch(() => {});
  }
}
