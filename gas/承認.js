// 作業層API — 承認.js
// 役割: 承認ゲート（deploy/delete/send/purchase の4種のみ）、SHA-256改ざん検証、
//       台帳外本人承認証明（approved_by_owner）、本人判断（wk_decide）・実行済み（wk_done）・受領（wk_claim）。

function wkGateHash_(approvalId, reqId, kind, expiresAt, target, whatChanges, auditResult, rollback, contentHash) {
  var payload = JSON.stringify({
    approval_id: String(approvalId || ''),
    request_id: String(reqId || ''),
    kind: String(kind || ''),
    expires_at: String(expiresAt || ''),
    target: wkSanitizeCell_(target),
    what_changes: wkSanitizeCell_(whatChanges),
    audit_result: wkSanitizeCell_(auditResult),
    rollback: wkSanitizeCell_(rollback),
    content_hash: String(contentHash || '')
  });
  return wkSha256_(payload);
}

function wkGateMetaKey_(approvalId) {
  return WK_PROP_GATE_META_PREFIX + String(approvalId);
}

function wkCleanupGateMeta_(approvalId) {
  try { wkProps_().deleteProperty(wkGateMetaKey_(approvalId)); } catch (e) {}
}

/**
 * content / payload / content_hash を解決する。
 * ・文字列以外の型（オブジェクト等）は拒否（[object Object] すり抜け防止）。
 * ・両方指定された場合は必ず一致確認し、不一致なら CONTENT_HASH_MISMATCH を投げる。
 * ・requireNonEmpty が true（deploy / wk_claim）の場合、空文字列 "" や未指定を拒否する。
 */
function wkResolveContentHash_(params, requireNonEmpty) {
  params = params || {};
  var hasContentProp = Object.prototype.hasOwnProperty.call(params, 'content') && params.content !== undefined && params.content !== null;
  var hasPayloadProp = Object.prototype.hasOwnProperty.call(params, 'payload') && params.payload !== undefined && params.payload !== null;
  if (hasContentProp && typeof params.content !== 'string') {
    throw wkErr_('INVALID_CONTENT_TYPE', 'content は文字列で指定してください');
  }
  if (hasPayloadProp && typeof params.payload !== 'string') {
    throw wkErr_('INVALID_CONTENT_TYPE', 'payload は文字列で指定してください');
  }
  var hasRaw = hasContentProp || hasPayloadProp;
  var rawStr = hasContentProp ? params.content : (hasPayloadProp ? params.payload : '');
  var hasHash = Object.prototype.hasOwnProperty.call(params, 'content_hash') &&
    params.content_hash !== undefined && params.content_hash !== null && String(params.content_hash).trim() !== '';
  if (hasHash && typeof params.content_hash !== 'string') {
    throw wkErr_('INVALID_CONTENT_HASH', 'content_hash は文字列で指定してください');
  }
  var hashStr = hasHash ? params.content_hash.trim().toLowerCase() : '';

  if (hasHash && !/^[0-9a-f]{64}$/.test(hashStr)) {
    throw wkErr_('INVALID_CONTENT_HASH', 'content_hash は64文字のSHA-256 hex文字列で指定してください');
  }
  if (requireNonEmpty) {
    if (!hasRaw && !hasHash) {
      throw wkErr_('CONTENT_REQUIRED', 'content（空不可）または content_hash（SHA-256）の指定が必須です');
    }
    if (hasRaw && rawStr === '') {
      throw wkErr_('CONTENT_REQUIRED', 'content は空文字にできません');
    }
  }
  if (hasRaw && hasHash) {
    var computed = wkSha256_(rawStr);
    if (!wkConstEq_(computed, hashStr)) {
      throw wkErr_('CONTENT_HASH_MISMATCH', 'content と content_hash が一致しません');
    }
    return { hash: computed, hasContent: rawStr !== '' };
  }
  if (hasHash) return { hash: hashStr, hasContent: true };
  if (hasRaw) return { hash: wkSha256_(rawStr), hasContent: rawStr !== '' };
  return { hash: wkSha256_(''), hasContent: false };
}

