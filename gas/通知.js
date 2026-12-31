// 作業層API — 通知.js
// 役割: Discord 1行通知（通知前PII遮断・テスト接頭辞対応）、全入口PII検知、全体停止トリガー、
//       30分超の振り分け待ち監視と通知済みプロパティの上限掃除。

function wkGetGlobalStop_() {
  var s = wkReadJsonProp_(WK_PROP_GLOBAL_STOP, null);
  if (!s || !s.active) return { active: false, reason: '', at: '', by: '' };
  return { active: true, reason: String(s.reason || ''), at: String(s.at || ''), by: String(s.by || '') };
}

function wkSetGlobalStop_(active, reason, by) {
  if (!active) {
    wkProps_().deleteProperty(WK_PROP_GLOBAL_STOP);
    return { active: false, reason: '', at: '', by: '' };
  }
  var obj = { active: true, reason: String(reason || '手動停止'), at: wkNowIso_(), by: String(by || '本人') };
  wkWriteJsonProp_(WK_PROP_GLOBAL_STOP, obj);
  return obj;
}

function wkResolveDiscordWebhook_(channel) {
  var props = wkProps_();
  var approvalUrl = String(props.getProperty(WK_PROP_DISCORD_WEBHOOK_APPROVAL) || '').trim();
  var generalUrl = String(props.getProperty(WK_PROP_DISCORD_WEBHOOK_GENERAL) || '').trim();
  var fallbackUrl = String(props.getProperty(WK_PROP_DISCORD_WEBHOOK) || '').trim();
  if (channel === 'approval') {
    return approvalUrl || generalUrl || fallbackUrl;
  }
  return generalUrl || fallbackUrl;
}

function wkNotifyDiscord_(line, channel) {
  try {
    var ch = channel === 'approval' ? 'approval' : 'general';
    var props = wkProps_();
    var url = wkResolveDiscordWebhook_(ch);
    if (!url || !/^https:\/\//.test(url)) return false;
    var prefix = String(props.getProperty(WK_PROP_DISCORD_PREFIX) || '').trim();
    var raw = (prefix ? (prefix + ' ') : '') + String(line || '');
    var fullClean = raw.replace(/[\r\n]+/g, ' ');
    var redacted = (prefix ? (prefix + ' ') : '') + '【作業層・通知遮断】個人情報検知のため通知本文を伏せました（画面で確認してください）';
    // 境界またぎ漏えい防止のため、180文字切り詰め前に全文を PII 検査する
    var clean;
    if (wkDetectPii_(fullClean)) {
      clean = redacted;
    } else {
      clean = fullClean.slice(0, 180);
      if (wkDetectPii_(clean)) {
        clean = redacted;
      }
    }
    UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify({ content: clean }),
      muteHttpExceptions: true
    });
    return true;
  } catch (e) {
    return false;
  }
}

function wkNormalizeForPii_(text) {
  var s = String(text || '');
  s = s.replace(/[\uFF01-\uFF5E]/g, function (ch) {
    return String.fromCharCode(ch.charCodeAt(0) - 0xFEE0);
  });
  s = s.replace(/\u3000/g, ' ');
  s = s.replace(/[‐‑‒–—―ー−]/g, '-');
  return s;
}

/**
 * 個人情報検知（見逃し防止・誤検知防止の両立）:
 * ・Co-Authored-By 除外は noreply@ を含むメール行のみ
 * ・電話番号はJP実桁数（10〜11桁）検証＋不一致時1文字戻し探索により、
 *   「2026-01-05 120件」「log-2026-01-02-1030.txt」を誤検知せず、
 *   「2026-01-05 090-1234-5678」「090-2012-1201」「080-2005-0101」「０９０－１２３４－５６７８」「+81-...」を確実検知
 * ・住所はひらがな市名・政令指定都市の市区連続（「横浜市中区」「さいたま市浦和区」「つくば市」）も検知しつつ、
 *   「株式市場は10-20%下落」「処理の区切りを2-3回」「テストの市販薬は1-2種」「学習区分ごとに1-3件」等を誤検知しない
 */
