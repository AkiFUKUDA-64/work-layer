// 作業層API — 依頼.js
// 役割: 本人向け一覧・詳細・記録取得（wk_home/wk_unit/wk_records）、指示入口（wk_submit）、
//       代わり振り分け（wk_assign）、停止・再開（wk_stop/wk_resume）、
//       AI向け受け箱（wk_next）・報告（wk_report）・検証（wk_verify）・振り分け（wk_route）・会議欠損停止（wk_missing）。

function wkHome(params) {
  var st = wkStorage_();
  wkCheckOverdueRouting_(st.ss);
  var units = wkReadRows_(st.ss, '単位');
  var reqs = wkReadRows_(st.ss, '依頼');
  var gates = wkReadRows_(st.ss, '承認');
  var events = wkReadRows_(st.ss, '出来事');
  var gs = wkGetGlobalStop_();
  var nowMs = wkNowMs_();

  var unitMap = {};
  for (var i = 0; i < units.length; i++) unitMap[units[i].id] = units[i];

  var formattedGates = gates.map(function (gt) { return wkFormatGate_(gt, nowMs, st.ss); });
  var pendingGateByReq = {};
  var approvedGateByReq = {};
  var activePendingCount = 0;
  var pendingGatesOut = [];
  var approvedWaitDoneOut = [];
  for (var g = 0; g < formattedGates.length; g++) {
    var fg = formattedGates[g];
    if (fg.status === '待ち') {
      pendingGatesOut.push(fg);
      if (!pendingGateByReq[fg.request_id] || (!fg.expired && !fg.tampered)) {
        pendingGateByReq[fg.request_id] = fg;
      }
      if (!fg.expired && !fg.tampered) activePendingCount++;
    } else if (fg.status === '承認済み' && !fg.used_at) {
      if (!fg.expired) {
        approvedGateByReq[fg.request_id] = fg;
      }
      if (fg.kind !== 'deploy') {
        approvedWaitDoneOut.push(fg);
      }
    }
  }

  var lastEventByUnit = {};
  for (var e = 0; e < events.length; e++) {
    var ev = events[e];
    if (ev['単位id'] && ev['単位id'] !== 'ALL') lastEventByUnit[ev['単位id']] = ev;
  }

  var enrichedReqs = reqs.map(function (r) {
    var u = unitMap[r['単位id']] || {};
    var updMs = wkParseMs_(r['更新'] || r['作成']);
    var stalled = r['状態'] !== '完了' && !isNaN(updMs) && (nowMs - updMs >= WK_STALLED_MS);
    return {
      id: r.id,
      unit_id: r['単位id'],
      unit_name: u['名前'] || r['単位id'],
      field: u['分野'] || '',
      body: r['本文'],
      status: r['状態'],
      assignee: r['担当'],
      next_step: r['次の一手'],
      start_count: Number(r['開始回数']) || 0,
      fail_streak: Number(r['不合格連続数']) || 0,
      created_at: r['作成'],
      updated_at: r['更新'],
      stalled: stalled,
      waiting_for: wkWaitingPartner_(r, u, gs),
      pending_gate: pendingGateByReq[r.id] || null,
      approved_gate: approvedGateByReq[r.id] || null
    };
  });

  enrichedReqs.sort(function (a, b) {
    var oa = WK_STATUS_ORDER[a.status] != null ? WK_STATUS_ORDER[a.status] : 9;
    var ob = WK_STATUS_ORDER[b.status] != null ? WK_STATUS_ORDER[b.status] : 9;
    if (oa !== ob) return oa - ob;
    return (wkParseMs_(b.updated_at) || 0) - (wkParseMs_(a.updated_at) || 0);
  });

  var enrichedUnits = units.map(function (u) {
    var uReqs = enrichedReqs.filter(function (r) { return r.unit_id === u.id; });
    var activeReq = uReqs[0] || null;
    var lastEv = lastEventByUnit[u.id] || null;
    var latestLine = activeReq ? (activeReq.next_step || activeReq.body)
      : (lastEv ? (lastEv['誰が'] + ': ' + lastEv['何を']) : '待機中');
    var displayStatus = u['状態'] === '停止' ? '停止' : (activeReq ? activeReq.status : '稼働');
    return {
      id: u.id,
      field: u['分野'],
      name: u['名前'],
      assignees: wkParseAssignees_(u['担当']),
      status: u['状態'],
      display_status: displayStatus,
      stop_reason: u['停止理由'] || '',
      latest_line: latestLine,
      active_request_count: uReqs.filter(function (r) { return r.status !== '完了'; }).length
    };
  });

  return {
    checked_at: wkNowIso_(),
    global_stop: gs,
    pending_approvals_count: activePendingCount,
    pending_gates: pendingGatesOut,
    approved_waiting_done: approvedWaitDoneOut,
    requests: enrichedReqs,
    units: enrichedUnits,
    fields: WK_FIELDS,
    ai_seats: WK_AI_SEATS
  };
}