function wkVerifyGateIntegrity_(ss, gateRow, claimParams, requireOwnerProof) {
  var meta = wkReadJsonProp_(wkGateMetaKey_(gateRow.id), null);
  var storedContentHash = meta ? String(meta.content_hash || '') : '';
  if (!storedContentHash) {
    return { ok: false, code: 'HASH_MISMATCH', error: '承認メタ情報が欠損しているため無効です' };
  }
  var sheetHash = wkGateHash_(
    gateRow.id, gateRow['依頼id'], gateRow['種類'], gateRow['期限'],
    gateRow['対象'], gateRow['何が変わるか'], gateRow['監査結果'], gateRow['戻し方'],
    storedContentHash
  );
  if (!wkConstEq_(sheetHash, gateRow['hash'])) {
    return { ok: false, code: 'HASH_MISMATCH', error: '承認カードの項目（種類・期限・依頼id・対象・根拠等）が承認後に変更されたため無効です' };
  }
  if (requireOwnerProof) {
    if (!meta.approved_by_owner || !wkConstEq_(meta.approved_hash, gateRow['hash'])) {
      return { ok: false, code: 'UNVERIFIED_APPROVAL', error: '本人承認（wk_decide）のサーバー記録と一致しないため受領を拒否しました' };
    }
  }
  if (meta.req_body_hash && gateRow['依頼id']) {
    var reqF = wkFindById_(ss, '依頼', gateRow['依頼id']);
    if (!reqF || !wkConstEq_(wkSha256_(reqF.row['本文']), meta.req_body_hash)) {
      return { ok: false, code: 'CONTENT_CHANGED', error: '承認後に依頼本文が変更されたため無効です' };
    }
    if (meta.req_unit_id && String(reqF.row['単位id'] || '') !== String(meta.req_unit_id)) {
      return { ok: false, code: 'CONTENT_CHANGED', error: '承認後に依頼の所属単位が変更されたため無効です' };
    }
  }
  if (claimParams) {
    if (claimParams.hash && !wkConstEq_(claimParams.hash, gateRow['hash'])) {
      return { ok: false, code: 'HASH_MISMATCH', error: '指定されたhashが承認時と一致しません' };
    }
    var resolved;
    try {
      resolved = wkResolveContentHash_(claimParams, true);
    } catch (re) {
      return { ok: false, code: re.code || 'CONTENT_REQUIRED', error: re.message };
    }
    var claimHash = wkGateHash_(
      gateRow.id,
      ('request_id' in claimParams) ? claimParams.request_id : gateRow['依頼id'],
      ('kind' in claimParams) ? claimParams.kind : gateRow['種類'],
      ('expires_at' in claimParams) ? claimParams.expires_at : gateRow['期限'],
      ('target' in claimParams) ? claimParams.target : gateRow['対象'],
      ('what_changes' in claimParams) ? claimParams.what_changes : gateRow['何が変わるか'],
      ('audit_result' in claimParams) ? claimParams.audit_result : gateRow['監査結果'],
      ('rollback' in claimParams) ? claimParams.rollback : gateRow['戻し方'],
      resolved.hash
    );
    if (!wkConstEq_(claimHash, gateRow['hash'])) {
      return { ok: false, code: 'CONTENT_CHANGED', error: '承認後に中身が変更されたため無効です' };
    }
  }
  return { ok: true, meta: meta };
}

/** 依頼に有効な（未期限切れかつ改ざんされていない待ち／未使用の承認済み）承認カードが存在するか判定 */
function wkHasActiveGate_(ss, reqId) {
  var gates = wkReadRows_(ss, '承認').filter(function (g) { return g['依頼id'] === String(reqId); });
  var nowMs = wkNowMs_();
  for (var i = 0; i < gates.length; i++) {
    var g = gates[i];
    var expMs = wkParseMs_(g['期限']);
    var isExp = !isNaN(expMs) && nowMs > expMs;
    if (g['状態'] === '待ち' && !isExp) {
      if (wkVerifyGateIntegrity_(ss, g, null, false).ok) return true;
    }
    if (g['状態'] === '承認済み' && !g['使用時刻'] && !isExp) {
      if (wkVerifyGateIntegrity_(ss, g, null, true).ok) return true;
    }
  }
  return false;
}