function wkDetectPii_(text) {
  var s = wkNormalizeForPii_(text);
  if (!s) return '';

  // 1. Co-Authored-By の noreply メール行のみ除外
  s = s.replace(/^\s*Co-Authored-By\s*:[^\r\n<]*<[^>\s]*noreply[^>\s]*@[^>\s]+>\s*$/gim, ' ');
  // 「連絡先: なし」「氏名: 未設定」等の明示なし表記を除外
  s = s.replace(/(?:氏名|本名|フルネーム|住所|電話番号|電話|連絡先|メールアドレス|メール|学籍番号)\s*:?\s*(?:なし|無し|未設定|不要|不明|該当なし|N\/A|none|-|—)(?=$|[\s、。,\n\/）\)])/gi, ' ');
  // REQ-/APR- 形式の作業層IDのみ除外
  s = s.replace(/\b(?:REQ|APR)-\d{14}-[A-Za-z0-9]+\b/g, ' ');

  // 2. メールアドレス（taro20010405@example.com 等を確実検知）
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(s)) return 'メールアドレス';

  // 3. 電話番号（+81 / ハイフン・空白区切り10〜11桁 / 連続10〜11桁）
  // 桁数不一致時は一致位置の1文字後ろから再探索し、「2026-01-05 090-1234-5678」等の日付直後の番号見逃しを防ぐ
  if (/\+81[\s-]?(?:\(0\))?[\s-]?\d{1,4}[\s-]?\d{1,4}[\s-]?\d{3,4}/.test(s)) return '電話番号(+81)';
  var sepPhoneRe = /(?:^|[^\d])(0\d{1,4}[\s-]\d{1,4}[\s-]\d{3,4})(?=$|[^\d])/g;
  var pm;
  while ((pm = sepPhoneRe.exec(s)) !== null) {
    var digits = pm[1].replace(/\D/g, '');
    if (digits.length === 10 || digits.length === 11) return '電話番号';
    sepPhoneRe.lastIndex = pm.index + 1;
  }
  if (/(?:^|[^\d])0(?:[789]0\d{8}|[1-9]\d{8,9})(?:$|[^\d])/.test(s)) return '電話番号';

  // 4. 郵便番号・住所
  if (/〒\s*\d{3}-?\d{4}/.test(s)) return '郵便番号・住所';
  // 都道府県あり住所（「東京都渋谷区の天気」は除外し町名＋番地/丁目まで含む具体住所を検知）
  if (/(?:東京都|北海道|(?:京都|大阪)府|[\u4e00-\u9fff]{2,3}県)[\u4e00-\u9fff\u3040-\u30ff]{1,10}(?:市(?:[\u4e00-\u9fff\u3040-\u30ff]{1,6}区)?|区|町|村)(?![のをはがにでと])[\u4e00-\u9fff\u3040-\u30ff]{0,11}(?![をはがにでと])[\u4e00-\u9fff\u3040-\u30ff](?:\d+丁目|\d+-\d+(?:-\d+)?(?![%％回種件個枚本人分秒日週月年名社台点円万億倍割])|\d+番地?)/.test(s)) {
    return '住所';
  }
  // 都道府県なし住所（ひらがな市名・政令指定都市の市区連続も検知。複合語・助数詞等は除外）
  if (/(?:^|[\s、。,:：（(「『はがにへのを])[\u4e00-\u9fff\u3040-\u30ff]{1,6}(?![のをはがにでと])[\u4e00-\u9fff\u3040-\u30ff](?:市(?:[\u4e00-\u9fff\u3040-\u30ff]{1,6}区)?|区|郡)(?![場民価値況内外立営長議役政販切分画間域別のをはがにでと])[\u4e00-\u9fff\u3040-\u30ff]{0,11}(?![をはがにでと])[\u4e00-\u9fff\u3040-\u30ff](?:\d+丁目|\d+-\d+(?:-\d+)?(?![%％回種件個枚本人分秒日週月年名社台点円万億倍割])|\d+番地?)/.test(s)) {
    return '住所';
  }
  if (/(?:^|[\s、。,:：（(「『はがにへのを])[\u4e00-\u9fff\u3040-\u30ff]{1,6}(?![のをはがにでと])[\u4e00-\u9fff\u3040-\u30ff](?:町|村)(?![民長役場議会のをはがにでと])[\u4e00-\u9fff\u3040-\u30ff0-9-]{0,10}(?![をはがにでと])[\u4e00-\u9fff\u3040-\u30ff0-9-]?(?:\d+丁目|\d+-\d+(?:-\d+)?(?![%％回種件個枚本人分秒日週月年名社台点円万億倍割])|\d+番地?)/.test(s)) {
    return '住所';
  }

  // 5. 学籍番号
  if (/学籍番号\s*:?\s*[A-Za-z0-9-]{4,}/.test(s)) return '学籍番号';

  // 6. 氏名・連絡先（コロンあり／コロンなし。「住所 の検査を追加」等の助詞・メタ語は誤検知除外）
  if (/(?:氏名|本名|フルネーム|住所|電話番号|連絡先|メールアドレス)\s*:\s*[^\s、。,\/）\)]+/.test(s)) return '氏名・連絡先';
  if (/(?:氏名|本名|フルネーム)\s+(?!(?:の|を|は|が|に|で|と|へ|から|まで|検査|確認|追加|削除|変更|更新|欄|項目))[\u4e00-\u9fff\u3040-\u30ffA-Za-z]{2,}/.test(s)) {
    return '氏名';
  }
  if (/(?:住所)\s+(?:〒|東京都|北海道|(?:京都|大阪)府|[\u4e00-\u9fff]{2,3}県|[\u4e00-\u9fff\u3040-\u30ff]{2,7}(?:市|区|郡|町|村)[^\s]*\d)/.test(s)) {
    return '住所';
  }
  if (/(?:電話番号|連絡先|メールアドレス)\s+(?!(?:の|を|は|が|に|で|と|へ|から|まで|検査|確認|追加|削除|変更|更新|欄|項目))[^\s、。,\/）\)]{3,}/.test(s)) {
    return '連絡先';
  }

  return '';
}