function wkUnit(params) {
  params = params || {};
  var st = wkStorage_();
  var unitId = String(params.unit_id || '').trim();
  var reqId = String(params.request_id || '').trim();
  if (!unitId && reqId) {
    var rf = wkFindById_(st.ss, '依頼', reqId);
    if (rf) unitId = rf.row['単位id'];
  }
  if (!unitId) throw wkErr_('UNIT_REQUIRED', 'unit_id を指定してください');
  var uf = wkFindById_(st.ss, '単位', unitId);
  if (!uf) throw wkErr_('UNIT_NOT_FOUND', '単位が見つかりません: ' + unitId);
  var u = uf.row;
  var gs = wkGetGlobalStop_();
  var nowMs = wkNowMs_();

  var reqs = wkReadRows_(st.ss, '依頼').filter(function (r) { return r['単位id'] === unitId; });
  var gates = wkReadRows_(st.ss, '承認');
  var gateMap = {};
  gates.forEach(function (g) {
    if (!gateMap[g['依頼id']]) gateMap[g['依頼id']] = [];
    gateMap[g['依頼id']].push(wkFormatGate_(g, nowMs, st.ss));
  });

  reqs.sort(function (a, b) {
    var oa = WK_STATUS_ORDER[a['状態']] != null ? WK_STATUS_ORDER[a['状態']] : 9;
    var ob = WK_STATUS_ORDER[b['状態']] != null ? WK_STATUS_ORDER[b['状態']] : 9;
    if (oa !== ob) return oa - ob;
    return (wkParseMs_(b['更新']) || 0) - (wkParseMs_(a['更新']) || 0);
  });

  var allEvents = wkReadRows_(st.ss, '出来事');
  var ownerConfirmByReq = {};
  for (var ei = 0; ei < allEvents.length; ei++) {
    var ev = allEvents[ei];
    var erid = ev['依頼id'];
    if (!erid) continue;
    var what = String(ev['何を'] || '');
    if (what.indexOf('検証合格') === 0) {
      ownerConfirmByReq[erid] = true;
    } else if (
      what.indexOf('承認カード発行') === 0 ||
      what.indexOf('承認カード再発行') === 0 ||
      what.indexOf('承認カード無効化') === 0 ||
      what.indexOf('承認カード期限切れ') === 0
    ) {
      ownerConfirmByReq[erid] = false;
    }
  }

  var events = allEvents.filter(function (e) {
    if (reqId) return e['依頼id'] === reqId || (e['単位id'] === unitId && !e['依頼id']) || e['単位id'] === 'ALL';
    return e['単位id'] === unitId || e['単位id'] === 'ALL';
  }).slice(-40);

  var memories = wkRelatedMemories_(st, unitId, u['分野'], WK_MEMORY_ATTACH_MAX);
  var prog = wkReadProgressFile_(st, unitId);

  return {
    global_stop: gs,
    unit: {
      id: u.id,
      field: u['分野'],
      name: u['名前'],
      assignees: wkParseAssignees_(u['担当']),
      status: u['状態'],
      stop_reason: u['停止理由'] || ''
    },
    requests: reqs.map(function (r) {
      var updMs = wkParseMs_(r['更新'] || r['作成']);
      return {
        id: r.id,
        unit_id: r['単位id'],
        body: r['本文'],
        status: r['状態'],
        assignee: r['担当'],
        next_step: r['次の一手'],
        start_count: Number(r['開始回数']) || 0,
        fail_streak: Number(r['不合格連続数']) || 0,
        created_at: r['作成'],
        updated_at: r['更新'],
        stalled: r['状態'] !== '完了' && !isNaN(updMs) && (nowMs - updMs >= WK_STALLED_MS),
        waiting_for: wkWaitingPartner_(r, u, gs),
        owner_confirm_waiting: r['状態'] === 'あなた待ち' && ownerConfirmByReq[r.id] === true,
        gates: gateMap[r.id] || []
      };
    }),
    events: events.map(function (e) {
      return { at: e['時刻'], unit_id: e['単位id'], request_id: e['依頼id'], actor: e['誰が'], what: e['何を'] };
    }),
    memories: memories,
    progress_url: prog.url,
    progress_md: prog.content
  };
}

function wkRecords(params) {
  var st = wkStorage_();
  var reqs = wkReadRows_(st.ss, '依頼');
  var gates = wkReadRows_(st.ss, '承認');
  var events = wkReadRows_(st.ss, '出来事');
  var units = wkReadRows_(st.ss, '単位');
  var nowMs = wkNowMs_();
  var unitMap = {};
  units.forEach(function (u) { unitMap[u.id] = u; });

  var history = reqs.filter(function (r) {
    return r['状態'] === '完了' || r['状態'] === '停止';
  }).map(function (r) {
    var u = unitMap[r['単位id']] || {};
    return {
      id: r.id, unit_id: r['単位id'], unit_name: u['名前'] || r['単位id'], field: u['分野'] || '',
      body: r['本文'], status: r['状態'], next_step: r['次の一手'],
      created_at: r['作成'], updated_at: r['更新']
    };
  }).sort(function (a, b) {
    return (wkParseMs_(b.updated_at) || 0) - (wkParseMs_(a.updated_at) || 0);
  });

  var gateHistory = gates.filter(function (g) {
    return g['状態'] !== '待ち';
  }).map(function (g) { return wkFormatGate_(g, nowMs, st.ss); }).reverse();

  return {
    requests: history,
    approvals: gateHistory,
    events: events.slice(-60).reverse().map(function (e) {
      return { at: e['時刻'], unit_id: e['単位id'], request_id: e['依頼id'], actor: e['誰が'], what: e['何を'] };
    })
  };
}