/** あなた待ち依頼に紐づく承認カードがすべて期限切れまたは無効・改ざん検知（有効な待ち・承認済みが無い）か判定 */
function wkHasOnlyExpiredGate_(ss, reqId) {
  var gates = wkReadRows_(ss, '承認').filter(function (g) { return g['依頼id'] === String(reqId); });
  if (!gates.length) return false;
  var nowMs = wkNowMs_();
  var sawRecoverable = false;
  for (var i = 0; i < gates.length; i++) {
    var g = gates[i];
    var expMs = wkParseMs_(g['期限']);
    var isExp = !isNaN(expMs) && nowMs > expMs;
    if (g['状態'] === '待ち' && !isExp) {
      if (wkVerifyGateIntegrity_(ss, g, null, false).ok) return false;
      sawRecoverable = true;
      continue;
    }
    if (g['状態'] === '承認済み' && !g['使用時刻'] && !isExp) {
      if (wkVerifyGateIntegrity_(ss, g, null, true).ok) return false;
      sawRecoverable = true;
      continue;
    }
    if (g['状態'] === '期限切れ' || g['状態'] === '無効' || ((g['状態'] === '待ち' || (g['状態'] === '承認済み' && !g['使用時刻'])) && isExp)) {
      sawRecoverable = true;
    }
  }
  return sawRecoverable;
}

function wkMarkExpiredGatesForReq_(ss, reqId) {
  var gates = wkReadRows_(ss, '承認');
  var nowMs = wkNowMs_();
  for (var i = 0; i < gates.length; i++) {
    var g = gates[i];
    if (g['依頼id'] !== String(reqId)) continue;
    var expMs = wkParseMs_(g['期限']);
    if ((g['状態'] === '待ち' || (g['状態'] === '承認済み' && !g['使用時刻'])) && !isNaN(expMs) && nowMs > expMs) {
      g['状態'] = '期限切れ';
      wkUpdateRow_(ss, '承認', g._row, g);
      wkCleanupGateMeta_(g.id);
    }
  }
}

/**
 * 指定依頼に紐づく未処理（待ち／未使用の承認済み）承認カードをすべて「無効」化し、メタ情報を削除する。
 * 依頼の完了・停止・再振り分け・修正差戻し後に古い承認カードが有効のまま残るのを防ぐ。
 */
function wkInvalidateApprovals_(ss, reqId, reason, actor, keepApprovalId) {
  var rid = String(reqId || '').trim();
  if (!rid) return 0;
  var keep = String(keepApprovalId || '').trim();
  var gates = wkReadRows_(ss, '承認');
  var rf = wkFindById_(ss, '依頼', rid);
  var uid = rf ? rf.row['単位id'] : '';
  var count = 0;
  for (var i = 0; i < gates.length; i++) {
    var g = gates[i];
    if (g['依頼id'] !== rid) continue;
    if (keep && g.id === keep) continue;
    var isPending = g['状態'] === '待ち';
    var isUnusedApproved = g['状態'] === '承認済み' && !g['使用時刻'];
    if (!isPending && !isUnusedApproved) continue;
    g['状態'] = '無効';
    wkUpdateRow_(ss, '承認', g._row, g);
    wkCleanupGateMeta_(g.id);
    wkAppendEvent_(ss, uid, rid, actor || 'システム', '承認カード無効化（' + (reason || '状態遷移') + '）: ' + g.id);
    count++;
  }
  return count;
}

function wkFormatGate_(g, nowMs, ss) {
  nowMs = nowMs || wkNowMs_();
  var expMs = wkParseMs_(g['期限']);
  var isExpirable = g['状態'] === '待ち' || (g['状態'] === '承認済み' && !g['使用時刻']);
  var expired = g['状態'] === '期限切れ' || (isExpirable && !isNaN(expMs) && nowMs > expMs);
  var meta = wkReadJsonProp_(wkGateMetaKey_(g.id), null);
  var hasContent = meta ? (meta.has_content !== false) : true;

  var integrityOk = g['状態'] !== '無効';
  var tampered = false;
  var tamperCode = '';
  var tamperError = '';
  if (ss && isExpirable) {
    var integ = wkVerifyGateIntegrity_(ss, g, null, g['状態'] === '承認済み');
    if (!integ.ok) {
      integrityOk = false;
      tampered = true;
      tamperCode = integ.code || 'HASH_MISMATCH';
      tamperError = integ.error || '承認カードまたは依頼内容の改ざんを検知したため無効です';
    }
  }

  return {
    id: g.id,
    request_id: g['依頼id'],
    kind: g['種類'],
    kind_label: WK_GATE_KIND_LABEL[g['種類']] || g['種類'],
    target: g['対象'],
    what_changes: g['何が変わるか'],
    audit_result: g['監査結果'],
    rollback: g['戻し方'],
    hash: g['hash'],
    status: g['状態'],
    expires_at: g['期限'],
    expired: expired,
    integrity_ok: integrityOk,
    tampered: tampered,
    tamper_code: tamperCode,
    tamper_error: tamperError,
    has_content: hasContent,
    used_at: g['使用時刻'] || ''
  };
}