function wkSafeEventId_(val, fallback) {
  var s = String(val || '').trim();
  if (!s) return fallback || '';
  if (wkDetectPii_(s) || !/^[A-Za-z0-9_-]{1,48}$/.test(s)) return '[REDACTED]';
  return s;
}

/**
 * 本人入力の保存前PII検査。
 * 依頼本文・次の一手・コメント・停止理由・単位名などに個人情報が含まれる場合は、
 * 台帳・Drive進捗ファイル・AI受け箱（wk_next）・Discordへ渡る前に拒否する。
 */
function wkAssertNoPiiForOwner_(texts) {
  var joined = (texts || []).map(function (x) {
    return typeof x === 'string' ? x : JSON.stringify(x == null ? '' : x);
  }).join('\n');
  var hit = wkDetectPii_(joined);
  if (hit) {
    throw wkErr_(
      'PII_DETECTED',
      '個人情報（' + hit + '）が含まれているため保存できません。Drive・AI・通知へ渡る欄には個人情報を入力しないでください'
    );
  }
}

/**
 * Drive 書き込み前の最終防衛線: 万一シート直接編集等でPIIが混入していても、
 * 行単位で検知して進捗Markdownへ生値を書き出さない。
 */
function wkRedactPiiLines_(lines) {
  return (lines || []).map(function (line) {
    var s = String(line == null ? '' : line);
    var hit = wkDetectPii_(s);
    if (!hit) return s;
    var prefixMatch = s.match(/^((?:-\s*[^:：]+[:：]\s*|\d+\.\s*\[[^\]]+\]\s*[^:：]+[:：]\s*))/);
    return (prefixMatch ? prefixMatch[1] : '') + '[個人情報検知のため伏せ字:' + hit + ']';
  });
}

/**
 * 全入口・全欄 PII 検査（AI経路では生個人情報を一切許可しない）。
 * 検知時は承認番号の有無にかかわらず即時全体停止を発動し、生文字列は一切保存・通知しない。
 */