function wkSubmit(params) {
  return wkWithLock_(function () {
    params = params || {};
    var st = wkStorage_();
    wkAssertNoPiiForOwner_([params.unit_id, params.body, params.next_step]);
    var unitId = String(params.unit_id || '').trim();
    var body = String(params.body || '').trim();
    var nextStepInput = String(params.next_step || '').trim();
    if (!unitId) throw wkErr_('UNIT_REQUIRED', '単位を選んでください');
    if (!body) throw wkErr_('BODY_REQUIRED', '依頼内容を入力してください');
    var uf = wkFindById_(st.ss, '単位', unitId);
    if (!uf) throw wkErr_('UNIT_NOT_FOUND', '単位が見つかりません: ' + unitId);
    var u = uf.row;
    var assignees = wkParseAssignees_(u['担当']);
    if (!assignees.length) throw wkErr_('INVALID_ASSIGNEES', '単位の担当AIが未設定です');
    if (assignees.length >= 2 && assignees.indexOf('ムニン') < 0) {
      throw wkErr_('MUNIN_REQUIRED', 'ムニン不在の複数所属単位には登録できません');
    }

    var isSolo = assignees.length === 1;
    var status = isSolo ? '作業中' : '振り分け待ち';
    var assignee = isSolo ? assignees[0] : 'ムニン';
    var nextStep = nextStepInput ||
      (isSolo ? (assignee + 'が作業を開始') : 'ムニンが担当AIを振り分け');
    var nowIso = wkNowIso_();
    var reqId = wkShortId_('REQ');

    wkAppendRow_(st.ss.getSheetByName('依頼'), [
      reqId, unitId, body, status, assignee, nextStep, 0, 0, nowIso, nowIso
    ]);
    wkAppendEvent_(st.ss, unitId, reqId, '本人',
      '依頼登録（' + (isSolo ? 'ソロ→' + assignee : '複数→ムニン振り分け待ち') + '）: ' + body.slice(0, 80));
    var prog = wkWriteProgressFile_(st, unitId);

    return {
      ok: true,
      request: {
        id: reqId,
        unit_id: unitId,
        body: wkSanitizeCell_(body),
        status: status,
        assignee: assignee,
        next_step: wkSanitizeCell_(nextStep),
        start_count: 0,
        fail_streak: 0,
        created_at: nowIso,
        updated_at: nowIso
      },
      progress_url: prog ? prog.url : ''
    };
  });
}

function wkAssign(params) {
  return wkWithLock_(function () {
    params = params || {};
    var st = wkStorage_();
    wkAssertNoPiiForOwner_([params.request_id, params.assignee, params.next_step]);
    var reqId = String(params.request_id || '').trim();
    var assignee = String(params.assignee || '').trim();
    var nextStepInput = String(params.next_step || '').trim();
    var reopenFlag = params.reopen_expired === true || params.reopen === true;
    if (!reqId) throw wkErr_('INVALID_PARAMS', 'request_id が必要です');
    var rf = wkFindById_(st.ss, '依頼', reqId);
    if (!rf) throw wkErr_('REQUEST_NOT_FOUND', '依頼が見つかりません');
    var r = rf.row;

    var uf = wkFindById_(st.ss, '単位', r['単位id']);
    var allowed = uf ? wkParseAssignees_(uf.row['担当']) : [];
    var isSolo = allowed.length === 1;

    var ownerWaitReopen = false;
    var hadRecoverableGate = false;
    if (r['状態'] === 'あなた待ち') {
      if (wkHasActiveGate_(st.ss, reqId)) {
        throw wkErr_('INVALID_STATE', '有効な承認待ち／未実行カードがあるため振り分けできません');
      }
      hadRecoverableGate = wkHasOnlyExpiredGate_(st.ss, reqId);
      wkMarkExpiredGatesForReq_(st.ss, reqId);
      ownerWaitReopen = true;
    } else if (r['状態'] === '完了') {
      throw wkErr_('INVALID_STATE', '完了済みの依頼は振り分けできません');
    }

    if (reopenFlag && !assignee) {
      wkInvalidateApprovals_(st.ss, reqId, '再振り分け', '本人', '');
      r['状態'] = isSolo ? '作業中' : '振り分け待ち';
      r['担当'] = isSolo ? allowed[0] : 'ムニン';
      r['開始回数'] = '0';
      var reasonLabel = hadRecoverableGate ? '期限切れ・無効カード' : '本人確認待ち';
      r['次の一手'] = nextStepInput ||
        (isSolo ? (allowed[0] + 'が' + reasonLabel + 'から再作業・再発行') : ('ムニンが' + reasonLabel + 'の依頼を再振り分け'));
      r['更新'] = wkNowIso_();
      wkUpdateRow_(st.ss, '依頼', rf.rowIndex, r);
      wkAppendEvent_(st.ss, r['単位id'], reqId, '本人', reasonLabel + 'から復帰: ' + r['状態'] + '（' + r['担当'] + '）');
      var progRe = wkWriteProgressFile_(st, r['単位id']);
      return { ok: true, request_id: reqId, status: r['状態'], assignee: r['担当'], reopened: true, progress_url: progRe ? progRe.url : '' };
    }

    if (!assignee) throw wkErr_('INVALID_PARAMS', 'assignee が必要です');
    var allowedCheck = allowed.slice();
    if (r['単位id'] === 'u_stock' && allowedCheck.indexOf('Claude') < 0) allowedCheck.push('Claude');
    if (allowedCheck.length && allowedCheck.indexOf(assignee) < 0) {
      throw wkErr_('INVALID_ASSIGNEE', assignee + ' はこの単位の担当ではありません');
    }

    wkInvalidateApprovals_(st.ss, reqId, '再振り分け', '本人', '');
    r['状態'] = (ownerWaitReopen && !isSolo && assignee === 'ムニン') ? '振り分け待ち' : '作業中';
    r['担当'] = assignee;
    r['開始回数'] = '0';
    var reassignLabel = hadRecoverableGate ? '期限切れ・無効カード再振り分け' : (ownerWaitReopen ? '本人確認待ちから再振り分け' : '代わり振り分け');
    r['次の一手'] = nextStepInput ||
      (ownerWaitReopen ? (assignee + 'へ' + reassignLabel) : (assignee + 'が作業を開始（本人代わり振り分け）'));
    r['更新'] = wkNowIso_();
    wkUpdateRow_(st.ss, '依頼', rf.rowIndex, r);
    wkAppendEvent_(st.ss, r['単位id'], reqId, '本人', reassignLabel + ': ' + assignee);
    var prog = wkWriteProgressFile_(st, r['単位id']);
    return { ok: true, request_id: reqId, status: r['状態'], assignee: assignee, reopened: ownerWaitReopen, progress_url: prog ? prog.url : '' };
  });
}