function wkDecide(params) {
  return wkWithLock_(function () {
    params = params || {};
    var st = wkStorage_();
    wkAssertNoPiiForOwner_([params.approval_id, params.comment]);
    var approvalId = String(params.approval_id || '').trim();
    var decision = String(params.decision || '').trim();
    var hash = String(params.hash || '').trim();
    var comment = String(params.comment || '').trim();
    if (!approvalId) throw wkErr_('APPROVAL_REQUIRED', 'approval_id が必要です');
    if (['approve', 'revise', 'reject'].indexOf(decision) < 0) {
      throw wkErr_('INVALID_DECISION', 'decision は approve / revise / reject のいずれかです');
    }
    var gf = wkFindById_(st.ss, '承認', approvalId);
    if (!gf) throw wkErr_('APPROVAL_NOT_FOUND', '承認カードが見つかりません');
    var g = gf.row;
    if (g['状態'] !== '待ち') {
      throw wkErr_('ALREADY_DECIDED', 'この承認カードは既に処理済みです（状態: ' + g['状態'] + '）');
    }
    var rfPre = g['依頼id'] ? wkFindById_(st.ss, '依頼', g['依頼id']) : null;
    var unitIdPre = rfPre ? rfPre.row['単位id'] : '';
    var expMs = wkParseMs_(g['期限']);
    if (!isNaN(expMs) && wkNowMs_() > expMs) {
      g['状態'] = '期限切れ';
      wkUpdateRow_(st.ss, '承認', gf.rowIndex, g);
      wkCleanupGateMeta_(approvalId);
      wkAppendEvent_(st.ss, unitIdPre, g['依頼id'], '本人', '承認カード期限切れ: ' + approvalId);
      if (unitIdPre) wkWriteProgressFile_(st, unitIdPre);
      throw wkErr_('EXPIRED', '承認カードの有効期限（24時間）が切れています');
    }
    if (!hash || !wkConstEq_(hash, g['hash'])) {
      throw wkErr_('HASH_MISMATCH', '画面表示時のhashと一致しないため拒否しました（内容が変更された可能性があります）');
    }
    var integ = wkVerifyGateIntegrity_(st.ss, g, null, false);
    if (!integ.ok) {
      g['状態'] = '無効';
      wkUpdateRow_(st.ss, '承認', gf.rowIndex, g);
      wkCleanupGateMeta_(approvalId);
      wkAppendEvent_(st.ss, unitIdPre, g['依頼id'], '本人', '承認カード無効化（' + integ.code + '）: ' + approvalId);
      if (unitIdPre) wkWriteProgressFile_(st, unitIdPre);
      throw wkErr_(integ.code, integ.error);
    }

    var rf = rfPre || wkFindById_(st.ss, '依頼', g['依頼id']);
    var nowIso = wkNowIso_();
    var unitId = rf ? rf.row['単位id'] : '';

    if (decision === 'approve') {
      g['状態'] = '承認済み';
      wkUpdateRow_(st.ss, '承認', gf.rowIndex, g);
      // 台帳外（スクリプトプロパティ）に本人承認証明を保存（シート直接改ざんによるバイパスを遮断）
      var meta = integ.meta || wkReadJsonProp_(wkGateMetaKey_(approvalId), {});
      meta.approved_by_owner = true;
      meta.approved_at = nowIso;
      meta.approved_hash = g['hash'];
      wkWriteJsonProp_(wkGateMetaKey_(approvalId), meta);

      if (rf) {
        wkInvalidateApprovals_(st.ss, g['依頼id'], '新承認確定', '本人', approvalId);
        if (g['種類'] === 'deploy') {
          rf.row['状態'] = '作業中';
          rf.row['担当'] = 'フギン';
          rf.row['開始回数'] = '0';
          rf.row['次の一手'] = 'フギンが承認済みdeployを受領・反映';
        } else {
          rf.row['状態'] = 'あなた待ち';
          rf.row['担当'] = '本人';
          rf.row['次の一手'] = '承認済み（' + (WK_GATE_KIND_LABEL[g['種類']] || g['種類']) + '）を本人が実行して「済み」を押す';
        }
        rf.row['更新'] = nowIso;
        wkUpdateRow_(st.ss, '依頼', rf.rowIndex, rf.row);
      }
      wkAppendEvent_(st.ss, unitId, g['依頼id'], '本人', '承認: ' + approvalId + ' (' + g['種類'] + ')');
    } else if (decision === 'revise') {
      g['状態'] = '修正依頼';
      wkUpdateRow_(st.ss, '承認', gf.rowIndex, g);
      wkCleanupGateMeta_(approvalId);
      if (rf) {
        wkInvalidateApprovals_(st.ss, g['依頼id'], '修正依頼', '本人', approvalId);
        var uf = wkFindById_(st.ss, '単位', unitId);
        var assignees = uf ? wkParseAssignees_(uf.row['担当']) : [];
        rf.row['状態'] = assignees.length > 1 ? '振り分け待ち' : '作業中';
        rf.row['担当'] = assignees.length > 1 ? 'ムニン' : (assignees[0] || rf.row['担当']);
        rf.row['開始回数'] = '0';
        rf.row['次の一手'] = '修正依頼: ' + (comment || '内容を見直し');
        rf.row['更新'] = nowIso;
        wkUpdateRow_(st.ss, '依頼', rf.rowIndex, rf.row);
      }
      wkAppendEvent_(st.ss, unitId, g['依頼id'], '本人', '修正依頼: ' + approvalId + (comment ? ' / ' + comment : ''));
    } else {
      g['状態'] = '却下';
      wkUpdateRow_(st.ss, '承認', gf.rowIndex, g);
      wkCleanupGateMeta_(approvalId);
      if (rf) {
        wkInvalidateApprovals_(st.ss, g['依頼id'], '依頼却下', '本人', approvalId);
        rf.row['状態'] = '完了';
        rf.row['担当'] = '';
        rf.row['次の一手'] = '却下済み' + (comment ? '（' + comment + '）' : '');
        rf.row['更新'] = nowIso;
        wkUpdateRow_(st.ss, '依頼', rf.rowIndex, rf.row);
      }
      wkAppendEvent_(st.ss, unitId, g['依頼id'], '本人', '却下: ' + approvalId + (comment ? ' / ' + comment : ''));
    }

    var prog = unitId ? wkWriteProgressFile_(st, unitId) : null;
    return {
      ok: true,
      approval_id: approvalId,
      decision: decision,
      status: g['状態'],
      progress_url: prog ? prog.url : ''
    };
  });
}

