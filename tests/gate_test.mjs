// 操作の分類の試験。実行: node tests/gate_test.mjs
import assert from 'node:assert';
import { classify, signature } from '../agent-server/gate.mjs';
const cmd = (command) => { const c = classify({ kind: 'command', command }); return c.gate || c.need; };
const cases = {
  deploy: ['git push', 'git -C x push origin main', 'cd a && git push --force', 'npx wrangler deploy --env=', './wrangler deploy', 'clasp push', 'npm publish', 'gh pr merge 3', 'terraform apply', "bash -c 'git push'"],
  delete: ['rm a.txt', 'rm -rf dist', '/bin/rm x', 'sudo rm x', 'find . -name a -delete', 'git reset --hard HEAD', 'git clean -fd', 'sqlite3 a "DROP TABLE x"', 'ls; rm x', 'git branch -D x'],
  send: ['curl -X POST https://e.test', "curl -d 'a=1' https://e.test", 'curl --data-raw x https://e.test', 'scp a h:', 'ssh h ls', 'gh pr create', 'gh issue comment 1', 'python3 notify_discord.py'],
  purchase: ['stripe charges create'],
  ask: ['npm test', 'node a.js', 'git commit -m x', 'cat .env', 'ls ../x', 'ls /etc', 'ls $(touch x)', 'ls .ssh', 'git log --output=x', 'curl https://e.test', 'python3 -c "print(1)"', 'format x', 'echo a > b'],
  none: ['ls', 'ls -la src', 'pwd', 'git status']
};
for (const [want, list] of Object.entries(cases)) for (const c of list) assert.strictEqual(cmd(c), want, c);
assert.strictEqual(classify({ kind: 'delete', path: 'a' }).gate, 'delete');
assert.strictEqual(classify({ kind: 'read', path: 'src/a.js' }).need, 'none');
for (const p of ['.env', 'a/.env.local', '/h/.ssh/id_rsa', 'x/api_token.txt', 'k.pem', 'host_key.local.txt']) assert.strictEqual(classify({ kind: 'read', path: p }).need, 'ask', p);
assert.strictEqual(classify({ kind: 'other' }).need, 'ask');
assert.strictEqual(signature({ kind: 'command', command: 'npm run test' }), 'コマンド: npm run');
assert.strictEqual(signature({ kind: 'command', command: 'python3 a.py b' }), 'コマンド: python3 a.py b');
assert.strictEqual(signature({ kind: 'command', command: 'npm test; echo' }), '');
assert.strictEqual(signature({ kind: 'edit', path: '.env' }), '');
console.log('操作の分類 全件 ok');