function wkGuardPiiOrStop_(st, texts, ai, unitId, reqId) {
  var joined = (texts || []).map(function (x) {
    return typeof x === 'string' ? x : JSON.stringify(x == null ? '' : x);
  }).join('\n');
  var hit = wkDetectPii_(joined);
  if (!hit) return null;
  var safeUnit = wkSafeEventId_(unitId, 'ALL');
  if (safeUnit === '[REDACTED]') safeUnit = 'ALL';
  var safeReq = wkSafeEventId_(reqId, '');
  var gs = wkTriggerGlobalStop_(st, 'AI経路で個人情報（' + hit + '）を検知', ai, safeUnit, safeReq);
  return {
    ok: false,
    stopped: true,
    scope: 'global',
    code: 'PII_DETECTED',
    pii_type: hit,
    global_stop: gs,
    error: 'AI経路で個人情報（' + hit + '）を検知したため全体停止しました（個人情報を含む実送信は本人が直接実行し wk_done で完了してください）'
  };
}

function wkTriggerGlobalStop_(st, reason, by, unitId, reqId) {
  var safeUnit = wkSafeEventId_(unitId, 'ALL');
  if (safeUnit === '[REDACTED]') safeUnit = 'ALL';
  var safeReq = wkSafeEventId_(reqId, '');
  var gs = wkSetGlobalStop_(true, reason, by);
  wkAppendEvent_(st.ss, safeUnit, safeReq, by || 'システム', '全体停止: ' + reason);
  wkNotifyDiscord_('【作業層・全体停止】' + reason + '（再開は本人のみ）');
  wkRefreshProgressForGlobalChange_(st, safeUnit === 'ALL' ? '' : safeUnit);
  return gs;
}

function wkRefreshProgressForGlobalChange_(st, focusUnitId) {
  var touched = {};
  if (focusUnitId) touched[focusUnitId] = true;
  var reqs = wkReadRows_(st.ss, '依頼');
  for (var i = 0; i < reqs.length; i++) {
    if (reqs[i]['状態'] !== '完了' && reqs[i]['単位id']) touched[reqs[i]['単位id']] = true;
  }
  var ids = Object.keys(touched);
  if (!ids.length) ids = ['u_work_layer'];
  for (var j = 0; j < ids.length; j++) {
    try { wkWriteProgressFile_(st, ids[j]); } catch (e) {}
  }
}

// ---------- 30分超の振り分け待ちチェック ----------

function wkCheckOverdueRouting_(ss) {
  var reqs = wkReadRows_(ss, '依頼');
  var notified = wkReadJsonProp_(WK_PROP_OVERDUE_NOTIFIED, {});
  var nowMs = wkNowMs_();
  var activeWaiting = {};
  var sent = [];
  for (var i = 0; i < reqs.length; i++) {
    var r = reqs[i];
    if (r['状態'] !== '振り分け待ち') continue;
    activeWaiting[r.id] = true;
    var refMs = wkParseMs_(r['更新'] || r['作成']);
    if (isNaN(refMs)) continue;
    if (nowMs - refMs > WK_OVERDUE_ROUTE_MS && !notified[r.id]) {
      wkNotifyDiscord_('【作業層・振り分け待ち30分超】' + r.id + '（単位: ' + r['単位id'] + '）の振り分けが30分以上止まっています');
      notified[r.id] = wkNowIso_();
      sent.push(r.id);
    }
  }
  var pruned = {};
  var keys = Object.keys(notified).filter(function (k) { return !!activeWaiting[k]; });
  if (keys.length > WK_OVERDUE_MAX_ENTRIES) keys = keys.slice(-WK_OVERDUE_MAX_ENTRIES);
  for (var j = 0; j < keys.length; j++) pruned[keys[j]] = notified[keys[j]];
  if (sent.length || keys.length !== Object.keys(notified).length) {
    wkWriteJsonProp_(WK_PROP_OVERDUE_NOTIFIED, pruned);
  }
  return sent;
}