function wkStop(params) {
  return wkWithLock_(function () {
    params = params || {};
    var st = wkStorage_();
    wkAssertNoPiiForOwner_([params.unit_id, params.reason]);
    var reason = String(params.reason || '本人による手動停止').trim();
    var isGlobal = params.all === true || params.scope === 'global' || !params.unit_id;
    if (isGlobal) {
      var gs = wkTriggerGlobalStop_(st, reason, '本人', '', '');
      return { ok: true, scope: 'global', global_stop: gs };
    }
    var unitId = String(params.unit_id).trim();
    var uf = wkFindById_(st.ss, '単位', unitId);
    if (!uf) throw wkErr_('UNIT_NOT_FOUND', '単位が見つかりません: ' + unitId);
    uf.row['状態'] = '停止';
    uf.row['停止理由'] = reason;
    wkUpdateRow_(st.ss, '単位', uf.rowIndex, uf.row);
    var nowIso = wkNowIso_();
    var reqs = wkReadRows_(st.ss, '依頼');
    for (var i = 0; i < reqs.length; i++) {
      if (reqs[i]['単位id'] === unitId && reqs[i]['状態'] !== '完了') {
        wkInvalidateApprovals_(st.ss, reqs[i].id, '単位停止', '本人', '');
        if (reqs[i]['状態'] !== '停止') {
          reqs[i]['状態'] = '停止';
          reqs[i]['担当'] = '本人';
          reqs[i]['次の一手'] = '停止中（' + reason + '）・本人が再開';
          reqs[i]['更新'] = nowIso;
          wkUpdateRow_(st.ss, '依頼', reqs[i]._row, reqs[i]);
        }
      }
    }
    wkAppendEvent_(st.ss, unitId, '', '本人', '単位停止: ' + reason);
    wkNotifyDiscord_('【作業層・単位停止】' + uf.row['名前'] + '（理由: ' + reason + '）');
    var prog = wkWriteProgressFile_(st, unitId);
    return { ok: true, scope: 'unit', unit_id: unitId, status: '停止', reason: reason, progress_url: prog ? prog.url : '' };
  });
}

function wkResume(params) {
  return wkWithLock_(function () {
    params = params || {};
    var st = wkStorage_();
    wkAssertNoPiiForOwner_([params.unit_id]);
    var isGlobal = params.all === true || params.scope === 'global' || !params.unit_id;
    var nowIso = wkNowIso_();
    if (isGlobal) {
      var gs = wkSetGlobalStop_(false, '', '本人');
      var allReqs = wkReadRows_(st.ss, '依頼');
      for (var k = 0; k < allReqs.length; k++) {
        if (allReqs[k]['状態'] === '作業中' && Number(allReqs[k]['開始回数']) > 0) {
          allReqs[k]['開始回数'] = '0';
          allReqs[k]['更新'] = nowIso;
          wkUpdateRow_(st.ss, '依頼', allReqs[k]._row, allReqs[k]);
        }
      }
      wkAppendEvent_(st.ss, 'ALL', '', '本人', '全体停止を再開');
      wkRefreshProgressForGlobalChange_(st, '');
      return { ok: true, scope: 'global', global_stop: gs };
    }
    var unitId = String(params.unit_id).trim();
    var uf = wkFindById_(st.ss, '単位', unitId);
    if (!uf) throw wkErr_('UNIT_NOT_FOUND', '単位が見つかりません: ' + unitId);
    uf.row['状態'] = '稼働';
    uf.row['停止理由'] = '';
    wkUpdateRow_(st.ss, '単位', uf.rowIndex, uf.row);

    var fails = wkReadJsonProp_(WK_PROP_UNIT_FAILS, {});
    delete fails[unitId];
    wkWriteJsonProp_(WK_PROP_UNIT_FAILS, fails);

    var assignees = wkParseAssignees_(uf.row['担当']);
    var isSolo = assignees.length === 1;
    var reqs = wkReadRows_(st.ss, '依頼');
    for (var i = 0; i < reqs.length; i++) {
      if (reqs[i]['単位id'] !== unitId) continue;
      if (reqs[i]['状態'] === '停止') {
        reqs[i]['状態'] = isSolo ? '作業中' : '振り分け待ち';
        reqs[i]['担当'] = isSolo ? assignees[0] : 'ムニン';
        reqs[i]['開始回数'] = '0';
        reqs[i]['不合格連続数'] = '0';
        reqs[i]['次の一手'] = '再開済み（' + reqs[i]['担当'] + 'へ受け渡し）';
        reqs[i]['更新'] = nowIso;
        wkUpdateRow_(st.ss, '依頼', reqs[i]._row, reqs[i]);
      } else if (reqs[i]['状態'] === '作業中') {
        reqs[i]['開始回数'] = '0';
        reqs[i]['不合格連続数'] = '0';
        reqs[i]['更新'] = nowIso;
        wkUpdateRow_(st.ss, '依頼', reqs[i]._row, reqs[i]);
      }
    }
    wkAppendEvent_(st.ss, unitId, '', '本人', '単位を再開');
    var prog = wkWriteProgressFile_(st, unitId);
    return { ok: true, scope: 'unit', unit_id: unitId, status: '稼働', progress_url: prog ? prog.url : '' };
  });
}

