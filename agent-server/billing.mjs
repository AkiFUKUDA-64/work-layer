// 追加の費用が出る動かし方を止める。AIは、本人が契約しているプランの枠の中だけで動かす。
// APIキーやクラウド契約での呼び出しは使った分だけ請求されるため、設定に書かれていても起動しない。
const PAID = /API_?KEY|AUTH_?TOKEN|ACCESS_KEY|SECRET|CREDENTIALS|BASE_URL|ENDPOINT|BEDROCK|VERTEX|FOUNDRY|GENAI|^(?:AWS|AZURE|GOOGLE|GCLOUD|CLOUDSDK|OPENAI|XAI)_/i;
const PAID_ARG = /api-?key|auth-?token|bedrock|vertex/i;
const LOCAL = /^http:\/\/127\.0\.0\.1:\d+$/; // このPCの中だけの通信先（試験用の偽のAI）は請求先になりえない

/** 設定の問題点。無ければ '' */
export function paidRoute(c, env = process.env) {
  if (/_api$/.test(c.type || '')) return '使った分だけ請求されるため使えません';
  const names = [...(c.pass_env || []), ...Object.keys(c.env || {})];
  const bad = names.find((n) => PAID.test(n) && !LOCAL.test(String((c.env || {})[n] ?? env[n] ?? '')));
  if (bad) return `${bad} を渡す設定は、APIの料金がかかりうるため使えません`;
  const arg = (c.args || []).find((a) => PAID_ARG.test(a));
  return arg ? `引数 ${String(arg).split('=')[0].slice(0, 30)} は、APIの料金がかかりうるため使えません` : '';
}

/** Claude Codeのログインが、プランの枠を使うものか。違えば理由 */
export function paidAccount(a) {
  if (a.apiProvider && a.apiProvider !== 'firstParty') return 'クラウド契約（' + a.apiProvider + '）';
  if (a.apiKeySource && !['none', 'oauth'].includes(a.apiKeySource)) return 'APIキー（' + a.apiKeySource + '）';
  return '';
}