function wkDone(params) {
  return wkWithLock_(function () {
    params = params || {};
    var st = wkStorage_();
    wkAssertNoPiiForOwner_([params.approval_id, params.request_id, params.content, params.payload]);
    var approvalId = String(params.approval_id || '').trim();
    var reqId = String(params.request_id || '').trim();
    var hashParam = String(params.hash || '').trim();
    var nowIso = wkNowIso_();
    var nowMs = wkNowMs_();

    var gf = null;
    if (approvalId) {
      gf = wkFindById_(st.ss, '承認', approvalId);
      if (!gf) throw wkErr_('APPROVAL_NOT_FOUND', '承認カードが見つかりません');
      if (gf.row['状態'] !== '承認済み' || gf.row['使用時刻']) {
        throw wkErr_('INVALID_STATE', '承認済みかつ未使用のカードのみ完了にできます');
      }
      if (reqId && gf.row['依頼id'] && gf.row['依頼id'] !== reqId) {
        throw wkErr_('INVALID_PARAMS', 'approval_id と request_id が一致しません');
      }
      if (!reqId) reqId = gf.row['依頼id'];
    } else if (reqId) {
      // approval_id 省略で削除・送信・購入等の承認後改ざん検査をバイパスさせない
      var reqGates = wkReadRows_(st.ss, '承認').filter(function (g) {
        return g['依頼id'] === reqId && g['状態'] === '承認済み' && !g['使用時刻'];
      });
      if (reqGates.length) {
        var latestApproved = reqGates[reqGates.length - 1];
        gf = { row: latestApproved, rowIndex: latestApproved._row };
        approvalId = latestApproved.id;
      }
    }

    if (!reqId) throw wkErr_('REQUEST_REQUIRED', 'request_id または approval_id が必要です');
    var rf = wkFindById_(st.ss, '依頼', reqId);
    if (!rf) throw wkErr_('REQUEST_NOT_FOUND', '依頼が見つかりません');
    if (rf.row['状態'] === '完了') {
      throw wkErr_('INVALID_STATE', 'この依頼は既に完了しています');
    }

    // 承認済みカードがある場合（delete/send/purchase 含む）、完了時にも単位停止・期限・hash・改ざん・本人承認証明を必ず再照合
    if (gf) {
      var ufDone = wkFindById_(st.ss, '単位', rf.row['単位id']);
      if (ufDone && ufDone.row['状態'] === '停止') {
        throw wkErr_('UNIT_STOPPED', '単位停止中のため承認済みカードを完了にできません');
      }
      var g = gf.row;
      var expMs = wkParseMs_(g['期限']);
      if (!isNaN(expMs) && nowMs > expMs) {
        g['状態'] = '期限切れ';
        wkUpdateRow_(st.ss, '承認', gf.rowIndex, g);
        wkCleanupGateMeta_(g.id);
        wkAppendEvent_(st.ss, rf.row['単位id'], reqId, '本人', '承認カード期限切れ: ' + g.id);
        wkWriteProgressFile_(st, rf.row['単位id']);
        throw wkErr_('EXPIRED', '承認カードの有効期限（24時間）が切れています');
      }
      if (hashParam && !wkConstEq_(hashParam, g['hash'])) {
        throw wkErr_('HASH_MISMATCH', '画面表示時のhashと一致しないため完了できません（内容が変更された可能性があります）');
      }
      var hasContentCheck = (Object.prototype.hasOwnProperty.call(params, 'content') && params.content !== undefined && params.content !== null) ||
        (Object.prototype.hasOwnProperty.call(params, 'payload') && params.payload !== undefined && params.payload !== null) ||
        (Object.prototype.hasOwnProperty.call(params, 'content_hash') && params.content_hash !== undefined && params.content_hash !== null && String(params.content_hash).trim() !== '');
      var integ = wkVerifyGateIntegrity_(st.ss, g, hasContentCheck ? params : null, true);
      if (!integ.ok) {
        g['状態'] = '無効';
        wkUpdateRow_(st.ss, '承認', gf.rowIndex, g);
        wkCleanupGateMeta_(g.id);
        wkAppendEvent_(st.ss, rf.row['単位id'], reqId, '本人', '承認カード無効化（' + integ.code + '）: ' + g.id);
        wkWriteProgressFile_(st, rf.row['単位id']);
        throw wkErr_(integ.code, integ.error);
      }
      g['状態'] = '使用済み';
      g['使用時刻'] = nowIso;
      wkUpdateRow_(st.ss, '承認', gf.rowIndex, g);
      wkCleanupGateMeta_(g.id);
    }

    // 他の残存承認カード（待ち／未使用の承認済み）は完了時にすべて無効化
    wkInvalidateApprovals_(st.ss, reqId, '依頼完了', '本人', gf ? gf.row.id : '');

    rf.row['状態'] = '完了';
    rf.row['担当'] = '';
    rf.row['次の一手'] = '完了（本人実行済み）';
    rf.row['更新'] = nowIso;
    wkUpdateRow_(st.ss, '依頼', rf.rowIndex, rf.row);
    wkAppendEvent_(st.ss, rf.row['単位id'], reqId, '本人', '実行済みとして完了' + (approvalId ? ' (' + approvalId + ')' : ''));
    var prog = wkWriteProgressFile_(st, rf.row['単位id']);
    return { ok: true, request_id: reqId, approval_id: approvalId, status: '完了', progress_url: prog ? prog.url : '' };
  });
}