// ---------- AI向け依頼処理 ----------

function wkNext(params, ai) {
  return wkWithLock_(function () {
    params = params || {};
    var st = wkStorage_();
    var gs = wkGetGlobalStop_();
    if (gs.active) {
      return { ok: true, stopped: true, scope: 'global', reason: gs.reason, items: [] };
    }
    var units = wkReadRows_(st.ss, '単位');
    var unitMap = {};
    units.forEach(function (u) { unitMap[u.id] = u; });
    var reqs = wkReadRows_(st.ss, '依頼');

    var isStart = params.start === true || params.mode === 'start';
    var targetReqId = String(params.request_id || '').trim();
    if (isStart && !targetReqId) {
      throw wkErr_('REQUEST_REQUIRED', '作業を開始するとき（start: true）は request_id の指定が必要です');
    }

    var items = [];
    var stoppedUnits = [];
    var nowIso = wkNowIso_();

    for (var i = 0; i < reqs.length; i++) {
      var r = reqs[i];
      if (targetReqId && r.id !== targetReqId) continue;
      if (r['担当'] !== ai) continue;
      var u = unitMap[r['単位id']];
      if (!u || u['状態'] === '停止') continue;

      var validState = false;
      if (r['状態'] === '作業中') validState = true;
      else if (r['状態'] === '振り分け待ち' && ai === 'ムニン') validState = true;
      else if (r['状態'] === '確認中' && ai === 'フギン') validState = true;
      if (!validState) continue;

      if (r['状態'] === '作業中' && isStart) {
        var cnt = (Number(r['開始回数']) || 0) + 1;
        if (cnt >= 2) {
          r['開始回数'] = String(cnt);
          r['状態'] = '停止';
          r['担当'] = '本人';
          r['次の一手'] = '同一依頼の2回開始を検知したため停止・本人が確認して再開';
          r['更新'] = nowIso;
          wkUpdateRow_(st.ss, '依頼', r._row, r);

          var stopReason = '同一依頼の2回開始検知 (' + r.id + ')';
          u['状態'] = '停止';
          u['停止理由'] = stopReason;
          wkUpdateRow_(st.ss, '単位', u._row, u);

          for (var si = 0; si < reqs.length; si++) {
            if (reqs[si]['単位id'] === u.id && reqs[si]['状態'] !== '完了') {
              wkInvalidateApprovals_(st.ss, reqs[si].id, '同一依頼2回開始停止', ai, '');
            }
          }

          wkAppendEvent_(st.ss, u.id, r.id, ai, '単位停止: ' + stopReason);
          wkNotifyDiscord_('【作業層・単位停止】' + u['名前'] + '：' + stopReason);
          wkWriteProgressFile_(st, u.id);
          stoppedUnits.push({ unit_id: u.id, request_id: r.id, reason: stopReason });
          continue;
        }
        r['開始回数'] = String(cnt);
        r['更新'] = nowIso;
        wkUpdateRow_(st.ss, '依頼', r._row, r);
        wkAppendEvent_(st.ss, u.id, r.id, ai, '作業開始（1回目）');
        wkWriteProgressFile_(st, u.id);
      }

      var mems = wkRelatedMemories_(st, u.id, u['分野'], WK_MEMORY_ATTACH_MAX);
      var prog = wkReadProgressFile_(st, u.id);
      items.push({
        id: r.id,
        unit_id: u.id,
        unit_name: u['名前'],
        field: u['分野'],
        body: r['本文'],
        status: r['状態'],
        assignee: r['担当'],
        next_step: r['次の一手'],
        routing_note: r['状態'] === '振り分け待ち' ? '担当候補: ' + wkParseAssignees_(u['担当']).map(function (a) { return a + '（' + wkSeat_(a).role + '）'; }).join('、') + '。コード制作専用の担当は、コードを作る・直す依頼にだけ code: true を付けて選ぶ' : '',
        start_count: Number(r['開始回数']) || 0,
        memories: mems.map(function (m) { return m.line; }),
        memory_ids: mems.map(function (m) { return m.id; }),
        progress_url: prog.url
      });
    }

    return {
      ok: true,
      ai: ai,
      mode: isStart ? 'start' : 'list',
      stopped: stoppedUnits.length > 0 && items.length === 0,
      stopped_units: stoppedUnits,
      items: items
    };
  });
}

