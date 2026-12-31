// プランの枠の残りを、画面に出す短い文にする。分かる項目だけを書く。
const NAME = { five_hour: '5時間枠', seven_day: '週の枠', seven_day_opus: '週の枠（Opus）', seven_day_sonnet: '週の枠（Sonnet）' };
const pad = (n) => String(n).padStart(2, '0');

/** @param list [{ name, used: 使った割合（0〜100）, reset: 戻る時刻（ms） }] */
export function limitText(list) {
  return list.map(({ name, used, reset }) => {
    const parts = [];
    if (typeof used === 'number' && used >= 0) parts.push('残り' + Math.max(0, Math.round(100 - used)) + '%');
    if (reset > Date.now()) { const d = new Date(reset); parts.push((reset - Date.now() > 20 * 3600000 ? `${d.getMonth() + 1}/${d.getDate()} ` : '') + `${pad(d.getHours())}:${pad(d.getMinutes())}に戻る`); }
    return parts.length ? `${NAME[name] || name || '枠'} ${parts.join('・')}` : '';
  }).filter(Boolean).join(' ／ ').slice(0, 80);
}

/** `agy usage --json` から、残りがいちばん少ない枠を選ぶ。項目名が変わって読めなければ '' */
export function agyLimit(json) {
  const found = [];
  const walk = (v, name) => {
    if (!v || typeof v !== 'object') return;
    const own = [v.display_name, v.name, v.label, v.model].find((x) => typeof x === 'string') || name;
    if (typeof v.remaining_fraction === 'number') found.push({ name: own, used: 100 - v.remaining_fraction * 100, reset: Date.parse(v.reset_time || v.resets_at || v.reset_at || '') });
    for (const x of Object.values(v)) walk(x, own);
  };
  walk(json, '');
  return limitText(found.sort((a, b) => b.used - a.used).slice(0, 1));
}
