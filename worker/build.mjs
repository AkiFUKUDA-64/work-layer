// gas/ の業務ルール（承認ゲート・個人情報検知・停止基準ほか）を、そのまま Worker 用モジュールへ束ねる。
// ・ルールの正本は gas/ の1か所だけ。ここでは保存・通信に関わる関数の差し替えだけを行う。
// ・差し替え対象は元の関数名を gas_<名前> に改名して残し、rules/差し替え.js の同名関数が使われる。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const FILES = ['定義.js', '認証.js', '台帳.js', '通知.js', '記憶.js', '事実.js', '承認.js', '依頼.js', '連携.js', '移行.js', 'API.js'];

const parts = FILES.map((f) => `// ===== gas/${f} =====\n` + readFileSync(join(here, '..', 'gas', f), 'utf8'));
let src = parts.join('\n');
const override = readFileSync(join(here, 'rules', '差し替え.js'), 'utf8');

const nameRe = /^function\s+([A-Za-z_]\w*)\s*\(/gm;
const defined = new Set([...src.matchAll(nameRe)].map((m) => m[1]));
const replaced = [...override.matchAll(nameRe)].map((m) => m[1]).filter((n) => defined.has(n));
for (const n of replaced) {
  src = src.replace(new RegExp(`^function\\s+${n}\\s*\\(`, 'm'), `function gas_${n}(`);
}

const all = [...src.matchAll(nameRe), ...override.matchAll(nameRe)].map((m) => m[1]);
const dup = all.filter((n, i) => all.indexOf(n) !== i);
if (dup.length) throw new Error('関数名が重複しています: ' + dup.join(', '));

const out = `// 自動生成（worker/build.mjs）。編集しない。正本は gas/ と worker/rules/。
export const REPLACED = ${JSON.stringify(replaced)};
export function createRules(P) {
  const { PropertiesService, Utilities, UrlFetchApp, Date, console } = P;
${src}
// ===== worker/rules/差し替え.js =====
${override}
  return { ${all.join(', ')}, WK_SHEET_SCHEMAS, WK_AI_ACTIONS, WK_OWNER_ACTIONS, WK_AI_SEATS, WK_SINGLE_UNITS };
}
`;
mkdirSync(join(here, 'src', 'generated'), { recursive: true });
writeFileSync(join(here, 'src', 'generated', 'rules.js'), out);
console.log(`rules.js を生成（gas ${FILES.length}ファイル・関数 ${all.length}・差し替え ${replaced.length}: ${replaced.join(', ')}）`);