function wkReport(params, ai) {
  return wkWithLock_(function () {
    params = params || {};
    var st = wkStorage_();
    var reqId = String(params.request_id || '').trim();
    var resultText = String(params.result || params.body || '').trim();
    var outboundText = String(params.outbound || params.send_body || '').trim();
    var nextStep = String(params.next_step || '').trim();
    var candidates = Array.isArray(params.memory_candidates) ? params.memory_candidates : [];
    var usedMems = Array.isArray(params.used_memory_ids) ? params.used_memory_ids : [];

    var rfPre = reqId ? wkFindById_(st.ss, '依頼', reqId) : null;
    var uIdPre = rfPre ? rfPre.row['単位id'] : '';

    var piiStop = wkGuardPiiOrStop_(
      st,
      [params.request_id, params.result, params.body, params.outbound, params.send_body, params.next_step, params.memory_candidates, params.used_memory_ids],
      ai, uIdPre, reqId
    );
    if (piiStop) return piiStop;

    var globalStop = wkGetGlobalStop_();
    if (globalStop.active) {
      throw wkErr_('GLOBAL_STOPPED', '全体停止中のため報告を受け付けられません');
    }
    if (!reqId) throw wkErr_('REQUEST_REQUIRED', 'request_id が必要です');
    var rf = rfPre || wkFindById_(st.ss, '依頼', reqId);
    if (!rf) throw wkErr_('REQUEST_NOT_FOUND', '依頼が見つかりません');
    var r = rf.row;

    if (r['状態'] !== '作業中') {
      throw wkErr_('INVALID_STATE', '作業中以外の依頼は報告できません（現在の状態: ' + r['状態'] + '）');
    }
    if (r['担当'] !== ai) {
      throw wkErr_('FORBIDDEN_ASSIGNEE', 'この依頼の担当AI（' + r['担当'] + '）のみ報告できます');
    }
    if ((Number(r['開始回数']) || 0) < 1) {
      throw wkErr_('NOT_STARTED', '先に wk_next(start: true) で作業を開始してから報告してください');
    }
    var uf = wkFindById_(st.ss, '単位', r['単位id']);
    if (uf && uf.row['状態'] === '停止') {
      throw wkErr_('UNIT_STOPPED', '単位が停止中のため報告を受け付けられません');
    }

    // 事前検証（途中書き込み防止）＋同一呼出・同日同一依頼の再報告による二重記録防止
    var validMems = [];
    var seenInCall = {};
    for (var i = 0; i < usedMems.length; i++) {
      var mid = String(usedMems[i] || '').trim();
      if (!mid) continue;
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(mid)) {
        throw wkErr_('INVALID_MEMORY_ID', '記憶idの形式が不正です: ' + mid.slice(0, 20));
      }
      if (seenInCall[mid]) continue;
      seenInCall[mid] = true;
      validMems.push(mid);
    }

    var today = wkTodayJst_();
    var usageSh = st.ss.getSheetByName('記憶使用');
    var existingUsage = wkReadRows_(st.ss, '記憶使用');
    var existingSet = {};
    for (var eu = 0; eu < existingUsage.length; eu++) {
      var er = existingUsage[eu];
      var ek = String(er['日付'] || '') + '\u0000' + String(er['AI'] || '') + '\u0000' +
        String(er['記憶id'] || '') + '\u0000' + String(er['依頼id'] || '');
      existingSet[ek] = true;
    }
    var toWriteMems = [];
    for (var vm = 0; vm < validMems.length; vm++) {
      var uk = today + '\u0000' + ai + '\u0000' + validMems[vm] + '\u0000' + reqId;
      if (!existingSet[uk]) {
        toWriteMems.push(validMems[vm]);
        existingSet[uk] = true;
      }
    }
    if (toWriteMems.length) {
      wkEnsureRowCapacity_(usageSh, usageSh.getLastRow() + toWriteMems.length);
      for (var wm = 0; wm < toWriteMems.length; wm++) {
        wkAppendRow_(usageSh, [today, ai, toWriteMems[wm], reqId]);
      }
    }

    // 未受領のまま報告へ進んだ場合は、残存する古い承認カードを無効化
    wkInvalidateApprovals_(st.ss, reqId, '報告提出', ai, '');

    r['状態'] = '確認中';
    r['担当'] = 'フギン';
    r['次の一手'] = nextStep || 'フギンが報告内容を検証';
    r['更新'] = wkNowIso_();
    wkUpdateRow_(st.ss, '依頼', rf.rowIndex, r);

    var summary = '結果報告: ' + resultText.slice(0, 120) +
      (validMems.length ? ' [使用記憶:' + validMems.join(',') + ']' : '') +
      (candidates.length ? ' [記憶候補:' + candidates.length + '件]' : '');
    wkAppendEvent_(st.ss, r['単位id'], reqId, ai, summary);
    var prog = wkWriteProgressFile_(st, r['単位id']);
    return {
      ok: true,
      request_id: reqId,
      status: r['状態'],
      used_memory_count: toWriteMems.length,
      memory_candidates_count: candidates.length,
      progress_url: prog ? prog.url : ''
    };
  });
}