function wkGate(params, ai) {
  return wkWithLock_(function () {
    params = params || {};
    var st = wkStorage_();
    var reqId = String(params.request_id || '').trim();
    var kind = String(params.kind || '').trim();
    var target = String(params.target || '').trim();
    var whatChanges = String(params.what_changes || '').trim();
    var auditResult = String(params.audit_result || '').trim();
    var rollback = String(params.rollback || '').trim();

    var rfPre = reqId ? wkFindById_(st.ss, '依頼', reqId) : null;
    var uIdPre = rfPre ? rfPre.row['単位id'] : '';

    // 全欄 PII 検査（オブジェクトを含む全生入力をJSON展開して検査し、Discord送信前に必ず停止）
    var piiStop = wkGuardPiiOrStop_(
      st,
      [params.request_id, params.kind, params.target, params.what_changes, params.audit_result, params.rollback, params.content, params.payload],
      ai, uIdPre, reqId
    );
    if (piiStop) return piiStop;

    var gs = wkGetGlobalStop_();
    if (gs.active) throw wkErr_('GLOBAL_STOPPED', '全体停止中のため承認カードを発行できません');
    if (!reqId) throw wkErr_('REQUEST_REQUIRED', 'request_id が必要です');
    if (WK_GATE_KINDS.indexOf(kind) < 0) {
      throw wkErr_('INVALID_KIND', '承認対象は deploy / delete / send / purchase の4種類のみです');
    }
    if (!target || !whatChanges || !auditResult || !rollback) {
      throw wkErr_('INCOMPLETE_CARD', '対象・何が変わるか・監査結果・戻し方はすべて必須です');
    }

    // content/payload は文字列のみ許可。deploy は発行時に中身（空不可の content または content_hash）必須
    var resolved = wkResolveContentHash_(params, kind === 'deploy');

    var rf = rfPre || wkFindById_(st.ss, '依頼', reqId);
    if (!rf) throw wkErr_('REQUEST_NOT_FOUND', '依頼が見つかりません');
    var r = rf.row;
    var uf = wkFindById_(st.ss, '単位', r['単位id']);
    if (uf && uf.row['状態'] === '停止') throw wkErr_('UNIT_STOPPED', '単位が停止中です');

    // 作業中/確認中、または期限切れ・無効カードのみ残るあなた待ちからの再発行を許可
    var reissued = false;
    if (r['状態'] === '作業中' || r['状態'] === '確認中') {
      if (r['担当'] !== ai && ai !== 'フギン') {
        throw wkErr_('FORBIDDEN_ASSIGNEE', 'この依頼の担当AIまたはフギンのみ承認カードを発行できます');
      }
    } else if (r['状態'] === 'あなた待ち' && wkHasOnlyExpiredGate_(st.ss, reqId)) {
      var unitMembers = uf ? wkParseAssignees_(uf.row['担当']) : [];
      if (unitMembers.indexOf(ai) < 0 && ai !== 'フギン') {
        throw wkErr_('FORBIDDEN_ASSIGNEE', 'この単位の所属AIまたはフギンのみ期限切れ・無効カードを再発行できます');
      }
      wkMarkExpiredGatesForReq_(st.ss, reqId);
      reissued = true;
    } else {
      throw wkErr_('INVALID_STATE', '作業中または確認中の依頼のみ承認カードを発行できます（現在の状態: ' + r['状態'] + '）');
    }

    wkInvalidateApprovals_(st.ss, reqId, reissued ? '承認カード再発行' : '承認カード発行', ai, '');

    var nowMs = wkNowMs_();
    var expIso = Utilities.formatDate(new Date(nowMs + WK_APPROVAL_TTL_MS), 'Asia/Tokyo', "yyyy-MM-dd'T'HH:mm:ssXXX");
    var approvalId = wkShortId_('APR');
    var hash = wkGateHash_(approvalId, reqId, kind, expIso, target, whatChanges, auditResult, rollback, resolved.hash);

    wkAppendRow_(st.ss.getSheetByName('承認'), [
      approvalId, reqId, kind, target, whatChanges, auditResult, rollback, hash, '待ち', expIso, ''
    ]);
    wkWriteJsonProp_(wkGateMetaKey_(approvalId), {
      content_hash: resolved.hash,
      has_content: resolved.hasContent,
      req_body_hash: wkSha256_(r['本文']),
      req_unit_id: r['単位id'],
      approved_by_owner: false
    });

    r['状態'] = 'あなた待ち';
    r['担当'] = '本人';
    r['次の一手'] = '承認待ち（' + WK_GATE_KIND_LABEL[kind] + '）: ' + target;
    r['更新'] = wkNowIso_();
    wkUpdateRow_(st.ss, '依頼', rf.rowIndex, r);

    wkAppendEvent_(st.ss, r['単位id'], reqId, ai, (reissued ? '承認カード再発行: ' : '承認カード発行: ') + approvalId + ' (' + kind + ' / ' + target + ')');
    wkNotifyDiscord_('【作業層・承認待ち】' + WK_GATE_KIND_LABEL[kind] + '：' + target + '（' + approvalId + '）', 'approval');
    var prog = wkWriteProgressFile_(st, r['単位id']);

    return {
      ok: true,
      approval_id: approvalId,
      request_id: reqId,
      kind: kind,
      target: wkSanitizeCell_(target),
      hash: hash,
      content_hash: resolved.hash,
      has_content: resolved.hasContent,
      reissued: reissued,
      expires_at: expIso,
      progress_url: prog ? prog.url : ''
    };
  });
}

