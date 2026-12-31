// AIの操作を4つに分ける。承認の判断そのものは台帳（gas/承認.js）が行い、ここは「どの承認が要るか」だけを決める。
// 見落としても無断では実行されない: 分類できない操作はすべて本人への確認（ask）になる。
const START = String.raw`(?:^|[\s;&|()\x60'"/])`;
const has = (re) => new RegExp(START + re, 'i');

const RULES = [
  ['deploy', [
    has(String.raw`git\b[^;&|\n]*\spush\b`), has(String.raw`gh\s+(?:pr\s+merge|release\s+(?:create|upload|edit)|workflow\s+run|repo\s+(?:create|edit|sync))\b`),
    has(String.raw`(?:npm|pnpm|yarn|cargo|twine|gem)\s+(?:run\s+)?(?:publish|upload|deploy|release)\b`),
    has(String.raw`(?:wrangler|clasp|vercel|netlify|firebase|flyctl|fly|heroku|serverless|sam|cdk|pulumi)\b[^;&|\n]*\b(?:deploy|push|publish|rollback|promote|up|secret|migrations|execute|run|create-deployment|--prod)\b`),
    has(String.raw`(?:terraform|tofu)\b[^;&|\n]*\b(?:apply|destroy|import)\b`), has(String.raw`kubectl\b[^;&|\n]*\b(?:apply|create|replace|patch|rollout|scale|set|edit)\b`),
    has(String.raw`(?:gcloud|aws|az)\b[^;&|\n]*\b(?:deploy|create|update|put|set|start|stop)\b`), has(String.raw`docker\s+push\b`)
  ]],
  ['delete', [
    has(String.raw`(?:rm|rmdir|unlink|shred|truncate|trash|trash-put|srm|del|rimraf)(?=\s|$)`), /\bfind\b[^;&|\n]*\s-(?:delete|exec(?:dir)?\s+\S*rm)\b/i,
    has(String.raw`git\b[^;&|\n]*\s(?:clean\b|reset\s[^;&|\n]*--hard|branch\s[^;&|\n]*(?:-D|--delete)|rm\b|stash\s+(?:drop|clear)|worktree\s+remove)`),
    /\b(?:drop\s+(?:table|database|schema|index)|delete\s+from|truncate\s+table)\b/i, has(String.raw`gh\b[^;&|\n]*\sdelete\b`),
    has(String.raw`(?:kubectl|gcloud|aws|az|wrangler|docker)\b[^;&|\n]*\b(?:delete|destroy|remove|rm|rmi|prune|rb)\b`), /\b(?:unlinkSync|rmSync|rmtree|os\.remove|os\.unlink|shutil\.rmtree)\b/
  ]],
  ['send', [
    has(String.raw`curl\b[^;&|\n]*\s(?:-X\s*=?['"]?(?:POST|PUT|PATCH|DELETE)|--request[\s=]+['"]?(?:POST|PUT|PATCH|DELETE)|-d\b|-d['"@]|--data\S*|--json|-F\b|--form\S*|-T\b|--upload-file)`),
    has(String.raw`wget\b[^;&|\n]*\s--(?:post|body|method)\S*`), has(String.raw`(?:mail|mailx|mutt|sendmail|msmtp|swaks|scp|sftp|ftp|rsync|ssh|nc|ncat|telnet)(?=\s|$)`),
    has(String.raw`gh\s+(?:(?:pr|issue|gist|discussion)\s+(?:create|comment|review|edit|close|reopen|ready|lock)|api\b[^;&|\n]*\s(?:-X|--method|-f|-F|--field|--raw-field|--input))`),
    /notify_discord|discord(?:app)?\.com\/api\/webhooks|hooks\.slack\.com/i
  ]],
  ['purchase', [has(String.raw`stripe\s`), /\b(?:checkout|purchase|buy[-_ ]?now|place[-_ ]?order|domains?\s+(?:buy|register))\b/i]]
];
const GATE_LABEL = { deploy: '本番反映', delete: '削除', send: '外部送信', purchase: '購入' };
const SECRET_PATH = /(?:^|\/)(?:\.env[^/]*|\.ssh|\.aws|\.gnupg|\.netrc|\.npmrc|\.claude\/\.credentials[^/]*|[^/]*(?:secret|credential|token|password|\.local\.(?:json|txt))[^/]*|[^/]*(?:\.pem|\.key|id_rsa|id_ed25519)[^/]*)(?:\/|$)/i;

/** op: { kind: 'command'|'edit'|'delete'|'read'|'search'|'other', command?, path?, tool? } */
export function classify(op) {
  if (op.kind === 'delete') return { need: 'gate', gate: 'delete' };
  if (op.kind === 'command') {
    const c = String(op.command || '').replace(/\\\n/g, ' ');
    for (const [gate, res] of RULES) if (res.some((re) => re.test(c))) return { need: 'gate', gate };
    if (/^(?:pwd|ls|git status)(?: (?!\/)(?!\S*\.\.)[\w./-]+)*$/.test(c.trim()) && !c.split(' ').some((x) => SECRET_PATH.test(x))) return { need: 'none' }; // 作業フォルダ内の一覧だけ
    return { need: 'ask' };
  }
  if ((op.kind === 'read' || op.kind === 'search') && op.path !== undefined && !SECRET_PATH.test(op.path || '')) return { need: 'none' };
  return { need: 'ask' };
}
export const gateLabel = (k) => GATE_LABEL[k];

/** 「この会話では許可」の範囲。単純なコマンドは先頭2語まで、つなぎ・展開を含むコマンドや中身を実行する道具には広げない */
export function signature(op) {
  if (op.kind === 'edit') return op.outside || SECRET_PATH.test(op.path || '') ? '' : '編集';
  if (op.kind !== 'command') return '';
  const c = String(op.command || '').trim();
  if (!/^[\w@%+=:,./ -]+$/.test(c)) return '';
  const [a, b = ''] = c.split(/\s+/);
  if (/^(?:.*\/)?(?:bash|sh|zsh|fish|env|sudo|su|xargs|eval|exec|time|nohup|python\d?|node|deno|bun|perl|ruby|php|osascript|npx|uvx)$/.test(a)) return 'コマンド: ' + c;
  return 'コマンド: ' + [a, b].join(' ').trim();
}