function wkVerify(params, ai) {
  if (ai !== 'フギン') throw wkErr_('FORBIDDEN_ROLE', 'wk_verify はフギンのみ実行できます');
  return wkWithLock_(function () {
    params = params || {};
    var st = wkStorage_();
    var reqId = String(params.request_id || '').trim();
    var reason = String(params.reason || '').trim();
    var nextStep = String(params.next_step || '').trim();

    var rfPre = reqId ? wkFindById_(st.ss, '依頼', reqId) : null;
    var uIdPre = rfPre ? rfPre.row['単位id'] : '';

    var piiStop = wkGuardPiiOrStop_(st, [params.request_id, params.reason, params.next_step], ai, uIdPre, reqId);
    if (piiStop) return piiStop;

    var gs = wkGetGlobalStop_();
    if (gs.active) throw wkErr_('GLOBAL_STOPPED', '全体停止中です');
    if (!reqId) throw wkErr_('REQUEST_REQUIRED', 'request_id が必要です');
    var rf = rfPre || wkFindById_(st.ss, '依頼', reqId);
    if (!rf) throw wkErr_('REQUEST_NOT_FOUND', '依頼が見つかりません');
    var r = rf.row;

    if (r['状態'] !== '確認中' || r['担当'] !== 'フギン') {
      throw wkErr_('INVALID_STATE', '確認中の依頼のみ検証できます（現在の状態: ' + r['状態'] + '）');
    }
    var uf = wkFindById_(st.ss, '単位', r['単位id']);
    if (!uf) throw wkErr_('UNIT_NOT_FOUND', '単位が見つかりません');
    var u = uf.row;
    if (u['状態'] === '停止') throw wkErr_('UNIT_STOPPED', '単位が停止中です');

    var passed = params.pass === true;
    var nowIso = wkNowIso_();
    var failsMap = wkReadJsonProp_(WK_PROP_UNIT_FAILS, {});

    if (passed) {
      failsMap[u.id] = 0;
      wkWriteJsonProp_(WK_PROP_UNIT_FAILS, failsMap);
      r['不合格連続数'] = '0';
      if (params.needs_owner === true) {
        wkInvalidateApprovals_(st.ss, reqId, '検証合格（本人確認待ち）', ai, '');
        r['状態'] = 'あなた待ち';
        r['担当'] = '本人';
        r['次の一手'] = nextStep || '本人の確認待ち';
        wkNotifyDiscord_('【作業層・あなた待ち】' + u['名前'] + '（' + reqId + '）: ' + r['次の一手'], 'approval');
      } else {
        wkInvalidateApprovals_(st.ss, reqId, '検証合格完了', ai, '');
        r['状態'] = '完了';
        r['担当'] = '';
        r['次の一手'] = '完了（フギン検証合格）';
      }
      r['更新'] = nowIso;
      wkUpdateRow_(st.ss, '依頼', rf.rowIndex, r);
      wkAppendEvent_(st.ss, u.id, reqId, ai, '検証合格' + (reason ? ': ' + reason : ''));
      var progOk = wkWriteProgressFile_(st, u.id);
      return { ok: true, request_id: reqId, pass: true, status: r['状態'], progress_url: progOk ? progOk.url : '' };
    }

    var streak = (Number(failsMap[u.id]) || 0) + 1;
    failsMap[u.id] = streak;
    wkWriteJsonProp_(WK_PROP_UNIT_FAILS, failsMap);
    r['不合格連続数'] = String(streak);
    r['更新'] = nowIso;

    if (streak >= 3) {
      var stopReason = '検証不合格3回連続' + (reason ? '（' + reason + '）' : '');
      u['状態'] = '停止';
      u['停止理由'] = stopReason;
      wkUpdateRow_(st.ss, '単位', uf.rowIndex, u);
      r['状態'] = '停止';
      r['担当'] = '本人';
      r['次の一手'] = '検証不合格3回連続のため停止・本人が確認して再開';
      wkUpdateRow_(st.ss, '依頼', rf.rowIndex, r);
      var unitReqs = wkReadRows_(st.ss, '依頼');
      for (var ui = 0; ui < unitReqs.length; ui++) {
        if (unitReqs[ui]['単位id'] === u.id && unitReqs[ui]['状態'] !== '完了') {
          wkInvalidateApprovals_(st.ss, unitReqs[ui].id, '検証不合格3回停止', ai, '');
        }
      }
      wkAppendEvent_(st.ss, u.id, reqId, ai, '検証不合格（' + streak + '回連続）→単位停止');
      wkNotifyDiscord_('【作業層・単位停止】' + u['名前'] + '：' + stopReason);
      var progStop = wkWriteProgressFile_(st, u.id);
      return { ok: true, request_id: reqId, pass: false, fail_streak: streak, stopped: true, scope: 'unit', status: '停止', progress_url: progStop ? progStop.url : '' };
    }

    wkInvalidateApprovals_(st.ss, reqId, '検証不合格再作業', ai, '');
    var assignees = wkParseAssignees_(u['担当']);
    var isSolo = assignees.length === 1;
    r['状態'] = isSolo ? '作業中' : '振り分け待ち';
    r['担当'] = isSolo ? assignees[0] : 'ムニン';
    r['開始回数'] = '0';
    r['次の一手'] = '検証不合格（' + streak + '回目）再作業: ' + (reason || '指摘事項を修正');
    wkUpdateRow_(st.ss, '依頼', rf.rowIndex, r);
    wkAppendEvent_(st.ss, u.id, reqId, ai, '検証不合格（' + streak + '回目）' + (reason ? ': ' + reason : ''));
    var progNg = wkWriteProgressFile_(st, u.id);
    return { ok: true, request_id: reqId, pass: false, fail_streak: streak, stopped: false, status: r['状態'], progress_url: progNg ? progNg.url : '' };
  });
}