function wkClaim(params, ai) {
  if (ai !== 'フギン') throw wkErr_('FORBIDDEN_ROLE', 'wk_claim はフギンのみ実行できます');
  return wkWithLock_(function () {
    params = params || {};
    var st = wkStorage_();
    var piiStop = wkGuardPiiOrStop_(
      st,
      [params.approval_id, params.request_id, params.kind, params.target, params.what_changes, params.audit_result, params.rollback, params.content, params.payload],
      ai, '', params.request_id || params.approval_id
    );
    if (piiStop) return piiStop;

    var gs = wkGetGlobalStop_();
    if (gs.active) {
      return { ok: false, stopped: true, scope: 'global', code: 'GLOBAL_STOPPED', error: '全体停止中のため受領できません' };
    }
    var approvalId = String(params.approval_id || '').trim();
    if (!approvalId) throw wkErr_('APPROVAL_REQUIRED', 'approval_id が必要です');

    // 文字列型チェック・空文字拒否＋content/content_hash 両方指定時の一致検証
    wkResolveContentHash_(params, true);

    var gf = wkFindById_(st.ss, '承認', approvalId);
    if (!gf) throw wkErr_('APPROVAL_NOT_FOUND', '承認カードが見つかりません');
    var g = gf.row;

    if (g['種類'] !== 'deploy') {
      throw wkErr_('FORBIDDEN_KIND', 'wk_claim で受領できるのは deploy のみです');
    }
    if (g['使用時刻'] || g['状態'] === '使用済み') {
      throw wkErr_('ALREADY_USED', 'この承認カードは既に使用済みです（1回限り）');
    }
    if (g['状態'] !== '承認済み') {
      throw wkErr_('NOT_APPROVED', '承認済みではないため受領できません（状態: ' + g['状態'] + '）');
    }
    var expMs = wkParseMs_(g['期限']);
    if (!isNaN(expMs) && wkNowMs_() > expMs) {
      g['状態'] = '期限切れ';
      wkUpdateRow_(st.ss, '承認', gf.rowIndex, g);
      wkCleanupGateMeta_(approvalId);
      throw wkErr_('EXPIRED', '承認カードの有効期限が切れています');
    }
    var rf = wkFindById_(st.ss, '依頼', g['依頼id']);
    if (rf) {
      var uf = wkFindById_(st.ss, '単位', rf.row['単位id']);
      if (uf && uf.row['状態'] === '停止') {
        return { ok: false, stopped: true, scope: 'unit', code: 'UNIT_STOPPED', error: '単位停止中のため受領できません' };
      }
    }

    // 改ざん検査＋台帳外の本人承認証明（approved_by_owner）照合
    var integ = wkVerifyGateIntegrity_(st.ss, g, params, true);
    if (!integ.ok) {
      g['状態'] = '無効';
      wkUpdateRow_(st.ss, '承認', gf.rowIndex, g);
      wkCleanupGateMeta_(approvalId);
      wkAppendEvent_(st.ss, rf ? rf.row['単位id'] : '', g['依頼id'], ai, '承認カード無効化（' + integ.code + '）: ' + approvalId);
      if (rf) wkWriteProgressFile_(st, rf.row['単位id']);
      throw wkErr_(integ.code, integ.error);
    }

    // 出来事シートの行数上限も事前に確保してから状態確定（途中失敗による不整合を防止）
    var evSh = st.ss.getSheetByName('出来事');
    wkEnsureRowCapacity_(evSh, evSh.getLastRow() + 1);

    var nowIso = wkNowIso_();
    g['状態'] = '使用済み';
    g['使用時刻'] = nowIso;
    wkUpdateRow_(st.ss, '承認', gf.rowIndex, g);
    wkCleanupGateMeta_(approvalId);
    if (rf) {
      rf.row['次の一手'] = 'フギンが承認済みdeployを実行中';
      rf.row['更新'] = nowIso;
      wkUpdateRow_(st.ss, '依頼', rf.rowIndex, rf.row);
      wkAppendEvent_(st.ss, rf.row['単位id'], g['依頼id'], ai, '承認済みdeployを受領: ' + approvalId);
      wkWriteProgressFile_(st, rf.row['単位id']);
    }

    return {
      ok: true,
      claimed: true,
      approval_id: approvalId,
      request_id: g['依頼id'],
      kind: g['種類'],
      target: g['対象'],
      hash: g['hash'],
      used_at: nowIso
    };
  });
}