function wkRoute(params, ai) {
  if (ai !== 'ムニン') throw wkErr_('FORBIDDEN_ROLE', 'wk_route はムニンのみ実行できます');
  return wkWithLock_(function () {
    params = params || {};
    var st = wkStorage_();
    var reqId = String(params.request_id || '').trim();
    var assignee = String(params.assignee || '').trim();
    var nextStep = String(params.next_step || '').trim();

    var rfPre = reqId ? wkFindById_(st.ss, '依頼', reqId) : null;
    var uIdPre = rfPre ? rfPre.row['単位id'] : '';
    var piiStop = wkGuardPiiOrStop_(st, [params.request_id, params.assignee, params.next_step], ai, uIdPre, reqId);
    if (piiStop) return piiStop;

    var gs = wkGetGlobalStop_();
    if (gs.active) throw wkErr_('GLOBAL_STOPPED', '全体停止中です');
    if (!reqId || !assignee) throw wkErr_('INVALID_PARAMS', 'request_id と assignee が必要です');
    var rf = rfPre || wkFindById_(st.ss, '依頼', reqId);
    if (!rf) throw wkErr_('REQUEST_NOT_FOUND', '依頼が見つかりません');
    var r = rf.row;

    var reopenedExpired = false;
    if (r['状態'] === '振り分け待ち' && r['担当'] === 'ムニン') {
      // OK
    } else if (r['状態'] === 'あなた待ち' && wkHasOnlyExpiredGate_(st.ss, reqId)) {
      wkMarkExpiredGatesForReq_(st.ss, reqId);
      reopenedExpired = true;
    } else {
      throw wkErr_('INVALID_STATE', '振り分け待ちの依頼のみ振り分けできます（現在の状態: ' + r['状態'] + '）');
    }
    var uf = wkFindById_(st.ss, '単位', r['単位id']);
    if (!uf) throw wkErr_('UNIT_NOT_FOUND', '単位が見つかりません');
    if (uf.row['状態'] === '停止') throw wkErr_('UNIT_STOPPED', '単位が停止中です');

    var allowed = wkParseAssignees_(uf.row['担当']);
    if (r['単位id'] === 'u_stock' && allowed.indexOf('Claude') < 0) allowed.push('Claude');
    if (allowed.indexOf(assignee) < 0) {
      throw wkErr_('INVALID_ASSIGNEE', assignee + ' はこの単位の担当候補に含まれません');
    }
    if (wkSeat_(assignee).code_only && params.code !== true) {
      throw wkErr_('CODE_ONLY_AI', assignee + ' はコード制作専用です。コードを作る・直す依頼なら code: true を付け、調査・文案・相談の依頼は ' + wkSeat_(assignee).pair + ' などを選んでください');
    }

    wkInvalidateApprovals_(st.ss, reqId, '再振り分け', ai, '');
    r['状態'] = '作業中';
    r['担当'] = assignee;
    r['開始回数'] = '0';
    r['次の一手'] = nextStep || (reopenedExpired ? (assignee + 'へ期限切れ・無効カードから再振り分け') : (assignee + 'が作業を開始'));
    r['更新'] = wkNowIso_();
    wkUpdateRow_(st.ss, '依頼', rf.rowIndex, r);
    wkAppendEvent_(st.ss, r['単位id'], reqId, ai, (reopenedExpired ? '期限切れ・無効カード再振り分け: ' : '担当決定（承認不要）: ') + assignee);
    var prog = wkWriteProgressFile_(st, r['単位id']);
    return { ok: true, request_id: reqId, status: '作業中', assignee: assignee, reopened: reopenedExpired, progress_url: prog ? prog.url : '' };
  });
}

function wkMissing(params, ai) {
  if (ai !== 'フギン') throw wkErr_('FORBIDDEN_ROLE', 'wk_missing はフギンのみ実行できます');
  return wkWithLock_(function () {
    params = params || {};
    var st = wkStorage_();
    var unitId = String(params.unit_id || 'u_meeting').trim();
    var reason = String(params.reason || '会議の欠損を検知').trim();
    var meetingId = String(params.meeting_id || '').trim();

    var piiStop = wkGuardPiiOrStop_(st, [params.unit_id, params.reason, params.meeting_id], ai, unitId, meetingId);
    if (piiStop) return piiStop;

    var fullReason = '会議欠損' + (meetingId ? ' (' + meetingId + ')' : '') + ': ' + reason;
    var uf = wkFindById_(st.ss, '単位', unitId);
    if (!uf) throw wkErr_('UNIT_NOT_FOUND', '対象の会議単位が見つかりません: ' + unitId);
    uf.row['状態'] = '停止';
    uf.row['停止理由'] = fullReason;
    wkUpdateRow_(st.ss, '単位', uf.rowIndex, uf.row);

    var nowIso = wkNowIso_();
    var reqs = wkReadRows_(st.ss, '依頼');
    for (var i = 0; i < reqs.length; i++) {
      if (reqs[i]['単位id'] === unitId && reqs[i]['状態'] !== '完了') {
        wkInvalidateApprovals_(st.ss, reqs[i].id, '会議欠損停止', ai, '');
        reqs[i]['状態'] = '停止';
        reqs[i]['担当'] = '本人';
        reqs[i]['次の一手'] = fullReason + '・本人が確認して再開';
        reqs[i]['更新'] = nowIso;
        wkUpdateRow_(st.ss, '依頼', reqs[i]._row, reqs[i]);
      }
    }

    wkAppendEvent_(st.ss, unitId, wkSafeEventId_(meetingId, ''), ai, fullReason);
    wkNotifyDiscord_('【作業層・会議停止】' + uf.row['名前'] + '：' + fullReason);
    var prog = wkWriteProgressFile_(st, unitId);
    return { ok: true, stopped: true, scope: 'unit', unit_id: unitId, reason: fullReason, progress_url: prog ? prog.url : '' };
  });
}
