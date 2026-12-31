// 独立「作業層API」（gas/ 10ファイル分割）合格条件 1〜8＋全防御＋認証・管理API連携検証の自動試験（すべて架空データ）
// 実行: node tests/work_layer_test.js
'use strict';
var fs = require('fs');
var vm = require('vm');
var path = require('path');
var assert = require('assert');
var makeGas = require('./fake_gas').makeGas;

var ROOT = path.join(__dirname, '..');
var GAS_DIR = path.join(ROOT, 'gas');
var GAS_FILES = ['定義.js', '認証.js', '台帳.js', '通知.js', '記憶.js', '事実.js', '承認.js', '依頼.js', '連携.js', '移行.js', 'API.js'];

function makeWorkHarness(initialNowIso, opts) {
  opts = opts || {};
  var g = makeGas();
  var ctx = g.ctx;
  var nowMs = Date.parse(initialNowIso || '2026-12-31T10:00:00+09:00');
  var spreadsheets = {};
  var discordPosts = [];
  var bridgeRequests = [];
  var lockEvents = [];
  var formatCalls = [];
  var insertRowsCalls = [];

  var RealDate = Date;
  function FakeDate() {
    if (arguments.length === 0) return new RealDate(nowMs);
    if (arguments.length === 1) return new RealDate(arguments[0]);
    return new (Function.prototype.bind.apply(RealDate, [null].concat(Array.prototype.slice.call(arguments))))();
  }
  FakeDate.now = function () { return nowMs; };
  FakeDate.parse = RealDate.parse;
  FakeDate.UTC = RealDate.UTC;
  FakeDate.prototype = RealDate.prototype;
  ctx.Date = FakeDate;
  ctx.aitNowIso_ = function () {
    return ctx.Utilities.formatDate(new FakeDate(), 'Asia/Tokyo', "yyyy-MM-dd'T'HH:mm:ssXXX");
  };

  function makeSheet(name) {
    var rows = [];
    var maxRows = opts.initialMaxRows || 1000;
    return {
      _name: name,
      _rows: rows,
      _setMaxRows: function (n) { maxRows = n; },
      getName: function () { return name; },
      getLastRow: function () { return rows.length; },
      getMaxRows: function () { return maxRows; },
      insertRowsAfter: function (after, howMany) {
        insertRowsCalls.push({ sheet: name, after: after, howMany: howMany });
        maxRows += howMany;
      },
      appendRow: function (arr) { rows.push(arr.slice()); },
      getRange: function (r, c, numR, numC) {
        if (r + numR - 1 > maxRows) {
          throw new Error('Sheet row out of bounds: ' + (r + numR - 1) + ' > maxRows(' + maxRows + ')');
        }
        return {
          setNumberFormat: function (fmt) {
            formatCalls.push({ sheet: name, r: r, c: c, fmt: fmt });
            return this;
          },
          getValues: function () {
            var out = [];
            for (var i = 0; i < numR; i++) {
              var src = rows[r - 1 + i] || [];
              var line = [];
              for (var j = 0; j < numC; j++) line.push(src[c - 1 + j] === undefined ? '' : src[c - 1 + j]);
              out.push(line);
            }
            return out;
          },
          setValues: function (vals) {
            for (var i = 0; i < vals.length; i++) {
              var idx = r - 1 + i;
              if (!rows[idx]) rows[idx] = [];
              for (var j = 0; j < vals[i].length; j++) rows[idx][c - 1 + j] = vals[i][j];
            }
          }
        };
      }
    };
  }

  function makeSpreadsheet(name) {
    var id = 'ss_' + (Object.keys(spreadsheets).length + 1);
    var sheets = [makeSheet('シート1')];
    var ss = {
      _id: id,
      _name: name,
      _sheets: sheets,
      getId: function () { return id; },
      getSheets: function () { return sheets.slice(); },
      getSheetByName: function (n) {
        for (var i = 0; i < sheets.length; i++) if (sheets[i].getName() === n) return sheets[i];
        return null;
      },
      insertSheet: function (n) {
        var s = makeSheet(n);
        sheets.push(s);
        return s;
      },
      deleteSheet: function (s) {
        var idx = sheets.indexOf(s);
        if (idx >= 0) sheets.splice(idx, 1);
      }
    };
    spreadsheets[id] = ss;
    var f = g.addFile(name, '');
    f.id = id;
    f.getId = function () { return id; };
    f.moveTo = function (folder) { f.parent = folder.getId(); };
    g.files[id] = f;
    return ss;
  }

  ctx.SpreadsheetApp = {
    create: function (name) { return makeSpreadsheet(name); },
    openById: function (id) {
      if (!spreadsheets[id]) throw new Error('no spreadsheet ' + id);
      return spreadsheets[id];
    },
    flush: function () { lockEvents.push('flush'); }
  };

  ctx.UrlFetchApp = {
    fetch: function (url, opts2) {
      if (url.indexOf('https://oauth2.googleapis.com/tokeninfo?id_token=') === 0) {
        var tok = decodeURIComponent(url.split('id_token=')[1] || '');
        if (tok === 'VALID_FAKE_TOKEN') {
          return {
            getResponseCode: function () { return 200; },
            getContentText: function () {
              return JSON.stringify({
                email: 'owner@example.test',
                email_verified: true,
                aud: 'fake-client-id.apps.googleusercontent.com',
                exp: Math.floor((nowMs + 3600 * 1000) / 1000)
              });
            }
          };
        }
        return { getResponseCode: function () { return 400; }, getContentText: function () { return '{"error":"invalid_token"}'; } };
      }
      if (url.indexOf('https://kanri.example.test/') === 0) {
        var reqBody = JSON.parse(opts2.payload);
        bridgeRequests.push({ url: url, body: reqBody });
        if (reqBody.bridge_key !== g.props.KANRI_BRIDGE_KEY) {
          return { getResponseCode: function () { return 200; }, getContentText: function () { return JSON.stringify({ ok: false, error: 'invalid bridge_key' }); } };
        }
        if (reqBody.action === 'bridge_ops_view') {
          return { getResponseCode: function () { return 200; }, getContentText: function () { return JSON.stringify({ ok: true, data: { ledger: { rev: 1 }, observed: { generated_at: '2026-12-31T09:58:00+09:00' }, items: [] } }); } };
        }
        if (reqBody.action === 'bridge_rules') {
          return { getResponseCode: function () { return 200; }, getContentText: function () { return JSON.stringify({ ok: true, data: { rules: [{ id: 'rp_1', tabName: 'LMS除外', row: 2, before: ['A'], after: ['B'], reason: '架空' }] } }); } };
        }
        if (reqBody.action === 'bridge_rule_decide') {
          return { getResponseCode: function () { return 200; }, getContentText: function () { return JSON.stringify({ ok: true, data: { ok: true, id: reqBody.params.id, yes: reqBody.params.yes } }); } };
        }
        return { getResponseCode: function () { return 200; }, getContentText: function () { return JSON.stringify({ ok: false, error: 'forbidden bridge action' }); } };
      }
      discordPosts.push({ url: url, payload: JSON.parse(opts2.payload) });
      return { getResponseCode: function () { return 200; }, getContentText: function () { return ''; } };
    }
  };

  var origLock = ctx.LockService.getScriptLock;
  ctx.LockService = {
    getScriptLock: function () {
      var l = origLock();
      return {
        tryLock: function (ms) {
          var ok = l.tryLock(ms);
          lockEvents.push(ok ? 'lock' : 'lock_fail');
          return ok;
        },
        releaseLock: function () {
          lockEvents.push('unlock');
          l.releaseLock();
        }
      };
    }
  };

  ctx.DriveApp.getFoldersByName = function (name) {
    var list = Object.keys(g.folders).map(function (k) { return g.folders[k]; }).filter(function (f) { return f.name === name; });
    var i = 0;
    return { hasNext: function () { return i < list.length; }, next: function () { return list[i++]; } };
  };

  GAS_FILES.forEach(function (f) { g.load(path.join(GAS_DIR, f)); });

  var OWNER_KEY = 'a'.repeat(96);
  var sessions = {};
  sessions[ctx.wkSha256_(OWNER_KEY)] = { exp: nowMs + 30 * 86400 * 1000, created: '2026-12-31T00:00:00+09:00' };
  g.props.WORK_SESSIONS = JSON.stringify(sessions);
  g.props.ALLOWED_EMAIL = 'owner@example.test';
  g.props.OAUTH_CLIENT_ID = 'fake-client-id.apps.googleusercontent.com';

  var KEYS = {
    'ムニン': 'TEST_KEY_MUNIN_' + '1'.repeat(24),
    'フギン': 'TEST_KEY_HUGIN_' + '2'.repeat(24),
    'Claude': 'TEST_KEY_CLAUDE_' + '3'.repeat(24),
    'Gemini': 'TEST_KEY_GEMINI_' + '4'.repeat(24),
    'Antigravity': 'TEST_KEY_ANTIGRAVITY_' + '5'.repeat(20)
  };
  g.props['WORK_KEY_ムニン'] = KEYS['ムニン'];
  g.props['WORK_KEY_フギン'] = KEYS['フギン'];
  g.props['WORK_KEY_CLAUDE'] = KEYS['Claude'];
  g.props['WORK_KEY_GEMINI'] = KEYS['Gemini'];
  g.props['WORK_KEY_ANTIGRAVITY'] = KEYS['Antigravity'];
  g.props.DISCORD_WEBHOOK_KADAI = 'https://discord.example.test/webhook/dummy';

  function post(body) {
    var out = ctx.doPost({ postData: { contents: JSON.stringify(body) } });
    if (!out || !out.text) {
      return { ok: false, code: 'UNAUTHORIZED', error: 'ログインが必要です' };
    }
    return JSON.parse(out.text);
  }

  return {
    g: g, ctx: ctx, post: post, OWNER_KEY: OWNER_KEY, KEYS: KEYS,
    discordPosts: discordPosts, bridgeRequests: bridgeRequests,
    lockEvents: lockEvents, formatCalls: formatCalls, insertRowsCalls: insertRowsCalls,
    setNow: function (iso) { nowMs = Date.parse(iso); },
    advanceMin: function (m) { nowMs += m * 60000; },
    getSpreadsheet: function () { return spreadsheets[g.props.WORK_SHEET_ID]; },
    ss: function () { return spreadsheets[g.props.WORK_SHEET_ID]; },
    rows: function (name) { return ctx.wkReadRows_(spreadsheets[g.props.WORK_SHEET_ID], name); },
    progressContent: function (unitId) {
      var pf = g.folders[g.props.WORK_PROGRESS_FOLDER_ID];
      if (!pf) return '';
      var it = pf.getFilesByName(unitId + '.md');
      return it.hasNext() ? it.next().getBlob().getDataAsString() : '';
    },
    owner: function (action, params) { return post({ action: action, key: OWNER_KEY, params: params || {} }); },
    ai: function (aiName, action, params) {
      return post({ action: action, wkey: KEYS[aiName], ai: aiName, params: params || {} });
    }
  };
}

// WK_BACKEND=worker で、同じ試験を Cloudflare 版エンジン（worker/）へ流す
if (process.env.WK_BACKEND === 'worker') makeWorkHarness = require('./worker_harness').makeWorkHarness;

var pass = 0;
// 防御D はシートの行数上限と LockService、防御R は管理API側コードの試験で、Worker版には対象が無い（1000行超とトランザクション取り消しは tests/worker_engine_test.js で見る）
var GAS_ONLY = /^防御[DR]\)/;
var skipped = 0;
function check(name, fn) {
  if (process.env.WK_BACKEND === 'worker' && GAS_ONLY.test(name)) { skipped++; console.log('[対象外] ' + name); return; }
  try { fn(); } catch (e) { if (process.env.KEEP) { console.log('[NG] ' + name + '\n   ' + (e.stack || e).split('\n').slice(0, 14).join('\n   ')); return; } throw e; }
  pass++;
  console.log('[PASS] ' + name);
}

var h = makeWorkHarness('2026-12-31T10:00:00+09:00');
var initRes = h.ctx.wkInit();
assert.strictEqual(initRes.ok, true);
assert.strictEqual(initRes.unit_count, 22);

// ------------------------------------------------------------
// 合格条件 1〜8
// ------------------------------------------------------------
check('1) ソロ指示が担当へ直接入る（一覧取得は何回しても止まらない・未開始報告は拒否）', function () {
  var memRes = h.ai('ムニン', 'wk_memory', { unit_id: 'u_lms', summary: 'LMS同期は60分周期で動かす', body: '架空記憶' });
  assert.strictEqual(memRes.ok, true);

  var sub = h.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】ソロ指示テスト：課題同期の動作確認' });
  assert.strictEqual(sub.data.request.status, '作業中');
  assert.strictEqual(sub.data.request.assignee, 'フギン');

  for (var k = 0; k < 3; k++) {
    var listRes = h.ai('フギン', 'wk_next', { request_id: sub.data.request.id });
    assert.strictEqual(listRes.data.mode, 'list');
    assert.strictEqual(listRes.data.items[0].start_count, 0);
  }
  // start:true 未呼び出しでの wk_report は NOT_STARTED で拒否
  assert.strictEqual(h.ai('フギン', 'wk_report', { request_id: sub.data.request.id, result: '未開始報告' }).code, 'NOT_STARTED');

  var startRes = h.ai('フギン', 'wk_next', { request_id: sub.data.request.id, start: true });
  assert.strictEqual(startRes.data.mode, 'start');
  assert.strictEqual(startRes.data.items[0].start_count, 1);
});

check('2) 複数所属指示がムニンに入り振り分け後に担当へ届く（ムニン不在複数所属はエラー）', function () {
  var badUnitErr = null;
  try {
    h.ctx.wkRegisterUnit({ id: 'u_bad', field: '開発', name: '不正テスト', assignees: ['Claude', 'フギン'] });
  } catch (e) { badUnitErr = e; }
  assert.ok(badUnitErr && badUnitErr.code === 'MUNIN_REQUIRED');

  var sub = h.owner('wk_submit', { unit_id: 'u_work_layer', body: '【架空】複数所属テスト' });
  assert.strictEqual(sub.data.request.status, '振り分け待ち');
  assert.strictEqual(sub.data.request.assignee, 'ムニン');
  assert.strictEqual(h.ai('ムニン', 'wk_next', { request_id: sub.data.request.id }).data.items.length, 1);
  assert.strictEqual(h.ai('Claude', 'wk_next', { request_id: sub.data.request.id }).data.items.length, 0);
  assert.strictEqual(h.ai('フギン', 'wk_route', { request_id: sub.data.request.id, assignee: 'Claude' }).code, 'FORBIDDEN_ROLE');
  assert.strictEqual(h.ai('ムニン', 'wk_route', { request_id: sub.data.request.id, assignee: 'Claude' }).ok, true);
  assert.strictEqual(h.ai('Claude', 'wk_next', { request_id: sub.data.request.id, start: true }).data.items.length, 1);
});

check('3) AIの鍵でwk_decide（および本人専用操作）を呼ぶと拒否', function () {
  var sub = h.owner('wk_submit', { unit_id: 'u_ikkatsu', body: '【架空】権限試験用依頼' });
  h.ai('ムニン', 'wk_route', { request_id: sub.data.request.id, assignee: 'フギン' });
  var gate = h.ai('フギン', 'wk_gate', {
    request_id: sub.data.request.id, kind: 'deploy', target: 'test-deploy-v79',
    what_changes: '変更点', audit_result: '監査OK', rollback: 'git revert', content: 'artifact-v1'
  });
  assert.strictEqual(gate.ok, true);
  assert.strictEqual(h.ai('フギン', 'wk_decide', { approval_id: gate.data.approval_id, decision: 'approve', hash: gate.data.hash }).code, 'FORBIDDEN_AI_KEY');
  assert.strictEqual(h.post({ action: 'wk_decide', key: h.KEYS['ムニン'], params: { approval_id: gate.data.approval_id, decision: 'approve', hash: gate.data.hash } }).code, 'UNAUTHORIZED');
  assert.strictEqual(h.ai('ムニン', 'wk_resume', { scope: 'global' }).code, 'FORBIDDEN_AI_KEY');
});

check('4) deploy中身必須・content/hash不一致拒否・承認後改変拒否・2回目受領拒否', function () {
  var subA = h.owner('wk_submit', { unit_id: 'u_ikkatsu', body: '【架空】改ざん検知試験A' });
  h.ai('ムニン', 'wk_route', { request_id: subA.data.request.id, assignee: 'フギン' });

  // deploy は content なし・空文字で発行不可
  assert.strictEqual(h.ai('フギン', 'wk_gate', {
    request_id: subA.data.request.id, kind: 'deploy', target: 't', what_changes: 'c', audit_result: 'a', rollback: 'r'
  }).code, 'CONTENT_REQUIRED');
  assert.strictEqual(h.ai('フギン', 'wk_gate', {
    request_id: subA.data.request.id, kind: 'deploy', target: 't', what_changes: 'c', audit_result: 'a', rollback: 'r', content: ''
  }).code, 'CONTENT_REQUIRED');

  var gateA = h.ai('フギン', 'wk_gate', {
    request_id: subA.data.request.id, kind: 'deploy', target: 'pwa-test-A',
    what_changes: 'Aの変更', audit_result: '監査OK', rollback: 'git revert A', content: 'release-bundle-v1'
  });
  assert.strictEqual(gateA.data.has_content, true);
  assert.strictEqual(h.owner('wk_decide', { approval_id: gateA.data.approval_id, decision: 'approve', hash: gateA.data.hash }).ok, true);

  // content 未指定・空文字は拒否
  assert.strictEqual(h.ai('フギン', 'wk_claim', { approval_id: gateA.data.approval_id }).code, 'CONTENT_REQUIRED');
  assert.strictEqual(h.ai('フギン', 'wk_claim', { approval_id: gateA.data.approval_id, content: '' }).code, 'CONTENT_REQUIRED');

  // 正しい content_hash に改変 content を添えても拒否（すり抜け防止）
  assert.strictEqual(h.ai('フギン', 'wk_claim', {
    approval_id: gateA.data.approval_id, content_hash: gateA.data.content_hash, content: 'tampered-body'
  }).code, 'CONTENT_HASH_MISMATCH');

  // 承認後に中身を変えて受領 → 無効化拒否
  assert.strictEqual(h.ai('フギン', 'wk_claim', { approval_id: gateA.data.approval_id, content: 'release-bundle-v2-tampered' }).code, 'CONTENT_CHANGED');

  // 正常カードB: 1回目受領成功、2回目拒否
  var subB = h.owner('wk_submit', { unit_id: 'u_ikkatsu', body: '【架空】1回限り受領試験B' });
  h.ai('ムニン', 'wk_route', { request_id: subB.data.request.id, assignee: 'フギン' });
  var gateB = h.ai('フギン', 'wk_gate', {
    request_id: subB.data.request.id, kind: 'deploy', target: 'pwa-test-B',
    what_changes: 'Bの変更', audit_result: '監査OK', rollback: 'git revert B', content: 'release-bundle-B'
  });
  assert.strictEqual(h.owner('wk_decide', { approval_id: gateB.data.approval_id, decision: 'approve', hash: gateB.data.hash }).ok, true);
  assert.strictEqual(h.ai('フギン', 'wk_claim', { approval_id: gateB.data.approval_id, content: 'release-bundle-B', content_hash: gateB.data.content_hash }).data.claimed, true);
  assert.strictEqual(h.ai('フギン', 'wk_claim', { approval_id: gateB.data.approval_id, content: 'release-bundle-B' }).code, 'ALREADY_USED');
});

check('5) 同じ依頼を2回開始するとその単位だけ止まる＋単位再開／全体再開の両方で作業中開始回数リセット', function () {
  var h5 = makeWorkHarness('2026-12-31T10:00:00+09:00');
  h5.ctx.wkInit();
  var s1 = h5.owner('wk_submit', { unit_id: 'u_textbook', body: '【架空】2回開始テスト対象' });
  var s2 = h5.owner('wk_submit', { unit_id: 'u_materials', body: '【架空】別単位は動き続ける' });

  assert.strictEqual(h5.ai('フギン', 'wk_next', { request_id: s1.data.request.id, start: true }).data.items[0].start_count, 1);
  var n2 = h5.ai('フギン', 'wk_next', { request_id: s1.data.request.id, start: true });
  assert.strictEqual(n2.data.stopped, true);
  assert.strictEqual(n2.data.stopped_units[0].unit_id, 'u_textbook');

  // 別単位（u_materials）で1回開始しておく（状態は「作業中」・開始回数 1）
  assert.strictEqual(h5.ai('フギン', 'wk_next', { request_id: s2.data.request.id, start: true }).data.items[0].start_count, 1);

  // 単位再開で「停止」だけでなく「作業中」の依頼も開始回数が 0 に戻る
  assert.strictEqual(h5.owner('wk_resume', { unit_id: 'u_materials' }).ok, true);
  assert.strictEqual(h5.owner('wk_unit', { unit_id: 'u_materials' }).data.requests[0].start_count, 0);
  // 再度1回開始できる
  assert.strictEqual(h5.ai('フギン', 'wk_next', { request_id: s2.data.request.id, start: true }).data.items[0].start_count, 1);

  // 全体停止 → 全体再開でも「作業中」の開始回数が 0 に戻る
  h5.owner('wk_stop', { scope: 'global', reason: 'テスト全体停止' });
  h5.owner('wk_resume', { scope: 'global' });
  assert.strictEqual(h5.owner('wk_unit', { unit_id: 'u_materials' }).data.requests[0].start_count, 0);
});

check('6) ダミー個人情報（報告・承認カード発行双方）で全体停止し本人だけ再開可', function () {
  var h6 = makeWorkHarness('2026-12-31T10:00:00+09:00');
  h6.ctx.wkInit();
  var sub = h6.owner('wk_submit', { unit_id: 'u_board', body: '【架空】個人情報遮断テスト' });
  h6.ai('ムニン', 'wk_route', { request_id: sub.data.request.id, assignee: 'フギン' });
  h6.ai('フギン', 'wk_next', { request_id: sub.data.request.id, start: true });

  // wk_report での全体停止
  var piiRep = h6.ai('フギン', 'wk_report', {
    request_id: sub.data.request.id,
    result: '氏名: テスト花子 / 電話: 090-0000-0000 / メール: dummy.user@example.test / 学籍番号: S0000001'
  });
  assert.strictEqual(piiRep.ok, false);
  assert.strictEqual(piiRep.stopped, true);
  assert.strictEqual(piiRep.scope, 'global');
  assert.ok(h6.progressContent('u_board').indexOf('現在の状態: 全体停止') >= 0);
  assert.strictEqual(h6.ai('ムニン', 'wk_memory', { unit_id: 'u_board', summary: '停止中', body: 'NG' }).code, 'GLOBAL_STOPPED');
  assert.strictEqual(h6.ai('フギン', 'wk_resume', { scope: 'global' }).code, 'FORBIDDEN_AI_KEY');
  assert.strictEqual(h6.owner('wk_resume', { scope: 'global' }).ok, true);
  assert.strictEqual(h6.progressContent('u_board').indexOf('現在の状態: 全体停止'), -1);

  // wk_gate での全体停止
  var piiGate = h6.ai('フギン', 'wk_gate', {
    request_id: sub.data.request.id, kind: 'deploy', target: 'deploy',
    what_changes: '変更', audit_result: 'OK', rollback: '戻す', content: 'taro20010405@example.com'
  });
  assert.strictEqual(piiGate.ok, false);
  assert.strictEqual(piiGate.stopped, true);
  assert.strictEqual(piiGate.scope, 'global');
  assert.ok(h6.progressContent('u_board').indexOf('現在の状態: 全体停止') >= 0);
});

check('7) 共有はサイドチャット（単位）どうし: S=0.237（小数第3位まで・同日重複排除）、AIが同じでも別でも結果は変わらない', function () {
  var h7 = makeWorkHarness('2026-12-31T12:00:00+09:00');
  h7.ctx.wkInit();
  var req = function (unit) { return h7.owner('wk_submit', { unit_id: unit, body: '【架空】共有の強さ' }).data.request.id; };
  var a1 = req('u_lms'), a2 = req('u_lms'), b1 = req('u_hakosuu');
  var sh = h7.getSpreadsheet().getSheetByName('記憶使用');
  [['2026-12-31', 'フギン', 'M1', a1], ['2026-12-31', 'ムニン', 'M1', a2], ['2026-12-28', 'フギン', 'M1', a1], ['2026-12-30', 'フギン', 'M2', a2],
    ['2026-12-29', 'フギン', 'M1', b1], ['2026-12-31', 'フギン', 'M3', b1], ['2026-12-31', 'Claude', 'M1', 'REQ-NONE'], ['2026-12-31', 'Claude', 'M1', '']]
    .forEach(function (r) { sh.appendRow(r); });
  var g = h7.owner('wk_graph', { today: '2026-12-31' }).data;
  assert.deepStrictEqual(g.chat_edges, [{ a: 'u_lms', b: 'u_hakosuu', measured: true, strength: 0.237, label: '0.237', kind: 'strength', shared_memories: ['M1'], handed_memories: [] }]);
  assert.strictEqual(g.chats.length, 22);
  assert.deepStrictEqual(g.memories.filter(function (m) { return m.id === 'M1'; })[0].used_in.sort(), ['u_hakosuu', 'u_lms']);
  // 依頼が分からない古い行は強さに入れず、件数だけ示す。前の版の画面が読む項目（AIごと）は残す
  assert.strictEqual(g.unplaced_usage, 2);
  assert.ok(g.ais.length && g.ai_edges.length && g.ai_memory_edges.length && g.memories[0].used_by.length);
});

check('7a) 同じAIが2つのサイドチャットで使っても共有になり、片方で書いた記憶をもう片方が使えば受け渡しになる', function () {
  var h = makeWorkHarness('2026-12-31T12:00:00+09:00');
  h.ctx.wkInit();
  h.ai('ムニン', 'wk_memory', { unit_id: 'u_lms', summary: '架空の決まり' });
  var use = function (unit) {
    var r = h.owner('wk_submit', { unit_id: unit, body: '【架空】使う', assignee: 'フギン' }).data.request.id;
    assert.strictEqual(h.ai('フギン', 'wk_recall', { request_id: r, ids: ['M001'] }).ok, true);
  };
  use('u_materials');
  var e = h.owner('wk_graph').data.chat_edges;
  assert.deepStrictEqual(e.map(function (x) { return [x.a, x.b, x.kind, x.measured, x.strength, x.handed_memories]; }), [['u_lms', 'u_materials', 'handoff', false, null, ['M001']]]);
  use('u_lms');
  e = h.owner('wk_graph').data.chat_edges;
  assert.deepStrictEqual(e.map(function (x) { return [x.a, x.b, x.kind, x.strength]; }), [['u_lms', 'u_materials', 'strength', 1]]);
});

check('7c) 事実の書き込み: 根拠なし・不正な日付・無い端点・信頼度の範囲外・知らない述語・ムニン以外を断り、何も書かない', function () {
  var h = makeWorkHarness('2026-12-31T12:00:00+09:00');
  h.ctx.wkInit();
  h.ai('ムニン', 'wk_memory', { unit_id: 'u_lms', summary: '同期の決まり' });
  var ok = { subject: 'u_lms', predicate: '決まり', topic: '同期の間隔', object: '60分', valid_from: '2026-12-01', source: ['M001'], confidence: 0.9 };
  var tryWith = function (o) { var p = {}; Object.keys(ok).forEach(function (k) { p[k] = ok[k]; }); Object.keys(o).forEach(function (k) { p[k] = o[k]; }); return h.ai('ムニン', 'wk_fact', p).code; };
  assert.strictEqual(tryWith({ source: [] }), 'SOURCE_REQUIRED');
  assert.strictEqual(tryWith({ source: undefined }), 'SOURCE_REQUIRED');
  assert.strictEqual(tryWith({ source: ['M999'] }), 'SOURCE_NOT_FOUND');
  assert.strictEqual(tryWith({ source: ['M001', 'REQ-NONE'] }), 'SOURCE_NOT_FOUND');
  ['2026-02-30', '2026/12/01', '昨日', 20261201].forEach(function (d) { assert.strictEqual(tryWith({ valid_from: d }), 'INVALID_DATE', String(d)); });
  assert.strictEqual(tryWith({ valid_to: '2026-12-01' }), 'INVALID_DATE');
  assert.strictEqual(tryWith({ valid_to: '2026-11-30' }), 'INVALID_DATE');
  assert.strictEqual(tryWith({ subject: 'u_nothing' }), 'SUBJECT_NOT_FOUND');
  assert.strictEqual(tryWith({ subject: 'M001' }), 'SUBJECT_NOT_FOUND'); // 定義域の外
  assert.strictEqual(tryWith({ subject: 'フギン', predicate: '受け持つ', object: '無い案件' }), 'OBJECT_NOT_FOUND');
  assert.strictEqual(tryWith({ predicate: '期日', object: '来週' }), 'INVALID_DATE'); // 値域の外
  assert.strictEqual(tryWith({ predicate: '依存する', object: 'u_lms' }), 'INVALID_FACT');
  assert.strictEqual(tryWith({ predicate: '好き' }), 'UNKNOWN_PREDICATE');
  assert.strictEqual(tryWith({ predicate: 'constructor' }), 'UNKNOWN_PREDICATE');
  [0, -0.1, 1.01, '0.9', null].forEach(function (c) { assert.strictEqual(tryWith({ confidence: c }), 'INVALID_CONFIDENCE', String(c)); });
  assert.strictEqual(tryWith({ op: 'delete' }), 'INVALID_PARAMS');
  assert.strictEqual(h.ai('フギン', 'wk_fact', ok).code, 'FORBIDDEN_ROLE');
  assert.strictEqual(h.ai('フギン', 'wk_propose', { unit_id: 'u_lms', summary: '壊れた事実つき', facts: [{ subject: 'u_lms', predicate: '期日', object: 'いつか' }] }).code, 'INVALID_DATE');
  // まとめて書くときも、1件でも合わなければ全部やめる。記憶の本文も書かない
  assert.strictEqual(h.ai('ムニン', 'wk_fact', { facts: [ok, { subject: 'u_lms', predicate: '決まり', object: 'x' }] }).code, 'SOURCE_REQUIRED');
  assert.strictEqual(h.ai('ムニン', 'wk_memory', { unit_id: 'u_lms', summary: '書かれない記憶', facts: [{ subject: 'u_x', predicate: '決まり', object: 'x' }] }).code, 'SUBJECT_NOT_FOUND');
  var g = h.owner('wk_graph').data;
  assert.deepStrictEqual([g.facts.length, g.memories.length, g.candidates.length], [0, 1, 0]);
  assert.strictEqual(tryWith({}), undefined);
  assert.strictEqual(h.owner('wk_graph').data.facts.length, 1);
  // 個人情報は全体停止
  assert.strictEqual(h.ai('ムニン', 'wk_fact', { subject: 'u_lms', predicate: '決まり', object: 'leak@example.test', source: ['M001'] }).stopped, true);
});

check('7d) 期間: 新しい事実で古い方が閉じ、いまの検索には出ず、時点を指定すると出る。消えずに残る', function () {
  var h = makeWorkHarness('2026-12-31T12:00:00+09:00');
  h.ctx.wkInit();
  h.ai('ムニン', 'wk_memory', { unit_id: 'u_lms', summary: '同期は60分ごと', facts: [{ subject: 'LMS同期・課題管理', predicate: '決まり', topic: '同期の間隔', object: '60分', valid_from: '2026-12-01' }] });
  var find = function (p) { return h.ai('フギン', 'wk_memory_search', p).data; };
  var objs = function (p) { return find(p).facts.map(function (x) { return x.object; }); };
  assert.deepStrictEqual(objs({ subject: 'u_lms' }), ['60分']);
  var w = h.ai('ムニン', 'wk_memory', { unit_id: 'u_lms', summary: '同期は30分ごとに変更', facts: [{ subject: 'u_lms', predicate: '決まり', topic: '同期の間隔', object: '30分', valid_from: '2026-12-20' }] }).data;
  assert.deepStrictEqual(w.facts, [{ id: 'F002', duplicate: false, closed: ['F001'] }]);
  assert.deepStrictEqual(objs({ subject: 'u_lms' }), ['30分']);
  assert.deepStrictEqual(objs({ subject: 'u_lms', at: '2026-12-10' }), ['60分']);
  assert.deepStrictEqual(objs({ subject: 'u_lms', at: '2026-12-19' }), ['60分']);
  assert.deepStrictEqual(objs({ subject: 'u_lms', at: '2026-12-20' }), ['30分'], '切り替わる日に2つ出ない');
  assert.deepStrictEqual(objs({ subject: 'u_lms', at: '2026-11-30' }), []);
  var all = find({ subject: 'u_lms', at: 'all' });
  assert.deepStrictEqual(all.facts.map(function (x) { return [x.object, x.tense, x.valid_to]; }), [['60分', '過去', '2026-12-20'], ['30分', '今', '']]);
  assert.ok(/【終了】.*60分/.test(all.text) && !/【終了】.*30分/.test(all.text));
  // 過去のものになった記憶は、渡す索引にも近い記憶にも混ざらない。開けば注意が付く
  var r = h.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】同期の見直し', assignee: 'フギン' }).data.request.id;
  assert.deepStrictEqual(h.ai('フギン', 'wk_next', {}).data.items[0].memory_ids, ['M002']);
  assert.deepStrictEqual(h.owner('wk_unit', { unit_id: 'u_lms' }).data.memories.map(function (m) { return m.id; }), ['M002']);
  assert.deepStrictEqual(find({ query: '同期の間隔' }).memories.map(function (m) { return m.id; }), ['M002']);
  assert.deepStrictEqual(find({ query: '同期の間隔', at: 'all' }).memories.map(function (m) { return m.id; }).sort(), ['M001', 'M002']);
  var opened = h.ai('フギン', 'wk_recall', { request_id: r, ids: ['M001'] }).data.memories[0];
  assert.ok(opened.past && /過去のもの/.test(opened.text) && /【終了】/.test(opened.text));
  assert.strictEqual(h.owner('wk_graph').data.memories[0].past !== '', true);
  // 手で閉じる: 理由が要る。二重には閉じられない
  assert.strictEqual(h.ai('ムニン', 'wk_fact', { op: 'close', id: 'F002' }).code, 'REASON_REQUIRED');
  assert.strictEqual(h.ai('ムニン', 'wk_fact', { op: 'close', id: 'F002', valid_to: '2026-12-01', reason: 'x' }).code, 'INVALID_DATE');
  assert.strictEqual(h.ai('ムニン', 'wk_fact', { op: 'close', id: 'F002', reason: '同期をやめた' }).ok, true);
  assert.strictEqual(h.ai('ムニン', 'wk_fact', { op: 'close', id: 'F002', reason: '同期をやめた' }).code, 'FACT_CLOSED');
  assert.deepStrictEqual(objs({ subject: 'u_lms' }), []);
  assert.deepStrictEqual(objs({ subject: 'u_lms', at: '2026-12-30' }), ['30分']);
  assert.strictEqual(h.owner('wk_graph').data.facts.length, 2);
});

check('7e) 期間の重なり: 後から分かった昔の事実は次の開始日で終わり、同じ事実は根拠だけ足し、同じ日の書き直しは訂正になる', function () {
  var h = makeWorkHarness('2026-12-31T12:00:00+09:00');
  h.ctx.wkInit();
  h.ai('ムニン', 'wk_memory', { unit_id: 'u_lms', summary: '一つ目の記憶' }); h.ai('ムニン', 'wk_memory', { unit_id: 'u_lms', summary: '別の話題' });
  var add = function (object, from, more) { var p = { subject: 'u_lms', predicate: '決まり', topic: '間隔', object: object, valid_from: from, source: ['M001'] }; Object.keys(more || {}).forEach(function (k) { p[k] = more[k]; }); return h.ai('ムニン', 'wk_fact', p); };
  var at = function (d) { return h.ai('フギン', 'wk_memory_search', { subject: 'u_lms', at: d }).data.facts.map(function (x) { return x.object; }); };
  add('B', '2026-12-10');
  add('A', '2026-12-01');
  assert.deepStrictEqual([at('2026-12-05'), at('2026-12-10')], [['A'], ['B']]);
  assert.deepStrictEqual(add('B', '2026-12-12', { source: ['M002'] }).data.results, [{ id: 'F001', duplicate: true, closed: [] }]);
  assert.deepStrictEqual(h.owner('wk_graph').data.facts[0].source, ['M001', 'M002']);
  assert.strictEqual(add('C', '2026-12-15', { valid_to: '2026-12-20' }).code, 'FACT_OVERLAP');
  assert.strictEqual(add('C', '2026-12-05', { valid_to: '2026-12-15' }).code, 'FACT_OVERLAP');
  add('B2', '2026-12-10');
  assert.deepStrictEqual([at('2026-12-10'), at('all')], [['B2'], ['A', 'B2']]);
  assert.strictEqual(h.owner('wk_graph').data.facts.length, 3, '訂正前も残る');
});

check('7f) 検索の役割分担: 件数・否定・「無いもの」・弱い関係・言い回し違いを、それぞれの検索で引ける', function () {
  var h = makeWorkHarness('2026-12-31T12:00:00+09:00');
  h.ctx.wkInit();
  h.ai('ムニン', 'wk_memory', { unit_id: 'u_lms', summary: '同期は制限にかかるので間を空ける', body: '短い間隔で呼ぶと拒否される' });
  h.ai('ムニン', 'wk_memory', { unit_id: 'u_meal', summary: '買い物リストは金曜に作る' });
  h.ai('ムニン', 'wk_fact', { facts: [
    { subject: 'u_lms', predicate: '期日', topic: '見直し', object: '2027-01-08', source: ['M001'] },
    { subject: 'u_report', predicate: '期日', topic: '提出', object: '2027-01-08', source: ['M001'] },
    { subject: 'フギン', predicate: '受け持つ', topic: '監視', object: 'LMS同期・課題管理', source: ['M001'], confidence: 0.4 },
    { subject: 'M002', predicate: '関連する', object: 'u_lms', source: ['M002'] }
  ] });
  var f = function (p) { return h.ai('Claude', 'wk_memory_search', p).data; };
  assert.deepStrictEqual([f({ predicate: '期日', count: true }).total, f({ count: true }).by_predicate], [2, { '期日': 2, '受け持つ': 1 }]);
  assert.strictEqual(f({ predicate: '期日', missing: true }).total, 20);
  assert.deepStrictEqual(f({ predicate: '期日', not_object: '2027-01-08' }).facts, []);
  assert.deepStrictEqual(f({ object: 'LMS同期・課題管理' }).facts.map(function (x) { return x.subject; }), ['フギン']);
  assert.ok(/未確認/.test(f({ subject: 'フギン' }).text));
  // 弱い関係は、名指ししたときだけ。向きは問わない
  assert.ok(f({ subject: 'u_lms' }).facts.every(function (x) { return !x.weak; }));
  assert.strictEqual(f({ subject: 'M002', predicate: '関連する' }).total, 1);
  assert.strictEqual(f({ object: 'M002', predicate: '関連する' }).total, 1);
  assert.deepStrictEqual(f({ query: '呼び出しの間隔が短いと拒否された' }).memories.map(function (m) { return m.id; }), ['M001']);
  assert.ok(/構造|predicate/.test(f({ query: '買い物は全部で何件' }).hint));
  assert.strictEqual(h.ai('Claude', 'wk_memory_search', {}).code, 'INVALID_PARAMS');
  assert.strictEqual(h.ai('Claude', 'wk_memory_search', { subject: 'u_lms', at: '2026-13-01' }).code, 'INVALID_DATE');
  assert.strictEqual(h.rows('記憶使用').length, 0, '探しただけでは使ったことにしない');
});

check('7g) 候補に添えた事実は採用まで効かず、採用すると記憶と依頼を根拠に書かれる', function () {
  var h = makeWorkHarness('2026-12-31T12:00:00+09:00');
  h.ctx.wkInit();
  var r = h.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】候補' }).data.request.id;
  h.ai('フギン', 'wk_propose', { request_id: r, summary: '次の見直し日', facts: [{ subject: 'u_lms', predicate: '期日', topic: '見直し', object: '2027-01-08' }] });
  h.ai('フギン', 'wk_propose', { request_id: r, summary: '事実の無い候補' });
  var g = h.owner('wk_graph').data;
  assert.deepStrictEqual([g.facts.length, g.candidates.length, g.candidates[0].facts.length], [0, 2, 1]);
  h.ai('ムニン', 'wk_memory', { candidate_id: 'C002', reject: true });
  assert.deepStrictEqual(h.ai('ムニン', 'wk_memory', { candidate_id: 'C001' }).data.facts, [{ id: 'F001', duplicate: false, closed: [] }]);
  assert.deepStrictEqual(h.owner('wk_graph').data.facts[0].source, ['M001', r]);
});

check('7h) 点検: 取りこぼし・未接続・空白・重複・矛盾・根拠切れを見つけ、直すと消える', function () {
  var h = makeWorkHarness('2026-12-20T12:00:00+09:00');
  h.ctx.wkInit();
  h.ai('ムニン', 'wk_memory', { unit_id: 'u_lms', summary: '同期の間隔は60分', facts: [{ subject: 'u_lms', predicate: '状況', topic: '試験期間', object: '休止', valid_from: '2026-12-20', valid_to: '2026-12-25' }] });
  h.ai('ムニン', 'wk_memory', { unit_id: 'u_lms', summary: '同期の間隔は60分です' });
  h.ai('フギン', 'wk_propose', { unit_id: 'u_lms', summary: '忘れられた候補' });
  h.advanceMin(60 * 24 * 10);
  var st = h.ctx.wkStorage_(), facts = h.ctx.wkReadFacts_(st);
  // 手作業の書き換えなどで壊れた場合: 重なる事実・根拠の無い事実・読めない行
  [['F002', '決まり', 'A', 'M001'], ['F003', '決まり', 'B', 'M777']].forEach(function (x) {
    facts.items.push({ id: x[0], subject: 'u_lms', subject_kind: '単位', predicate: x[1], topic: '方式', object: x[2], object_kind: '値', valid_from: '2026-12-01', valid_to: '', recorded_at: '', source: [x[3]], confidence: 1, by: '' });
  });
  facts.broken.push('- {壊れた行');
  h.ctx.wkSaveFacts_(st, facts);
  var c = h.ai('ムニン', 'wk_memory_check', {}).data;
  assert.deepStrictEqual(c.counts, { '取りこぼし': 1, '根拠切れ': 1, '未接続': 1, '矛盾': 1, '空白': 1, '重複': 1, '読めない行': 1 });
  assert.strictEqual(h.ai('フギン', 'wk_memory_check', {}).code, 'FORBIDDEN_ROLE');
  h.ai('ムニン', 'wk_fact', { subject: 'M002', predicate: '置き換える', object: 'M001', source: ['M002'] });
  h.ai('ムニン', 'wk_memory', { candidate_id: 'C001', reject: true });
  h.ai('ムニン', 'wk_fact', { op: 'close', id: 'F003', valid_to: '2026-12-01', reason: '誤り' });
  h.ai('ムニン', 'wk_fact', { subject: 'u_lms', predicate: '状況', topic: '試験期間', object: '再開', valid_from: '2026-12-25', source: ['M002'] });
  c = h.ai('ムニン', 'wk_memory_check', {}).data;
  assert.deepStrictEqual(c.counts, { '根拠切れ': 1, '読めない行': 1 }, '読めない行は消さずに残す');
});

check('7b) 記憶の候補: 各AIは候補を出すだけ、採否と書き込みはムニン、使った記録は実在する記憶だけ', function () {
  var h = makeWorkHarness('2026-12-31T12:00:00+09:00');
  h.ctx.wkInit();
  var cand = function () { return h.owner('wk_graph').data.candidates; };
  var c1 = h.ai('フギン', 'wk_propose', { unit_id: 'u_lms', summary: '改行\nと|縦線を含む候補', body: '詳細1行目\n詳細2行目 | 縦線' }).data;
  assert.strictEqual(c1.candidate_id, 'C001');
  assert.deepStrictEqual([cand()[0].summary, cand()[0].body, cand()[0].by], ['改行 と｜縦線を含む候補', '詳細1行目\n詳細2行目 | 縦線', 'フギン']);
  assert.strictEqual(h.ai('フギン', 'wk_propose', { unit_id: 'u_lms', summary: '改行 と｜縦線を含む候補' }).data.accepted, false);
  assert.strictEqual(h.ai('フギン', 'wk_memory', { candidate_id: 'C001' }).code, 'FORBIDDEN_ROLE');
  assert.strictEqual(h.owner('wk_graph').data.memories.length, 0);
  var next = h.ai('ムニン', 'wk_next', {}).data; assert.strictEqual(next.memory_candidates.length, 1);
  assert.strictEqual(h.ai('フギン', 'wk_next', {}).data.memory_candidates.length, 0);
  assert.strictEqual(h.ai('ムニン', 'wk_memory', { candidate_id: 'C001' }).data.id, 'M001');
  assert.strictEqual(cand().length, 0);
  assert.strictEqual(h.ai('ムニン', 'wk_memory', { candidate_id: 'C001' }).code, 'CANDIDATE_NOT_FOUND');
  // 番号は使い回さない。更新は元の本文を残して書き足す
  assert.strictEqual(h.ai('フギン', 'wk_propose', { unit_id: 'u_lms', summary: '更新案', body: '追記分', target_id: 'M001' }).data.candidate_id, 'C002');
  assert.strictEqual(h.ai('ムニン', 'wk_memory', { candidate_id: 'C002' }).data.id, 'M001');
  assert.strictEqual(h.owner('wk_memory_open', { id: 'M001' }).data.text, '詳細1行目\n詳細2行目 | 縦線\n\n追記分');
  h.ai('フギン', 'wk_propose', { unit_id: 'u_lms', summary: '見送り用' });
  assert.strictEqual(h.ai('ムニン', 'wk_memory', { candidate_id: 'C003', reject: true, reason: '一時的' }).data.rejected, true);
  assert.strictEqual(h.owner('wk_graph').data.memories.length, 1);
  // 報告の候補も本文ごと残る。索引に無い記憶idは数えない
  var r = h.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】候補つき報告' }).data.request.id;
  h.ai('フギン', 'wk_next', { start: true, request_id: r });
  assert.strictEqual(h.ai('フギン', 'wk_recall', { request_id: r, ids: ['M001'] }).data.memories[0].id, 'M001');
  assert.strictEqual(h.ai('フギン', 'wk_recall', { request_id: r, ids: ['M999'] }).code, 'MEMORY_NOT_FOUND');
  assert.strictEqual(h.ai('フギン', 'wk_recall', { ids: ['M001'], peek: true }).code, 'REQUEST_NOT_FOUND');
  var rep = h.ai('フギン', 'wk_report', { request_id: r, result: '結果', used_memory_ids: ['M001', 'M999'], memory_candidates: ['文字列の候補', { summary: '表形式の候補', body: '中身' }] }).data;
  assert.deepStrictEqual(rep.unknown_memory_ids, ['M999']);
  assert.strictEqual(h.rows('記憶使用').length, 1);
  assert.deepStrictEqual(cand().map(function (c) { return c.summary; }), ['文字列の候補', '表形式の候補']);
  // 個人情報は候補の段階で全体停止し、保存しない
  assert.strictEqual(h.ai('フギン', 'wk_propose', { unit_id: 'u_lms', summary: '連絡先', body: 'leak@example.test' }).stopped, true);
  assert.strictEqual(JSON.stringify(cand()).indexOf('leak@') < 0, true);
});

check('8) 進捗ファイルが状態変更ごとに更新', function () {
  var h8 = makeWorkHarness('2026-12-31T09:00:00+09:00');
  h8.ctx.wkInit();
  var sub = h8.owner('wk_submit', { unit_id: 'u_board', body: '【架空】進捗更新テスト' });
  assert.ok(h8.progressContent('u_board').indexOf('現在の状態: 振り分け待ち') >= 0);
  h8.advanceMin(5);
  h8.ai('ムニン', 'wk_route', { request_id: sub.data.request.id, assignee: 'フギン' });
  assert.ok(h8.progressContent('u_board').indexOf('現在の状態: 作業中') >= 0);
  h8.ai('フギン', 'wk_next', { request_id: sub.data.request.id, start: true });
  h8.advanceMin(5);
  h8.ai('フギン', 'wk_report', { request_id: sub.data.request.id, result: '【架空】完了報告' });
  assert.ok(h8.progressContent('u_board').indexOf('現在の状態: 確認中') >= 0);
  h8.advanceMin(5);
  h8.ai('フギン', 'wk_verify', { request_id: sub.data.request.id, pass: true });
  var md4 = h8.progressContent('u_board');
  assert.ok(md4.indexOf('現在の状態: 完了') >= 0);
  assert.ok(md4.indexOf('更新時刻: 2026-12-31T09:15:00+09:00') >= 0);
});

// ------------------------------------------------------------
// 第1回・第2回レビュー必須防御試験（防御を外したら必ず落ちる）
// ------------------------------------------------------------
check('防御A) 台帳「状態」直接書換による無承認受領の遮断＋種類・依頼id・期限・根拠3行の個別改ざん検知', function () {
  // (1) 台帳の「状態」を wk_decide なしで直接「承認済み」へ改ざん → UNVERIFIED_APPROVAL で拒否
  var ha = makeWorkHarness('2026-12-31T10:00:00+09:00');
  ha.ctx.wkInit();
  var s0 = ha.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】直接書換試験' });
  var g0 = ha.ai('フギン', 'wk_gate', {
    request_id: s0.data.request.id, kind: 'deploy', target: 't0',
    what_changes: 'c0', audit_result: 'a0', rollback: 'r0', content: 'p0'
  });
  var apSh0 = ha.getSpreadsheet().getSheetByName('承認');
  apSh0._rows.find(function (r) { return r[0] === g0.data.approval_id; })[8] = '承認済み';
  assert.strictEqual(ha.ai('フギン', 'wk_claim', { approval_id: g0.data.approval_id, content: 'p0' }).code, 'UNVERIFIED_APPROVAL');

  // (2) 種類・依頼id・対象・何が変わるか・監査結果・戻し方・期限を1列ずつ改ざん → すべて HASH_MISMATCH（または FORBIDDEN_KIND）で拒否
  var tamperCols = [
    { col: 1, val: 'REQ-TAMPERED', name: '依頼id', want: 'HASH_MISMATCH' },
    { col: 2, val: 'delete', name: '種類', want: 'FORBIDDEN_KIND' },
    { col: 3, val: '改ざん対象', name: '対象', want: 'HASH_MISMATCH' },
    { col: 4, val: '改ざん変更点', name: '何が変わるか', want: 'HASH_MISMATCH' },
    { col: 5, val: '改ざん監査', name: '監査結果', want: 'HASH_MISMATCH' },
    { col: 6, val: '改ざん戻し方', name: '戻し方', want: 'HASH_MISMATCH' },
    { col: 9, val: '2027-01-10T10:00:00+09:00', name: '期限', want: 'HASH_MISMATCH' }
  ];
  tamperCols.forEach(function (tc) {
    var ht = makeWorkHarness('2026-12-31T10:00:00+09:00');
    ht.ctx.wkInit();
    var st = ht.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】列改ざん:' + tc.name });
    var gt = ht.ai('フギン', 'wk_gate', {
      request_id: st.data.request.id, kind: 'deploy', target: 't',
      what_changes: 'c', audit_result: 'a', rollback: 'r', content: 'p'
    });
    assert.strictEqual(ht.owner('wk_decide', { approval_id: gt.data.approval_id, decision: 'approve', hash: gt.data.hash }).ok, true);
    var sh = ht.getSpreadsheet().getSheetByName('承認');
    sh._rows.find(function (r) { return r[0] === gt.data.approval_id; })[tc.col] = tc.val;
    var res = ht.ai('フギン', 'wk_claim', { approval_id: gt.data.approval_id, content: 'p' });
    assert.strictEqual(res.code, tc.want, tc.name + ' 改ざんは ' + tc.want + ' になるべき (実際: ' + res.code + ')');
  });

  // (3) send→deploy へ種類を昇格改ざんしても HASH_MISMATCH で拒否
  var hKind = makeWorkHarness('2026-12-31T10:00:00+09:00');
  hKind.ctx.wkInit();
  var sk = hKind.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】種類昇格改ざん' });
  var gk = hKind.ai('フギン', 'wk_gate', {
    request_id: sk.data.request.id, kind: 'send', target: 't',
    what_changes: 'c', audit_result: 'a', rollback: 'r', content: 'p'
  });
  assert.strictEqual(hKind.owner('wk_decide', { approval_id: gk.data.approval_id, decision: 'approve', hash: gk.data.hash }).ok, true);
  hKind.getSpreadsheet().getSheetByName('承認')._rows.find(function (r) { return r[0] === gk.data.approval_id; })[2] = 'deploy';
  assert.strictEqual(hKind.ai('フギン', 'wk_claim', { approval_id: gk.data.approval_id, content: 'p' }).code, 'HASH_MISMATCH');
});

check('防御B) PII精度改善（taro20010405/090-2012-1201/080-2005-0101・used_memory_ids・wk_memory.field・誤検知3件修正）', function () {
  var hp = makeWorkHarness('2026-12-31T10:00:00+09:00');
  hp.ctx.wkInit();

  var mustDetect = [
    'taro20010405@example.com',
    '090-2012-1201',
    '080-2005-0101',
    '０９０－１２３４－５６７８',
    '090 1234 5678',
    '+81-90-1234-5678',
    '渋谷区神南1-2-3',
    '東京都渋谷区神南1-2-3',
    '氏名 山田太郎',
    '学籍番号 S20260001',
    'Co-Authored-By: Real User <real.user@example.com>'
  ];
  mustDetect.forEach(function (txt) {
    assert.ok(hp.ctx.wkDetectPii_(txt), 'PII検知漏れ: ' + txt);
  });

  var mustAllow = [
    '株式市場は10-20%下落',
    '住所 の検査を追加',
    '東京都渋谷区の天気',
    'Co-Authored-By: Claude Opus 4 <noreply@anthropic.com>',
    'ファイル backup_20261231_093000.json を確認',
    '連絡先: なし / 氏名: なし / 住所: 未設定'
  ];
  mustAllow.forEach(function (txt) {
    assert.strictEqual(hp.ctx.wkDetectPii_(txt), '', 'PII誤検知: ' + txt);
  });

  // used_memory_ids にメール混入 → 全体停止し進捗ファイルにメールが残らない
  var r1 = hp.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】used_memory_ids試験' });
  hp.ai('フギン', 'wk_next', { request_id: r1.data.request.id, start: true });
  var repLeak = hp.ai('フギン', 'wk_report', {
    request_id: r1.data.request.id, result: '正常', used_memory_ids: ['leak@example.test']
  });
  assert.strictEqual(repLeak.code, 'PII_DETECTED');
  assert.strictEqual(hp.progressContent('u_lms').indexOf('leak@example.test'), -1);
  hp.owner('wk_resume', { scope: 'global' });

  // wk_memory の field に PII → 全体停止
  var memFieldPii = hp.ai('ムニン', 'wk_memory', {
    unit_id: 'u_lms', field: '090-2012-1201', summary: '正常要約', body: '正常本文'
  });
  assert.strictEqual(memFieldPii.code, 'PII_DETECTED');
});

check('防御C) 期限切れカードの復帰経路（本人再作業戻し＋AI再発行）', function () {
  var he = makeWorkHarness('2026-12-31T10:00:00+09:00');
  he.ctx.wkInit();
  // (1) 本人 wk_assign(reopen_expired: true) で期限切れ依頼を振り分け待ちへ戻せる
  var s1 = he.owner('wk_submit', { unit_id: 'u_work_layer', body: '【架空】期限切れ復帰1' });
  he.ai('ムニン', 'wk_route', { request_id: s1.data.request.id, assignee: 'フギン' });
  var g1 = he.ai('フギン', 'wk_gate', {
    request_id: s1.data.request.id, kind: 'deploy', target: 't1',
    what_changes: 'c1', audit_result: 'a1', rollback: 'r1', content: 'v1'
  });
  he.advanceMin(25 * 60);
  var reopened = he.owner('wk_assign', { request_id: s1.data.request.id, reopen_expired: true });
  assert.strictEqual(reopened.ok, true);
  assert.strictEqual(reopened.data.status, '振り分け待ち');
  assert.strictEqual(reopened.data.assignee, 'ムニン');

  // (2) AI wk_gate で期限切れから直接再発行できる
  var s2 = he.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】期限切れ再発行2' });
  var g2 = he.ai('フギン', 'wk_gate', {
    request_id: s2.data.request.id, kind: 'deploy', target: 't2',
    what_changes: 'c2', audit_result: 'a2', rollback: 'r2', content: 'v2'
  });
  he.advanceMin(25 * 60);
  var g2Re = he.ai('フギン', 'wk_gate', {
    request_id: s2.data.request.id, kind: 'deploy', target: 't2-new',
    what_changes: 'c2-new', audit_result: 'a2', rollback: 'r2', content: 'v2-new'
  });
  assert.strictEqual(g2Re.ok, true);
  assert.strictEqual(g2Re.data.reissued, true);
  assert.notStrictEqual(g2Re.data.approval_id, g2.data.approval_id);
});

check('防御D) シート1000行上限自動拡張＋例外時finally flush順＋ロック失敗', function () {
  // maxRows を小さく設定して上限超過書き込み＋wk_claim での不整合なしを確認
  var hm = makeWorkHarness('2026-12-31T10:00:00+09:00', { initialMaxRows: 3 });
  hm.ctx.wkInit();
  assert.ok(hm.insertRowsCalls.length > 0, '上限超過時に insertRowsAfter が呼ばれること');

  // 出来事シートの残行が0の状態で wk_claim しても事前拡張で成功する
  var sm = hm.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】上限境界claim' });
  var gm = hm.ai('フギン', 'wk_gate', {
    request_id: sm.data.request.id, kind: 'deploy', target: 'tm',
    what_changes: 'cm', audit_result: 'am', rollback: 'rm', content: 'pm'
  });
  assert.strictEqual(hm.owner('wk_decide', { approval_id: gm.data.approval_id, decision: 'approve', hash: gm.data.hash }).ok, true);
  var evSh = hm.getSpreadsheet().getSheetByName('出来事');
  evSh._setMaxRows(evSh.getLastRow()); // ちょうど満杯にする
  var claimOk = hm.ai('フギン', 'wk_claim', { approval_id: gm.data.approval_id, content: 'pm' });
  assert.strictEqual(claimOk.ok, true);
  assert.strictEqual(claimOk.data.claimed, true);

  // 例外スロー時（期限切れエラー）でも finally で flush() → unlock の順で呼ばれる
  var sEx = hm.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】例外flush試験' });
  var gEx = hm.ai('フギン', 'wk_gate', {
    request_id: sEx.data.request.id, kind: 'deploy', target: 'tx',
    what_changes: 'cx', audit_result: 'ax', rollback: 'rx', content: 'px'
  });
  hm.advanceMin(25 * 60);
  hm.lockEvents.length = 0;
  var exRes = hm.owner('wk_decide', { approval_id: gEx.data.approval_id, decision: 'approve', hash: gEx.data.hash });
  assert.strictEqual(exRes.code, 'EXPIRED');
  assert.deepStrictEqual(hm.lockEvents, ['lock', 'flush', 'unlock']);

  // ロック競合時は LOCK_BUSY
  hm.ctx.__lockBusy = true;
  assert.strictEqual(hm.owner('wk_submit', { unit_id: 'u_lms', body: 'ロック失敗' }).code, 'LOCK_BUSY');
  hm.ctx.__lockBusy = false;
});

check('防御E) 状態・担当者ガード、数式無害化、引数なし鍵発行、通知済み掃除', function () {
  var hs = makeWorkHarness('2026-12-31T10:00:00+09:00');
  delete hs.g.props['WORK_KEY_GROK'];
  assert.strictEqual(hs.ctx.wkSetupAiKeyGrok().prop, 'WORK_KEY_GROK');
  hs.ctx.wkInit();

  var fRes = hs.owner('wk_submit', { unit_id: 'u_lms', body: '=IMPORTXML("https://x.test","//a")', next_step: '進捗100%' });
  assert.strictEqual(fRes.data.request.body, "'=IMPORTXML(\"https://x.test\",\"//a\")");
  assert.strictEqual(fRes.data.request.next_step, '進捗100%');

  var sub = hs.owner('wk_submit', { unit_id: 'u_work_layer', body: '【架空】状態遷移ガード' });
  hs.ai('ムニン', 'wk_route', { request_id: sub.data.request.id, assignee: 'Claude' });
  var g = hs.ai('Claude', 'wk_gate', {
    request_id: sub.data.request.id, kind: 'send', target: 't',
    what_changes: 'c', audit_result: 'a', rollback: 'r'
  });
  assert.strictEqual(g.data.has_content, false);
  // 承認待ち中に report / verify / route 不可
  assert.strictEqual(hs.ai('Claude', 'wk_report', { request_id: sub.data.request.id, result: 'NG' }).code, 'INVALID_STATE');
  assert.strictEqual(hs.ai('フギン', 'wk_verify', { request_id: sub.data.request.id, pass: true }).code, 'INVALID_STATE');
  assert.strictEqual(hs.ai('ムニン', 'wk_route', { request_id: sub.data.request.id, assignee: 'フギン' }).code, 'INVALID_STATE');
  // 却下済み後も不可
  assert.strictEqual(hs.owner('wk_decide', { approval_id: g.data.approval_id, decision: 'reject', hash: g.data.hash }).ok, true);
  assert.strictEqual(hs.ai('Claude', 'wk_report', { request_id: sub.data.request.id, result: 'NG' }).code, 'INVALID_STATE');
});

check('防御F) content非文字列拒否（[object Object]改変すり抜け防止）', function () {
  var h = makeWorkHarness('2026-12-31T10:00:00+09:00');
  h.ctx.wkInit();
  var sub = h.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】型検査テスト' });
  var rid = sub.data.request.id;

  // wk_gate にオブジェクト・配列・数値を渡すと INVALID_CONTENT_TYPE
  assert.strictEqual(h.ai('フギン', 'wk_gate', {
    request_id: rid, kind: 'deploy', target: 'obj-test',
    what_changes: 'c', audit_result: 'a', rollback: 'r', content: { ver: 1 }
  }).code, 'INVALID_CONTENT_TYPE');
  assert.strictEqual(h.ai('フギン', 'wk_gate', {
    request_id: rid, kind: 'send', target: 'arr-test',
    what_changes: 'c', audit_result: 'a', rollback: 'r', payload: ['a', 'b']
  }).code, 'INVALID_CONTENT_TYPE');
  assert.strictEqual(h.ai('フギン', 'wk_gate', {
    request_id: rid, kind: 'deploy', target: 'num-test',
    what_changes: 'c', audit_result: 'a', rollback: 'r', content: 12345
  }).code, 'INVALID_CONTENT_TYPE');

  // オブジェクト内に PII がある場合は全体停止まで到達する
  var piiObj = h.ai('フギン', 'wk_gate', {
    request_id: rid, kind: 'deploy', target: 'pii-obj',
    what_changes: 'c', audit_result: 'a', rollback: 'r', content: { email: 'leak@example.com' }
  });
  assert.strictEqual(piiObj.code, 'PII_DETECTED');
  assert.strictEqual(h.owner('wk_resume', { scope: 'global' }).ok, true);

  // 正常な文字列 content で発行・承認後、wk_claim に別オブジェクトを渡しても INVALID_CONTENT_TYPE で拒否
  var gOk = h.ai('フギン', 'wk_gate', {
    request_id: rid, kind: 'deploy', target: 'str-ok',
    what_changes: 'c', audit_result: 'a', rollback: 'r', content: 'valid-string-v1'
  });
  assert.strictEqual(gOk.ok, true);
  assert.strictEqual(h.owner('wk_decide', {
    approval_id: gOk.data.approval_id, decision: 'approve', hash: gOk.data.hash
  }).ok, true);
  assert.strictEqual(h.ai('フギン', 'wk_claim', {
    approval_id: gOk.data.approval_id, content: { ver: 2 }
  }).code, 'INVALID_CONTENT_TYPE');
  // 元の正当文字列なら受領可能
  assert.strictEqual(h.ai('フギン', 'wk_claim', {
    approval_id: gOk.data.approval_id, content: 'valid-string-v1'
  }).ok, true);
});

check('防御G) ID欄PII検査（wk_memory id/request_id）と出来事伏せ字（wk_missing meeting_id等）', function () {
  var h = makeWorkHarness('2026-12-31T10:00:00+09:00');
  h.ctx.wkInit();

  // 1) wk_memory の id にメールアドレス → 全体停止＆ファイル未作成＆出来事に生メールなし
  var leakEmail = 'memleak@example.com';
  var m1 = h.ai('ムニン', 'wk_memory', {
    id: leakEmail, unit_id: 'u_lms', summary: '正常要約', body: '正常本文'
  });
  assert.strictEqual(m1.code, 'PII_DETECTED');
  var memFolder = h.ctx.DriveApp.getFolderById(h.g.props['WORK_MEMORY_FOLDER_ID']);
  assert.strictEqual(memFolder.getFilesByName(leakEmail + '.md').hasNext(), false);
  var evs1 = h.rows('出来事');
  assert.ok(evs1.every(function (e) { return JSON.stringify(e).indexOf(leakEmail) < 0; }), '出来事に生メールを残さないこと');
  assert.strictEqual(h.owner('wk_resume', { scope: 'global' }).ok, true);

  // 2) wk_memory の request_id に電話番号 → 全体停止＆出来事に生電話なし
  var leakPhone = '090-1234-5678';
  var m2 = h.ai('ムニン', 'wk_memory', {
    unit_id: 'u_lms', request_id: leakPhone, summary: '正常要約', body: '正常本文'
  });
  assert.strictEqual(m2.code, 'PII_DETECTED');
  var evs2 = h.rows('出来事');
  assert.ok(evs2.every(function (e) { return JSON.stringify(e).indexOf(leakPhone) < 0; }), '出来事に生電話番号を残さないこと');
  assert.strictEqual(h.owner('wk_resume', { scope: 'global' }).ok, true);

  // 3) wk_memory の非PII不正id（パストラバーサル等）→ INVALID_MEMORY_ID
  var mBad = h.ai('ムニン', 'wk_memory', {
    id: '../escape', unit_id: 'u_lms', summary: '正常要約', body: '正常本文'
  });
  assert.strictEqual(mBad.code, 'INVALID_MEMORY_ID');

  // 4) wk_missing の meeting_id に電話番号 → 全体停止＆出来事に伏せ字のみ・生値なし
  var leakMtg = '080-9876-5432';
  var ms = h.ai('フギン', 'wk_missing', { unit_id: 'u_meeting', meeting_id: leakMtg, reason: '欠損' });
  assert.strictEqual(ms.code, 'PII_DETECTED');
  var evs3 = h.rows('出来事');
  var lastEv = evs3[evs3.length - 1];
  assert.strictEqual(lastEv['依頼id'], '[REDACTED]');
  assert.ok(evs3.every(function (e) { return JSON.stringify(e).indexOf(leakMtg) < 0; }), '出来事にmeeting_id生値を残さないこと');
  assert.ok(String(lastEv['何を']).indexOf('電話番号') >= 0);
});

check('防御H) PII判定の後退防止（新規3住所検知・2日付文字列許可）', function () {
  var h = makeWorkHarness('2026-12-31T10:00:00+09:00');
  h.ctx.wkInit();
  [
    '住所は横浜市中区本町1-2-3です',
    'さいたま市浦和区高砂3-1-4',
    'つくば市天王台1-1-1'
  ].forEach(function (s) {
    assert.ok(h.ctx.wkDetectPii_(s), '住所を検知するべき: ' + s);
  });
  [
    '2026-01-05 120件を処理',
    'log-2026-01-02-1030.txt'
  ].forEach(function (s) {
    assert.strictEqual(h.ctx.wkDetectPii_(s), '', '誤検知してはいけない: ' + s);
  });
});

check('防御I) 本人確認待ち完了・無効カード復帰・記憶id原子検証と重複防止', function () {
  var h = makeWorkHarness('2026-12-31T10:00:00+09:00');
  h.ctx.wkInit();

  // 1) wk_verify(needs_owner:true) → あなた待ち → wk_done({request_id}) で完了
  var sub1 = h.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】本人確認待ち完了テスト' });
  var r1 = sub1.data.request.id;
  h.ai('フギン', 'wk_next', { start: true, request_id: r1 });
  h.ai('ムニン', 'wk_memory', { unit_id: 'u_lms', summary: '架空の記憶' }); // M001
  // 途中書き込み防止テスト: 2件目の記憶idが不正なら1件目も書かれない
  var badRep = h.ai('フギン', 'wk_report', { request_id: r1, result: '報告', used_memory_ids: ['M001', 'bad/id'] });
  assert.strictEqual(badRep.code, 'INVALID_MEMORY_ID');
  assert.strictEqual(h.rows('記憶使用').length, 0, '不正id混入時に途中書き込みしないこと');

  // 同一呼出内の重複 ['M001', 'M001'] は1件のみ記録
  var okRep1 = h.ai('フギン', 'wk_report', { request_id: r1, result: '報告1', used_memory_ids: ['M001', 'M001'] });
  assert.strictEqual(okRep1.ok, true);
  assert.strictEqual(h.rows('記憶使用').length, 1);

  // 不合格→再開始→同日再報告でも同じ (日付,AI,M001,r1) は二重記録しない
  assert.strictEqual(h.ai('フギン', 'wk_verify', { request_id: r1, pass: false, reason: 'やり直し' }).ok, true);
  h.ai('フギン', 'wk_next', { start: true, request_id: r1 });
  var okRep2 = h.ai('フギン', 'wk_report', { request_id: r1, result: '報告2', used_memory_ids: ['M001'] });
  assert.strictEqual(okRep2.ok, true);
  assert.strictEqual(h.rows('記憶使用').length, 1, '同日再報告で記憶使用が二重記録されないこと');

  var vNeed = h.ai('フギン', 'wk_verify', { request_id: r1, pass: true, needs_owner: true, next_step: '出力を確認してください' });
  assert.strictEqual(vNeed.data.status, 'あなた待ち');
  var doneRes = h.owner('wk_done', { request_id: r1 });
  assert.strictEqual(doneRes.ok, true);
  assert.strictEqual(doneRes.data.status, '完了');

  // 2) needs_owner:true のあなた待ちを wk_assign(reopen:true) で再作業へ戻す経路も確認
  var sub1b = h.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】本人確認待ち戻しテスト' });
  var r1b = sub1b.data.request.id;
  h.ai('フギン', 'wk_next', { start: true, request_id: r1b });
  h.ai('フギン', 'wk_report', { request_id: r1b, result: '完了報告' });
  h.ai('フギン', 'wk_verify', { request_id: r1b, pass: true, needs_owner: true });
  var reopenNeed = h.owner('wk_assign', { request_id: r1b, reopen: true });
  assert.strictEqual(reopenNeed.ok, true);
  assert.strictEqual(reopenNeed.data.status, '作業中');

  // 3) 承認前に台帳改ざん→wk_decideで「無効」→本人戻し(wk_assign)とAI再発行(wk_gate)の両方を確認
  var subInvA = h.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】無効カード本人戻し' });
  var gInvA = h.ai('フギン', 'wk_gate', {
    request_id: subInvA.data.request.id, kind: 'deploy', target: 'inv-a',
    what_changes: 'c', audit_result: 'a', rollback: 'r', content: 'v1'
  });
  var shA = h.ss().getSheetByName('承認');
  var idxA = shA._rows.findIndex(function (row) { return row[0] === gInvA.data.approval_id; });
  shA._rows[idxA][3] = 'tampered-target'; // 承認前に台帳改ざん
  assert.strictEqual(h.owner('wk_decide', {
    approval_id: gInvA.data.approval_id, decision: 'approve', hash: gInvA.data.hash
  }).code, 'HASH_MISMATCH');
  assert.strictEqual(shA._rows[idxA][8], '無効');
  var recOwner = h.owner('wk_assign', { request_id: subInvA.data.request.id, reopen: true });
  assert.strictEqual(recOwner.ok, true);
  assert.strictEqual(recOwner.data.status, '作業中');

  var subInvB = h.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】無効カードAI再発行' });
  var gInvB = h.ai('フギン', 'wk_gate', {
    request_id: subInvB.data.request.id, kind: 'deploy', target: 'inv-b',
    what_changes: 'c', audit_result: 'a', rollback: 'r', content: 'v1'
  });
  var idxB = shA._rows.findIndex(function (row) { return row[0] === gInvB.data.approval_id; });
  shA._rows[idxB][3] = 'tampered-target-b';
  assert.strictEqual(h.owner('wk_decide', {
    approval_id: gInvB.data.approval_id, decision: 'approve', hash: gInvB.data.hash
  }).code, 'HASH_MISMATCH');
  assert.strictEqual(shA._rows[idxB][8], '無効');
  var gReissue = h.ai('フギン', 'wk_gate', {
    request_id: subInvB.data.request.id, kind: 'deploy', target: 'inv-b-v2',
    what_changes: 'c2', audit_result: 'a2', rollback: 'r2', content: 'v2'
  });
  assert.strictEqual(gReissue.ok, true);
  assert.strictEqual(gReissue.data.reissued, true);
});

check('防御J) 受領時（未承認・期限切れ・全体停止・単位停止）と発行・報告時の全体停止ガード', function () {
  var h = makeWorkHarness('2026-12-31T10:00:00+09:00');
  h.ctx.wkInit();
  var sub = h.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】受領・停止ガード確認' });
  var rid = sub.data.request.id;
  h.ai('フギン', 'wk_next', { start: true, request_id: rid });

  // 全体停止中は wk_report / wk_gate が GLOBAL_STOPPED
  assert.strictEqual(h.owner('wk_stop', { scope: 'global', reason: '検査停止' }).ok, true);
  assert.strictEqual(h.ai('フギン', 'wk_report', { request_id: rid, result: 'x' }).code, 'GLOBAL_STOPPED');
  assert.strictEqual(h.ai('フギン', 'wk_gate', {
    request_id: rid, kind: 'deploy', target: 't', what_changes: 'c', audit_result: 'a', rollback: 'r', content: 'p'
  }).code, 'GLOBAL_STOPPED');
  assert.strictEqual(h.owner('wk_resume', { scope: 'global' }).ok, true);

  // 未承認（待ち）カードは wk_claim で NOT_APPROVED
  var g1 = h.ai('フギン', 'wk_gate', {
    request_id: rid, kind: 'deploy', target: 't1', what_changes: 'c', audit_result: 'a', rollback: 'r', content: 'p1'
  });
  assert.strictEqual(h.ai('フギン', 'wk_claim', { approval_id: g1.data.approval_id, content: 'p1' }).code, 'NOT_APPROVED');

  // 承認後、全体停止中は wk_claim で GLOBAL_STOPPED（全体停止は一時停止のため再開後まで有効）
  assert.strictEqual(h.owner('wk_decide', { approval_id: g1.data.approval_id, decision: 'approve', hash: g1.data.hash }).ok, true);
  assert.strictEqual(h.owner('wk_stop', { scope: 'global', reason: '受領時全体停止' }).ok, true);
  var clGlobal = h.ai('フギン', 'wk_claim', { approval_id: g1.data.approval_id, content: 'p1' });
  assert.strictEqual(clGlobal.code, 'GLOBAL_STOPPED');
  assert.strictEqual(h.owner('wk_resume', { scope: 'global' }).ok, true);

  // 多層防御: 単位シートが直接「停止」状態のときは wk_claim で UNIT_STOPPED
  var unitSh = h.ss().getSheetByName('単位');
  var uRowIdx = h.rows('単位').filter(function (u) { return u.id === 'u_lms'; })[0]._row;
  unitSh.getRange(uRowIdx, 5, 1, 1).setValues([['停止']]);
  var clUnit = h.ai('フギン', 'wk_claim', { approval_id: g1.data.approval_id, content: 'p1' });
  assert.strictEqual(clUnit.code, 'UNIT_STOPPED');
  unitSh.getRange(uRowIdx, 5, 1, 1).setValues([['稼働']]);

  // 承認後に25時間経過したら wk_claim で EXPIRED
  h.advanceMin(25 * 60);
  var clExp = h.ai('フギン', 'wk_claim', { approval_id: g1.data.approval_id, content: 'p1' });
  assert.strictEqual(clExp.code, 'EXPIRED');

  // 単位停止API（wk_stop unit）では旧承認カード自体が「無効」化され、再開後も受領できない
  var sub2 = h.owner('wk_submit', { unit_id: 'u_materials', body: '【架空】単位停止で旧カード無効化' });
  var g2 = h.ai('フギン', 'wk_gate', {
    request_id: sub2.data.request.id, kind: 'deploy', target: 't2',
    what_changes: 'c', audit_result: 'a', rollback: 'r', content: 'p2'
  });
  assert.strictEqual(h.owner('wk_decide', { approval_id: g2.data.approval_id, decision: 'approve', hash: g2.data.hash }).ok, true);
  assert.strictEqual(h.owner('wk_stop', { scope: 'unit', unit_id: 'u_materials', reason: '受領時単位停止' }).ok, true);
  assert.strictEqual(h.ai('フギン', 'wk_claim', { approval_id: g2.data.approval_id, content: 'p2' }).code, 'NOT_APPROVED');
  assert.strictEqual(h.owner('wk_resume', { scope: 'unit', unit_id: 'u_materials' }).ok, true);
  assert.strictEqual(h.ai('フギン', 'wk_claim', { approval_id: g2.data.approval_id, content: 'p2' }).code, 'NOT_APPROVED');
});

check('防御K) 日付直後の電話番号検知・誤停止3文通過・使用済み/過去期限切れカードの判定', function () {
  var h = makeWorkHarness('2026-12-31T10:00:00+09:00');
  h.ctx.wkInit();

  // 1) 日付直後の電話番号を見逃さない
  [
    '2026-01-05 090-1234-5678 に連絡',
    '2026-01-05 03-1234-5678',
    '2026/01/05 090-1234-5678',
    '2026-01-05 090 1234 5678'
  ].forEach(function (s) {
    assert.ok(h.ctx.wkDetectPii_(s), '日付直後の電話番号を検知するべき: ' + s);
  });

  // 実API経路でも全体停止し、出来事・進捗ファイル・Discordへ番号が残らない
  var subPii = h.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】日付＋電話検証' });
  var rPii = subPii.data.request.id;
  h.ai('フギン', 'wk_next', { start: true, request_id: rPii });
  var piiRep = h.ai('フギン', 'wk_report', { request_id: rPii, result: '2026-01-05 090-1234-5678 に連絡' });
  assert.strictEqual(piiRep.code, 'PII_DETECTED');
  assert.ok(h.rows('出来事').every(function (e) { return JSON.stringify(e).indexOf('090-1234-5678') < 0; }));
  assert.strictEqual(h.progressContent('u_lms').indexOf('090-1234-5678'), -1);
  assert.ok(h.discordPosts.every(function (d) { return JSON.stringify(d).indexOf('090-1234-5678') < 0; }));
  assert.strictEqual(h.owner('wk_resume', { scope: 'global' }).ok, true);

  // 2) 誤停止解消（日付ログ＋助数詞3文）を通す
  [
    '2026-01-05 120件を処理',
    'log-2026-01-02-1030.txt',
    '処理の区切りを2-3回',
    'テストの市販薬は1-2種',
    '学習区分ごとに1-3件'
  ].forEach(function (s) {
    assert.strictEqual(h.ctx.wkDetectPii_(s), '', '誤検知してはいけない: ' + s);
  });

  // 3) 使用済み承認カードが25時間経過しても expired:false かつ owner_confirm_waiting:true
  var subUsed = h.owner('wk_submit', { unit_id: 'u_materials', body: '【架空】使用済みカード後の本人確認待ち' });
  var rUsed = subUsed.data.request.id;
  var gUsed = h.ai('フギン', 'wk_gate', {
    request_id: rUsed, kind: 'deploy', target: 'used-card',
    what_changes: 'c', audit_result: 'a', rollback: 'r', content: 'v1'
  });
  assert.strictEqual(h.owner('wk_decide', { approval_id: gUsed.data.approval_id, decision: 'approve', hash: gUsed.data.hash }).ok, true);
  assert.strictEqual(h.ai('フギン', 'wk_claim', { approval_id: gUsed.data.approval_id, content: 'v1' }).ok, true);
  h.ai('フギン', 'wk_next', { start: true, request_id: rUsed });
  h.ai('フギン', 'wk_report', { request_id: rUsed, result: 'deploy実行済み' });
  h.ai('フギン', 'wk_verify', { request_id: rUsed, pass: true, needs_owner: true, next_step: '反映結果を確認してください' });
  h.advanceMin(26 * 60);
  var unitRes = h.owner('wk_unit', { unit_id: 'u_materials', request_id: rUsed });
  var reqInfo = unitRes.data.requests.filter(function (x) { return x.id === rUsed; })[0];
  assert.strictEqual(reqInfo.owner_confirm_waiting, true);
  assert.strictEqual(reqInfo.gates[0].status, '使用済み');
  assert.strictEqual(reqInfo.gates[0].expired, false, '使用済みカードは24時間経過後も期限切れにしないこと');
});

check('防御L) 画面hash照合・報告担当AI制限・検証時全体停止ガード', function () {
  var h = makeWorkHarness('2026-12-31T10:00:00+09:00');
  h.ctx.wkInit();

  // 1) 画面hash照合: 不一致・空hashで wk_decide は HASH_MISMATCH を返しカードは「待ち」のまま
  var sub1 = h.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】画面hash照合テスト' });
  var g1 = h.ai('フギン', 'wk_gate', {
    request_id: sub1.data.request.id, kind: 'deploy', target: 'hash-check',
    what_changes: 'c', audit_result: 'a', rollback: 'r', content: 'v1'
  });
  assert.strictEqual(h.owner('wk_decide', {
    approval_id: g1.data.approval_id, decision: 'approve', hash: '0'.repeat(64)
  }).code, 'HASH_MISMATCH');
  assert.strictEqual(h.owner('wk_decide', {
    approval_id: g1.data.approval_id, decision: 'approve', hash: ''
  }).code, 'HASH_MISMATCH');
  var gateRow = h.rows('承認').filter(function (x) { return x.id === g1.data.approval_id; })[0];
  assert.strictEqual(gateRow['状態'], '待ち');

  // 2) 報告できる担当AI確認: Claude担当の作業中依頼をフギン・ムニンが wk_report すると FORBIDDEN_ASSIGNEE
  var sub2 = h.owner('wk_submit', { unit_id: 'u_work_layer', body: '【架空】報告担当AI制限テスト' });
  var r2 = sub2.data.request.id;
  assert.strictEqual(h.ai('ムニン', 'wk_route', { request_id: r2, assignee: 'Claude' }).ok, true);
  assert.strictEqual(h.ai('Claude', 'wk_next', { start: true, request_id: r2 }).ok, true);
  assert.strictEqual(h.ai('フギン', 'wk_report', { request_id: r2, result: '代理報告NG' }).code, 'FORBIDDEN_ASSIGNEE');
  assert.strictEqual(h.ai('ムニン', 'wk_report', { request_id: r2, result: '代理報告NG' }).code, 'FORBIDDEN_ASSIGNEE');
  assert.strictEqual(h.ai('Claude', 'wk_report', { request_id: r2, result: '正規担当報告OK' }).ok, true);

  // 3) 検証時全体停止: 全体停止中はフギンの wk_verify を GLOBAL_STOPPED で拒否し、状態は確認中のまま
  assert.strictEqual(h.owner('wk_stop', { scope: 'global', reason: '検証時全体停止テスト' }).ok, true);
  assert.strictEqual(h.ai('フギン', 'wk_verify', { request_id: r2, pass: true }).code, 'GLOBAL_STOPPED');
  var reqRow = h.rows('依頼').filter(function (x) { return x.id === r2; })[0];
  assert.strictEqual(reqRow['状態'], '確認中');
  assert.strictEqual(h.owner('wk_resume', { scope: 'global' }).ok, true);
  assert.strictEqual(h.ai('フギン', 'wk_verify', { request_id: r2, pass: true }).ok, true);
});

check('防御M) 独立Googleログイン／セッション失効・管理API連携（未連携/連携/AI鍵拒否）・テスト通知接頭辞', function () {
  var h = makeWorkHarness('2026-12-31T10:00:00+09:00');
  h.ctx.wkInit();

  // 1) doGet 稼働応答
  var gOut = JSON.parse(h.ctx.doGet().text);
  assert.strictEqual(gOut.ok, true);
  assert.strictEqual(gOut.service, 'work-layer-api');

  // 2) Google IDトークンログイン → 96桁セッション鍵発行 → 利用 → ログアウトで即失効
  var badLogin = h.post({ action: 'login', params: { credential: 'BAD_TOKEN' } });
  assert.strictEqual(badLogin.ok, false);
  var okLogin = h.post({ action: 'login', params: { credential: 'VALID_FAKE_TOKEN' } });
  assert.strictEqual(okLogin.ok, true);
  assert.ok(/^[0-9a-f]{96}$/.test(okLogin.data.key));
  assert.strictEqual(h.post({ action: 'wk_home', key: okLogin.data.key, params: {} }).ok, true);
  assert.strictEqual(h.post({ action: 'logout', key: okLogin.data.key, params: {} }).ok, true);
  assert.strictEqual(h.post({ action: 'wk_home', key: okLogin.data.key, params: {} }).code, 'UNAUTHORIZED');

  // 3) 管理API未連携時の安全なフォールバック
  var opsUn = h.owner('wk_bridge_ops', {});
  assert.strictEqual(opsUn.ok, true);
  assert.strictEqual(opsUn.data.connected, false);
  assert.strictEqual(opsUn.data.ops, null);
  var rulesUn = h.owner('wk_bridge_rules', {});
  assert.strictEqual(rulesUn.ok, true);
  assert.strictEqual(rulesUn.data.connected, false);
  assert.deepStrictEqual(rulesUn.data.rules, []);
  assert.strictEqual(h.owner('wk_bridge_rule_decide', { id: 'rp_1', yes: true }).code, 'BRIDGE_NOT_CONFIGURED');

  // 4) AI鍵からは管理連携3アクションをすべて必ず拒否
  assert.strictEqual(h.ai('フギン', 'wk_bridge_ops', {}).code, 'FORBIDDEN_AI_KEY');
  assert.strictEqual(h.ai('ムニン', 'wk_bridge_rules', {}).code, 'FORBIDDEN_AI_KEY');
  assert.strictEqual(h.ai('フギン', 'wk_bridge_rule_decide', { id: 'rp_1', yes: true }).code, 'FORBIDDEN_AI_KEY');

  // 5) 管理API連携設定後（wkSetupBridgeKey + KANRI_API_URL）は3アクションすべて疎通
  var bk = h.ctx.wkSetupBridgeKey();
  assert.strictEqual(bk.prop, 'KANRI_BRIDGE_KEY');
  h.g.props.KANRI_API_URL = 'https://kanri.example.test/exec';
  var opsOn = h.owner('wk_bridge_ops', {});
  assert.strictEqual(opsOn.ok, true);
  assert.strictEqual(opsOn.data.connected, true);
  assert.strictEqual(opsOn.data.ops.ledger.rev, 1);
  var rulesOn = h.owner('wk_bridge_rules', {});
  assert.strictEqual(rulesOn.ok, true);
  assert.strictEqual(rulesOn.data.connected, true);
  assert.strictEqual(rulesOn.data.rules.length, 1);
  var decOn = h.owner('wk_bridge_rule_decide', { id: 'rp_1', yes: true });
  assert.strictEqual(decOn.ok, true);
  assert.strictEqual(decOn.data.id, 'rp_1');
  assert.deepStrictEqual(h.bridgeRequests.map(function (r) { return r.body.action; }), ['bridge_ops_view', 'bridge_rules', 'bridge_rule_decide']);

  // 6) WORK_DISCORD_PREFIX 設定時は Discord 通知に [テスト] 接頭辞が付く
  h.g.props.WORK_DISCORD_PREFIX = '[テスト]';
  h.discordPosts.length = 0;
  h.owner('wk_stop', { scope: 'global', reason: '接頭辞確認' });
  assert.strictEqual(h.discordPosts.length, 1);
  assert.ok(h.discordPosts[0].payload.content.indexOf('[テスト] ') === 0);
});

check('防御N) セッションハッシュ保存・不正JSON/欠落項目却下の監査記録・Discord承認/一般分離・連携鍵ローテーション/失効', function () {
  var h = makeWorkHarness('2026-12-31T10:00:00+09:00');
  h.ctx.wkInit();

  // 1) セッション鍵は平文保存されず SHA-256 ハッシュのみ保存、API応答にも一切露出しない
  var loginRes = h.post({ action: 'login', params: { credential: 'VALID_FAKE_TOKEN' } });
  assert.strictEqual(loginRes.ok, true);
  var rawSessionKey = loginRes.data.key;
  var storedSessions = String(h.g.props.WORK_SESSIONS || '');
  assert.strictEqual(storedSessions.indexOf(rawSessionKey), -1, '生セッション鍵を平文保存しないこと');
  assert.ok(storedSessions.indexOf(h.ctx.wkSha256_(rawSessionKey)) >= 0, 'SHA-256ハッシュで保存されること');
  var homeDump = JSON.stringify(h.post({ action: 'wk_home', key: rawSessionKey, params: {} }));
  var recDump = JSON.stringify(h.post({ action: 'wk_records', key: rawSessionKey, params: {} }));
  assert.strictEqual(homeDump.indexOf(rawSessionKey), -1);
  assert.strictEqual(recDump.indexOf(rawSessionKey), -1);
  assert.strictEqual(homeDump.indexOf(h.KEYS['フギン']), -1);
  // wkRevokeAllSessions で即時全失効
  assert.strictEqual(h.ctx.wkRevokeAllSessions().revoked, true);
  assert.strictEqual(h.post({ action: 'wk_home', key: rawSessionKey, params: {} }).code, 'UNAUTHORIZED');
  // 以降テスト用にオーナーセッションを再設定
  var reSessions = {};
  reSessions[h.ctx.wkSha256_(h.OWNER_KEY)] = { exp: Date.parse('2027-01-31T10:00:00+09:00'), created: '2026-12-31T10:00:00+09:00' };
  h.g.props.WORK_SESSIONS = JSON.stringify(reSessions);

  // 2) 不正JSON・配列body・非オブジェクトparams は例外を漏らさず拒否し、認証済みAI却下は出来事へ監査記録
  var badJson = JSON.parse(h.ctx.doPost({ postData: { contents: '{invalid-json' } }).text);
  assert.strictEqual(badJson.ok, false);
  assert.strictEqual(badJson.code, 'BAD_JSON');
  var arrBody = JSON.parse(h.ctx.doPost({ postData: { contents: '[]' } }).text);
  assert.strictEqual(arrBody.ok, false);
  assert.strictEqual(arrBody.code, 'BAD_REQUEST');

  var badParamsRes = h.post({ action: 'wk_gate', wkey: h.KEYS['フギン'], ai: 'フギン', params: ['not-an-object'] });
  assert.strictEqual(badParamsRes.code, 'INVALID_PARAMS');
  var evsAfterBadParams = h.rows('出来事');
  assert.ok(evsAfterBadParams.some(function (e) { return e['誰が'] === 'フギン' && e['何を'] === '拒否(wk_gate / INVALID_PARAMS)'; }), '非オブジェクトparams却下が出来事に記録されること');

  var sub = h.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】入力検証・監査記録テスト' });
  var rid = sub.data.request.id;
  var incRes = h.ai('フギン', 'wk_gate', { request_id: rid, kind: 'deploy', target: '', what_changes: 'c', audit_result: 'a', rollback: '' });
  assert.strictEqual(incRes.code, 'INCOMPLETE_CARD');
  assert.strictEqual(h.rows('承認').length, 0, '欠落項目で承認カードが書かれないこと');
  var evsAfterInc = h.rows('出来事');
  assert.ok(evsAfterInc.some(function (e) { return e['誰が'] === 'フギン' && e['依頼id'] === rid && e['何を'] === '拒否(wk_gate / INCOMPLETE_CARD)'; }), '欠落項目却下が出来事に記録されること');

  // AI鍵による本人操作試行も出来事へ監査記録
  var forbRes = h.ai('フギン', 'wk_decide', { approval_id: 'APR-DUMMY', decision: 'approve', hash: '0'.repeat(64) });
  assert.strictEqual(forbRes.code, 'FORBIDDEN_AI_KEY');
  assert.ok(h.rows('出来事').some(function (e) { return e['誰が'] === 'フギン' && e['何を'] === '拒否(wk_decide / FORBIDDEN_AI_KEY)'; }));

  // 3) Discord Webhook の承認通知と一般通知を宛先分離＋未設定時フォールバック
  var APPROVAL_URL = 'https://discord.example.test/webhook/approval-only';
  var GENERAL_URL = 'https://discord.example.test/webhook/general-only';
  h.g.props.DISCORD_WEBHOOK_WORK_APPROVAL = APPROVAL_URL;
  h.g.props.DISCORD_WEBHOOK_WORK_GENERAL = GENERAL_URL;
  h.discordPosts.length = 0;

  // wk_gate（承認待ち）は承認通知先へ
  var gAppr = h.ai('フギン', 'wk_gate', {
    request_id: rid, kind: 'deploy', target: 'channel-split',
    what_changes: 'c', audit_result: 'a', rollback: 'r', content: 'v1'
  });
  assert.strictEqual(gAppr.ok, true);
  assert.strictEqual(h.discordPosts.length, 1);
  assert.strictEqual(h.discordPosts[0].url, APPROVAL_URL);

  // wk_verify(needs_owner:true)（あなた待ち）も承認通知先へ
  var sub2 = h.owner('wk_submit', { unit_id: 'u_materials', body: '【架空】あなた待ち通知分離' });
  h.ai('フギン', 'wk_next', { start: true, request_id: sub2.data.request.id });
  h.ai('フギン', 'wk_report', { request_id: sub2.data.request.id, result: '完了' });
  h.discordPosts.length = 0;
  assert.strictEqual(h.ai('フギン', 'wk_verify', { request_id: sub2.data.request.id, pass: true, needs_owner: true }).ok, true);
  assert.strictEqual(h.discordPosts.length, 1);
  assert.strictEqual(h.discordPosts[0].url, APPROVAL_URL);

  // wk_stop（全体停止）は一般通知先へ
  h.discordPosts.length = 0;
  assert.strictEqual(h.owner('wk_stop', { scope: 'global', reason: '一般通知確認' }).ok, true);
  assert.strictEqual(h.discordPosts.length, 1);
  assert.strictEqual(h.discordPosts[0].url, GENERAL_URL);
  assert.strictEqual(h.owner('wk_resume', { scope: 'global' }).ok, true);

  // 承認専用URL未設定時は一般通知先へフォールバック
  delete h.g.props.DISCORD_WEBHOOK_WORK_APPROVAL;
  h.discordPosts.length = 0;
  var sub3 = h.owner('wk_submit', { unit_id: 'u_textbook', body: '【架空】フォールバック確認' });
  h.ai('フギン', 'wk_gate', {
    request_id: sub3.data.request.id, kind: 'send', target: 'fb-test',
    what_changes: 'c', audit_result: 'a', rollback: 'r'
  });
  assert.strictEqual(h.discordPosts.length, 1);
  assert.strictEqual(h.discordPosts[0].url, GENERAL_URL);

  // 4) 連携鍵のローテーション＆失効ヘルパ
  h.ctx.wkSetupBridgeKey();
  var k1 = h.g.props.KANRI_BRIDGE_KEY;
  var rot = h.ctx.wkRotateBridgeKey();
  assert.strictEqual(rot.rotated, true);
  assert.notStrictEqual(h.g.props.KANRI_BRIDGE_KEY, k1);
  h.g.props.KANRI_API_URL = 'https://kanri.example.test/exec';
  assert.strictEqual(h.owner('wk_bridge_ops', {}).data.connected, true);
  assert.strictEqual(h.ctx.wkRevokeBridgeKey().revoked, true);
  assert.strictEqual(h.owner('wk_bridge_ops', {}).data.connected, false);
});

check('防御O) 削除・送信・購入の承認後改ざん検査（表示時 wk_home/wk_unit＋完了時 wk_done＋approval_id省略回避阻止）', function () {
  var h = makeWorkHarness('2026-12-31T10:00:00+09:00');
  h.ctx.wkInit();

  // 1) delete / send / purchase の全3種で承認後にカード項目または依頼本文を改ざん→表示時 tampered:true、完了時拒否＆無効化
  var kinds = [
    { kind: 'delete', unit: 'u_lms', tamperCol: 4, tamperVal: '削除対象をすり替え', expectCode: 'HASH_MISMATCH' },
    { kind: 'send', unit: 'u_materials', tamperCol: 7, tamperVal: '戻し方をすり替え', expectCode: 'HASH_MISMATCH' },
    { kind: 'purchase', unit: 'u_textbook', tamperBody: '【架空】承認後に本文をすり替え', expectCode: 'CONTENT_CHANGED' }
  ];
  kinds.forEach(function (tc) {
    var sub = h.owner('wk_submit', { unit_id: tc.unit, body: '【架空】承認後改ざん試験:' + tc.kind });
    var rid = sub.data.request.id;
    var g = h.ai('フギン', 'wk_gate', {
      request_id: rid, kind: tc.kind, target: 'target-' + tc.kind,
      what_changes: '変更内容', audit_result: '監査OK', rollback: '戻し方'
    });
    assert.strictEqual(g.ok, true);
    assert.strictEqual(h.owner('wk_decide', { approval_id: g.data.approval_id, decision: 'approve', hash: g.data.hash }).ok, true);

    // 改ざん前: 表示時は integrity_ok: true, tampered: false
    var homeBefore = h.owner('wk_home', {});
    var awBefore = homeBefore.data.approved_waiting_done.filter(function (x) { return x.id === g.data.approval_id; })[0];
    assert.strictEqual(awBefore.integrity_ok, true);
    assert.strictEqual(awBefore.tampered, false);

    // 承認後にシートを直接改ざん
    if (tc.tamperCol) {
      var gRow = h.rows('承認').filter(function (x) { return x.id === g.data.approval_id; })[0];
      h.ss().getSheetByName('承認').getRange(gRow._row, tc.tamperCol, 1, 1).setValues([[tc.tamperVal]]);
    } else if (tc.tamperBody) {
      var rRow = h.rows('依頼').filter(function (x) { return x.id === rid; })[0];
      h.ss().getSheetByName('依頼').getRange(rRow._row, 3, 1, 1).setValues([[tc.tamperBody]]);
    }

    // 表示時検査: wk_home・wk_unit の両方で tampered:true / integrity_ok:false が返る
    var homeAfter = h.owner('wk_home', {});
    var awAfter = homeAfter.data.approved_waiting_done.filter(function (x) { return x.id === g.data.approval_id; })[0];
    assert.strictEqual(awAfter.tampered, true, tc.kind + ' は wk_home で改ざん検知されること');
    assert.strictEqual(awAfter.integrity_ok, false);
    assert.strictEqual(awAfter.tamper_code, tc.expectCode);

    var unitAfter = h.owner('wk_unit', { unit_id: tc.unit, request_id: rid });
    var ugAfter = unitAfter.data.requests.filter(function (x) { return x.id === rid; })[0].gates[0];
    assert.strictEqual(ugAfter.tampered, true, tc.kind + ' は wk_unit で改ざん検知されること');
    assert.strictEqual(ugAfter.integrity_ok, false);

    // 完了時検査: approval_id を省略して request_id のみで wk_done しても回避できず拒否されカードは「無効」になる
    var doneBypass = h.owner('wk_done', { request_id: rid });
    assert.strictEqual(doneBypass.ok, false, tc.kind + ' は approval_id 省略の wk_done でも止まること');
    assert.strictEqual(doneBypass.code, tc.expectCode);

    var gFinal = h.rows('承認').filter(function (x) { return x.id === g.data.approval_id; })[0];
    assert.strictEqual(gFinal['状態'], '無効');
    var rFinal = h.rows('依頼').filter(function (x) { return x.id === rid; })[0];
    assert.strictEqual(rFinal['状態'], 'あなた待ち', '改ざん時は完了に進めないこと');

    // 改ざん無効カードは本人 wk_assign(reopen:true) で再作業へ戻せる
    assert.strictEqual(h.owner('wk_assign', { request_id: rid, reopen: true }).ok, true);
  });

  // 2) 台帳の状態を直接「承認済み」へ偽装した send カードは wk_home で tampered:true、wk_done で UNVERIFIED_APPROVAL
  var subForge = h.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】無承認send偽装' });
  var gForge = h.ai('フギン', 'wk_gate', {
    request_id: subForge.data.request.id, kind: 'send', target: 'forged-send',
    what_changes: 'c', audit_result: 'a', rollback: 'r'
  });
  var gfRow = h.rows('承認').filter(function (x) { return x.id === gForge.data.approval_id; })[0];
  h.ss().getSheetByName('承認').getRange(gfRow._row, 9, 1, 1).setValues([['承認済み']]);
  var homeForge = h.owner('wk_home', {});
  var awForge = homeForge.data.approved_waiting_done.filter(function (x) { return x.id === gForge.data.approval_id; })[0];
  assert.strictEqual(awForge.tampered, true);
  assert.strictEqual(awForge.tamper_code, 'UNVERIFIED_APPROVAL');
  var doneForge = h.owner('wk_done', { approval_id: gForge.data.approval_id, request_id: subForge.data.request.id });
  assert.strictEqual(doneForge.code, 'UNVERIFIED_APPROVAL');

  // 3) 正常な send カード（未改ざん）は wk_done で正常完了し使用済みになる
  var subOk = h.owner('wk_submit', { unit_id: 'u_materials', body: '【架空】正常send完了' });
  var gOk = h.ai('フギン', 'wk_gate', {
    request_id: subOk.data.request.id, kind: 'send', target: 'valid-send',
    what_changes: 'c', audit_result: 'a', rollback: 'r'
  });
  assert.strictEqual(h.owner('wk_decide', { approval_id: gOk.data.approval_id, decision: 'approve', hash: gOk.data.hash }).ok, true);
  assert.strictEqual(h.owner('wk_done', { approval_id: gOk.data.approval_id, request_id: subOk.data.request.id, hash: gOk.data.hash }).ok, true);
  var gOkRow = h.rows('承認').filter(function (x) { return x.id === gOk.data.approval_id; })[0];
  assert.strictEqual(gOkRow['状態'], '使用済み');
  assert.ok(gOkRow['使用時刻']);
});

check('防御P) 完了・停止・会議欠損・再振り分け・検証不合格で古い承認カードが必ず「無効」化される', function () {
  var h = makeWorkHarness('2026-12-31T10:00:00+09:00');
  h.ctx.wkInit();

  // 1) 単位停止（wk_stop unit）で「待ち」および未使用「承認済み」カードが無効化され、再開後も承認・受領不可
  var s1 = h.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】停止時カード無効化1' });
  var g1 = h.ai('フギン', 'wk_gate', {
    request_id: s1.data.request.id, kind: 'deploy', target: 'stop-wait',
    what_changes: 'c', audit_result: 'a', rollback: 'r', content: 'v1'
  });
  assert.strictEqual(h.owner('wk_stop', { scope: 'unit', unit_id: 'u_lms', reason: '停止検証' }).ok, true);
  assert.strictEqual(h.rows('承認').filter(function (x) { return x.id === g1.data.approval_id; })[0]['状態'], '無効');
  assert.strictEqual(h.owner('wk_decide', { approval_id: g1.data.approval_id, decision: 'approve', hash: g1.data.hash }).code, 'ALREADY_DECIDED');
  assert.strictEqual(h.owner('wk_resume', { scope: 'unit', unit_id: 'u_lms' }).ok, true);
  assert.strictEqual(h.rows('承認').filter(function (x) { return x.id === g1.data.approval_id; })[0]['状態'], '無効');

  // 2) 会議欠損停止（wk_missing）でも旧カードが無効化される
  var sMeet = h.owner('wk_submit', { unit_id: 'u_meeting', body: '【架空】会議停止時カード無効化' });
  h.ai('ムニン', 'wk_route', { request_id: sMeet.data.request.id, assignee: 'Claude' });
  var gMeet = h.ai('Claude', 'wk_gate', {
    request_id: sMeet.data.request.id, kind: 'send', target: 'meet-send',
    what_changes: 'c', audit_result: 'a', rollback: 'r'
  });
  assert.strictEqual(h.ai('フギン', 'wk_missing', { unit_id: 'u_meeting', meeting_id: 'MTG-99', reason: '欠損' }).ok, true);
  assert.strictEqual(h.rows('承認').filter(function (x) { return x.id === gMeet.data.approval_id; })[0]['状態'], '無効');
  assert.strictEqual(h.owner('wk_resume', { scope: 'unit', unit_id: 'u_meeting' }).ok, true);

  // 3) 承認済み deploy の作業中に再振り分け（wk_assign）すると古い承認済みカードが無効化され wk_claim 拒否
  var sRe = h.owner('wk_submit', { unit_id: 'u_work_layer', body: '【架空】再振り分けで旧承認無効化' });
  h.ai('ムニン', 'wk_route', { request_id: sRe.data.request.id, assignee: 'Claude' });
  var gRe = h.ai('Claude', 'wk_gate', {
    request_id: sRe.data.request.id, kind: 'deploy', target: 'reassign-deploy',
    what_changes: 'c', audit_result: 'a', rollback: 'r', content: 'bundle-old'
  });
  assert.strictEqual(h.owner('wk_decide', { approval_id: gRe.data.approval_id, decision: 'approve', hash: gRe.data.hash }).ok, true);
  assert.strictEqual(h.owner('wk_assign', { request_id: sRe.data.request.id, assignee: 'Antigravity' }).ok, true);
  assert.strictEqual(h.rows('承認').filter(function (x) { return x.id === gRe.data.approval_id; })[0]['状態'], '無効');
  assert.strictEqual(h.ai('フギン', 'wk_claim', { approval_id: gRe.data.approval_id, content: 'bundle-old' }).code, 'NOT_APPROVED');

  // 席の区別: 宣言のない振り分けではコード制作専用のAIへ行かず、会話役は必ず候補にいる
  var sSeat = h.owner('wk_submit', { unit_id: 'u_hakosuu', body: '【架空】Geminiと話したい' });
  ['Antigravity', 'Claude Code'].forEach(function (a) {
    assert.strictEqual(h.ai('ムニン', 'wk_route', { request_id: sSeat.data.request.id, assignee: a }).code, 'CODE_ONLY_AI');
  });
  assert.strictEqual(h.ai('ムニン', 'wk_route', { request_id: sSeat.data.request.id, assignee: 'Gemini' }).ok, true);
  var sCode = h.owner('wk_submit', { unit_id: 'u_hakosuu', body: '【架空】関数を作る' });
  assert.strictEqual(h.ai('ムニン', 'wk_route', { request_id: sCode.data.request.id, assignee: 'Antigravity', code: true }).ok, true);

  // 4) 承認済み deploy を未受領のまま報告→検証不合格（wk_verify fail）で旧承認カードが無効化される
  var sVer = h.owner('wk_submit', { unit_id: 'u_materials', body: '【架空】検証不合格で旧承認無効化' });
  var gVer = h.ai('フギン', 'wk_gate', {
    request_id: sVer.data.request.id, kind: 'deploy', target: 'verify-fail-deploy',
    what_changes: 'c', audit_result: 'a', rollback: 'r', content: 'bundle-ver'
  });
  assert.strictEqual(h.owner('wk_decide', { approval_id: gVer.data.approval_id, decision: 'approve', hash: gVer.data.hash }).ok, true);
  assert.strictEqual(h.ai('フギン', 'wk_next', { start: true, request_id: sVer.data.request.id }).ok, true);
  assert.strictEqual(h.ai('フギン', 'wk_report', { request_id: sVer.data.request.id, result: '未受領で報告' }).ok, true);
  assert.strictEqual(h.ai('フギン', 'wk_verify', { request_id: sVer.data.request.id, pass: false, reason: 'やり直し' }).ok, true);
  assert.strictEqual(h.rows('承認').filter(function (x) { return x.id === gVer.data.approval_id; })[0]['状態'], '無効');
  assert.strictEqual(h.ai('フギン', 'wk_claim', { approval_id: gVer.data.approval_id, content: 'bundle-ver' }).code, 'NOT_APPROVED');

  // 5) 完了（wk_done）時に同一依頼へ残存していた他の「待ち」カードもすべて無効化される
  var sDone = h.owner('wk_submit', { unit_id: 'u_textbook', body: '【架空】完了時残存カード無効化' });
  var gDoneWait = h.ai('フギン', 'wk_gate', {
    request_id: sDone.data.request.id, kind: 'deploy', target: 'stale-on-done',
    what_changes: 'c', audit_result: 'a', rollback: 'r', content: 'v-done'
  });
  assert.strictEqual(h.owner('wk_done', { request_id: sDone.data.request.id }).ok, true);
  assert.strictEqual(h.rows('承認').filter(function (x) { return x.id === gDoneWait.data.approval_id; })[0]['状態'], '無効');
});

check('防御Q) 本人入力の保存前PII検査（台帳・Drive・AIへ渡さない）＋Discord180文字境界またぎPIIの切り詰め前遮断', function () {
  var h = makeWorkHarness('2026-12-31T10:00:00+09:00');
  h.ctx.wkInit();
  var reqCountBefore = h.rows('依頼').length;

  // 1) wk_submit の body / next_step に個人情報 → 保存前に PII_DETECTED で拒否され、依頼・Drive・wk_next に残らない
  var badBody = h.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】連絡先 090-1234-5678 へ電話' });
  assert.strictEqual(badBody.ok, false);
  assert.strictEqual(badBody.code, 'PII_DETECTED');
  var badNext = h.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】通常本文', next_step: '送付先 taro@example.com' });
  assert.strictEqual(badNext.ok, false);
  assert.strictEqual(badNext.code, 'PII_DETECTED');
  assert.strictEqual(h.rows('依頼').length, reqCountBefore, 'PII拒否時に依頼行が書かれないこと');
  var progText = h.progressContent('u_lms');
  assert.strictEqual(progText.indexOf('090-1234-5678'), -1);
  assert.strictEqual(progText.indexOf('taro@example.com'), -1);
  assert.strictEqual(h.ai('フギン', 'wk_next', {}).data.items.length, 0, 'AI受け箱にPII依頼が渡らないこと');

  // 2) wk_assign / wk_decide / wk_stop / wkRegisterUnit の本人入力も保存前拒否
  var okSub = h.owner('wk_submit', { unit_id: 'u_work_layer', body: '【架空】正常依頼' });
  var rid = okSub.data.request.id;
  assert.strictEqual(h.owner('wk_assign', { request_id: rid, assignee: 'Claude', next_step: '住所は横浜市中区本町1-2-3です' }).code, 'PII_DETECTED');
  assert.strictEqual(h.owner('wk_stop', { scope: 'unit', unit_id: 'u_work_layer', reason: '連絡: 080-9999-8888' }).code, 'PII_DETECTED');
  assert.strictEqual(h.ai('ムニン', 'wk_route', { request_id: rid, assignee: 'Claude' }).ok, true);
  var g = h.ai('Claude', 'wk_gate', {
    request_id: rid, kind: 'send', target: 'safe-target',
    what_changes: 'c', audit_result: 'a', rollback: 'r'
  });
  assert.strictEqual(h.owner('wk_decide', {
    approval_id: g.data.approval_id, decision: 'revise', hash: g.data.hash, comment: '氏名: テスト太郎'
  }).code, 'PII_DETECTED');
  assert.strictEqual(h.rows('承認').filter(function (x) { return x.id === g.data.approval_id; })[0]['状態'], '待ち', 'PII拒否時は承認状態も変わらないこと');

  // 3) Discord通知: 180文字境界をまたぐ個人情報（175文字目から電話番号・メールアドレス）を切り詰め前に検知し全文伏せ字化
  h.discordPosts.length = 0;
  var pad = 'あ'.repeat(175);
  h.ctx.wkNotifyDiscord_(pad + '090-1234-5678 連絡用', 'general');
  h.ctx.wkNotifyDiscord_(pad + 'leak-user@example.com 宛て', 'approval');
  assert.strictEqual(h.discordPosts.length, 2);
  h.discordPosts.forEach(function (post) {
    var content = post.payload.content;
    assert.ok(content.indexOf('個人情報検知のため通知本文を伏せました') >= 0, '境界またぎPIIを伏せ字にすること: ' + content);
    assert.strictEqual(content.indexOf('090'), -1, '電話番号の断片が漏れないこと: ' + content);
    assert.strictEqual(content.indexOf('leak-user'), -1, 'メールの断片が漏れないこと: ' + content);
  });
});

check('防御R) bridge_ops_view は OPS_VIEW_COUNTS 等へ一切書き込まず最小11項目のみ読み取る', function () {
  var opsCode = fs.readFileSync(path.join(ROOT, 'js', 'ops.js'), 'utf8');
  var win = {};
  vm.runInNewContext(opsCode, { window: win, Date: Date, Math: Math, Number: Number, String: String, Object: Object, Array: Array, isNaN: isNaN });

  // 手順書記載の wkBridgeReadOpsView_() 実装をそのまま偽GAS上で実行し、書き込みゼロ＋最小読み取り項目を確認
  var g = makeGas();
  var initialCounts = JSON.stringify({ '2026-12-31': 7 });
  g.props.OPS_VIEW_COUNTS = initialCounts;
  var aiFolder = g.folders[Object.keys(g.folders)[0]];
  aiFolder.createFile('ops_ledger.json', JSON.stringify({
    schema_version: 1,
    rev: 5,
    updated_by: 'Muse',
    settings: { green_factor: 2, late_factor: 4, review_days: 30, notify: true, notify_channel: 'secret-ch' },
    projects: [
      { id: 'ops_observed', name: '実績定期生成', status: '稼働', kind: 'scheduled', expected_interval_min: 15, roles: { run: 'VM' }, runner: 'VM', note: '機密メモ1', observe: [] },
      { id: 'lms', name: '課題同期', status: '稼働', kind: 'scheduled', expected_interval_min: 60, roles: { decide: '本人' }, reviewed_by: '本人', note: '機密メモ2', observe: [] },
      { id: 'broken_job', name: '停止ジョブ', status: '稼働', kind: 'scheduled', expected_interval_min: 30, source_of_truth: ['sheet'], unverified: ['x'], note: '機密メモ3', observe: [] },
      { id: 'retired_job', name: '廃止案件', status: '廃止', kind: 'scheduled', expected_interval_min: 30, note: '不要案件' },
      { id: 'manual_job', name: '手動案件', status: '稼働', kind: 'manual', expected_interval_min: 0, note: '手動不要' }
    ]
  }), 'application/json');
  aiFolder.createFile('ops_observed.json', JSON.stringify({
    schema_version: 1,
    generated_at: '2026-12-31T09:55:00+09:00',
    ledger_rev_seen: 5,
    unknown_heartbeats: ['extra_hb'],
    diffs: [{ id: 'diff1', detail: '不要差分' }],
    runs: {
      ops_observed: { last_run_at: '2026-12-31T09:55:00+09:00', source: 'self', ok: true, note: '内部ログ0' },
      lms: { last_run_at: '2026-12-31T09:30:00+09:00', source: 'state_last_run', ok: true, note: '内部ログ1' },
      broken_job: { last_run_at: '2026-12-31T06:00:00+09:00', source: 'heartbeat', ok: true, note: '内部ログ2' },
      retired_job: { last_run_at: '2026-12-01T00:00:00+09:00', source: 'heartbeat', ok: false, note: '廃止ログ' }
    }
  }), 'application/json');

  var propWrites = 0;
  var sp = g.ctx.PropertiesService.getScriptProperties();
  var origSetProp = sp.setProperty;
  var bridgeCtx = vm.createContext({
    DriveApp: g.ctx.DriveApp,
    PropertiesService: {
      getScriptProperties: function () {
        return {
          getProperty: sp.getProperty,
          setProperty: function () { propWrites++; return origSetProp.apply(sp, arguments); }
        };
      }
    },
    AI_FOLDER_ID: aiFolder.getId(),
    JSON: JSON, Array: Array, Object: Object, String: String, Number: Number
  });
  var docMd = fs.readFileSync(path.join(ROOT, 'docs', '管理API連携とセットアップ手順.md'), 'utf8');
  var codeBlock = (docMd.match(/```js\n([\s\S]*?)```/) || [])[1] || '';
  var mRead = codeBlock.match(/function wkBridgeReadJsonFile_\([\s\S]*?\n\}\n\nfunction wkBridgeReadOpsView_\([\s\S]*?\n\}/);
  assert.ok(mRead, '手順書コード例に wkBridgeReadOpsView_() が記載されていること');
  assert.strictEqual(codeBlock.indexOf('ACTIONS.ops_view'), -1, '手順書コード例から書込副作用のある ACTIONS.ops_view を除去済みであること');
  vm.runInContext(mRead[0], bridgeCtx);

  var out = bridgeCtx.wkBridgeReadOpsView_();
  assert.strictEqual(propWrites, 0, 'ScriptProperties への書き込みが0回であること');
  assert.strictEqual(g.props.OPS_VIEW_COUNTS, initialCounts, 'OPS_VIEW_COUNTS が変更されないこと');
  assert.deepStrictEqual(Object.keys(out).sort(), ['items', 'ledger', 'observed', 'settings']);
  assert.deepStrictEqual(Object.keys(out.ledger), ['rev']);
  assert.deepStrictEqual(Object.keys(out.settings).sort(), ['green_factor', 'late_factor']);
  assert.deepStrictEqual(Object.keys(out.observed), ['generated_at']);
  assert.strictEqual(out.items.length, 3, '廃止・手動案件が除外されていること');
  out.items.forEach(function (it) {
    assert.deepStrictEqual(Object.keys(it).sort(), ['observed', 'project']);
    assert.deepStrictEqual(Object.keys(it.project).sort(), ['expected_interval_min', 'id', 'kind', 'max_pending_min', 'status']);
    assert.deepStrictEqual(Object.keys(it.observed).sort(), ['last_run_at', 'ok', 'pending_since', 'source']);
  });
  var dump = JSON.stringify(out);
  ['機密メモ', '内部ログ', 'unknown_heartbeats', 'diffs', 'notify_channel', 'reviewed_by', 'retired_job', 'manual_job', 'source_of_truth'].forEach(function (forbidden) {
    assert.strictEqual(dump.indexOf(forbidden), -1, '不要項目が漏れていないこと: ' + forbidden);
  });

  var nowMs = Date.parse('2026-12-31T10:00:00+09:00');
  var obsSt = win.WorkOps._observedStatus(out, nowMs);
  assert.strictEqual(obsSt.stale, false);
  var lmsJudge = win.WorkOps._judge(out.items[1], out.settings, nowMs, obsSt.generatedAt);
  var brokenJudge = win.WorkOps._judge(out.items[2], out.settings, nowMs, obsSt.generatedAt);
  assert.strictEqual(lmsJudge.fresh, 'ok');
  assert.strictEqual(brokenJudge.fresh, 'stale');
});

check('防御S) 全経路網羅検証（wk_records改ざん・単位ID乗っ取り・wk_report/wk_verify無効化＋証明削除・全入口PII・Drive書出前伏せ字）', function () {
  var h = makeWorkHarness('2026-12-31T10:00:00+09:00');
  h.ctx.wkInit();

  // 1) wk_records 表示時にも改ざん検知が効く＋依頼の所属単位ID改ざんも検知して wk_done 拒否
  var s1 = h.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】wk_records＋単位乗っ取り検証' });
  var g1 = h.ai('フギン', 'wk_gate', {
    request_id: s1.data.request.id, kind: 'purchase', target: 'item-A',
    what_changes: '購入', audit_result: '監査OK', rollback: 'キャンセル手順'
  });
  assert.strictEqual(h.owner('wk_decide', { approval_id: g1.data.approval_id, decision: 'approve', hash: g1.data.hash }).ok, true);
  // 依頼の単位idを別単位へすり替え
  var reqRow1 = h.rows('依頼').filter(function (x) { return x.id === s1.data.request.id; })[0];
  h.ss().getSheetByName('依頼').getRange(reqRow1._row, 2, 1, 1).setValues([['u_materials']]);
  var recRes = h.owner('wk_records', {});
  var recGate = recRes.data.approvals.filter(function (x) { return x.id === g1.data.approval_id; })[0];
  assert.strictEqual(recGate.tampered, true, 'wk_records でも改ざん検知されること');
  assert.strictEqual(recGate.tamper_code, 'CONTENT_CHANGED');
  var doneHijack = h.owner('wk_done', { approval_id: g1.data.approval_id, request_id: s1.data.request.id });
  assert.strictEqual(doneHijack.code, 'CONTENT_CHANGED');
  assert.strictEqual(h.g.props['WORK_GATE_META_' + g1.data.approval_id], undefined, '無効化後に承認証明メタが削除されること');

  // 2) wk_report（未受領deployのまま報告）で旧承認カード＆承認証明メタが即無効化され wk_claim 拒否
  var s2 = h.owner('wk_submit', { unit_id: 'u_materials', body: '【架空】wk_report時の未受領deploy無効化' });
  var g2 = h.ai('フギン', 'wk_gate', {
    request_id: s2.data.request.id, kind: 'deploy', target: 'unclaimed-deploy',
    what_changes: 'c', audit_result: 'a', rollback: 'r', content: 'bundle-2'
  });
  assert.strictEqual(h.owner('wk_decide', { approval_id: g2.data.approval_id, decision: 'approve', hash: g2.data.hash }).ok, true);
  assert.ok(h.g.props['WORK_GATE_META_' + g2.data.approval_id], '承認直後は承認証明が存在すること');
  assert.strictEqual(h.ai('フギン', 'wk_next', { start: true, request_id: s2.data.request.id }).ok, true);
  assert.strictEqual(h.ai('フギン', 'wk_report', { request_id: s2.data.request.id, result: '未受領で報告' }).ok, true);
  assert.strictEqual(h.rows('承認').filter(function (x) { return x.id === g2.data.approval_id; })[0]['状態'], '無効');
  assert.strictEqual(h.g.props['WORK_GATE_META_' + g2.data.approval_id], undefined, 'wk_report 後に承認証明メタが削除されること');
  assert.strictEqual(h.ai('フギン', 'wk_claim', { approval_id: g2.data.approval_id, content: 'bundle-2' }).code, 'NOT_APPROVED');

  // 3) 2回開始停止（wk_next start×2）でも同単位の未処理カードと承認証明が無効化される
  var s3a = h.owner('wk_submit', { unit_id: 'u_textbook', body: '【架空】2回開始停止用依頼A' });
  var s3b = h.owner('wk_submit', { unit_id: 'u_textbook', body: '【架空】2回開始停止同単位カードB' });
  var g3b = h.ai('フギン', 'wk_gate', {
    request_id: s3b.data.request.id, kind: 'send', target: 'same-unit-send',
    what_changes: 'c', audit_result: 'a', rollback: 'r'
  });
  assert.strictEqual(h.owner('wk_decide', { approval_id: g3b.data.approval_id, decision: 'approve', hash: g3b.data.hash }).ok, true);
  assert.strictEqual(h.ai('フギン', 'wk_next', { start: true, request_id: s3a.data.request.id }).ok, true);
  var stop2 = h.ai('フギン', 'wk_next', { start: true, request_id: s3a.data.request.id });
  assert.strictEqual(stop2.data.stopped_units.length, 1);
  assert.strictEqual(h.rows('承認').filter(function (x) { return x.id === g3b.data.approval_id; })[0]['状態'], '無効');
  assert.strictEqual(h.g.props['WORK_GATE_META_' + g3b.data.approval_id], undefined);
  assert.strictEqual(h.owner('wk_resume', { scope: 'unit', unit_id: 'u_textbook' }).ok, true);

  // 4) 全入口PII: wk_done / wk_resume / wk_submit(オブジェクト) / wk_report(オブジェクト) / wk_claim(PII) すべて遮断
  assert.strictEqual(h.owner('wk_done', { request_id: '090-1234-5678' }).code, 'PII_DETECTED');
  assert.strictEqual(h.owner('wk_resume', { scope: 'unit', unit_id: 'taro@example.com' }).code, 'PII_DETECTED');
  assert.strictEqual(h.owner('wk_submit', { unit_id: 'u_lms', body: { hidden: '090-1234-5678' } }).code, 'PII_DETECTED');

  var sObj = h.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】オブジェクトPII遮断確認' });
  assert.strictEqual(h.ai('フギン', 'wk_next', { start: true, request_id: sObj.data.request.id }).ok, true);
  var repObjPii = h.ai('フギン', 'wk_report', { request_id: sObj.data.request.id, result: { phone: '090-2222-3333' } });
  assert.strictEqual(repObjPii.code, 'PII_DETECTED');
  assert.strictEqual(h.owner('wk_resume', { scope: 'global' }).ok, true);

  var claimPii = h.ai('フギン', 'wk_claim', { approval_id: 'APR-DUMMY', content: '連絡先: 080-7777-6666' });
  assert.strictEqual(claimPii.code, 'PII_DETECTED');
  assert.strictEqual(h.owner('wk_resume', { scope: 'global' }).ok, true);

  // 5) Drive 書出前の最終防衛線: シート直接編集でPIIが混入しても進捗.mdに生の番号を出さない
  h.advanceMin(1);
  var sDrive = h.owner('wk_submit', { unit_id: 'u_lms', body: '【架空】Drive最終防衛線確認' });
  var rDrive = h.rows('依頼').filter(function (x) { return x.id === sDrive.data.request.id; })[0];
  h.ss().getSheetByName('依頼').getRange(rDrive._row, 6, 1, 1).setValues([['直接入力 090-5555-4444']]);
  h.ctx.wkWriteProgressFile_(h.ctx.wkStorage_(), 'u_lms');
  var mdOut = h.progressContent('u_lms');
  assert.strictEqual(mdOut.indexOf('090-5555-4444'), -1, 'Drive進捗ファイルへ生の電話番号が出ないこと');
  assert.ok(mdOut.indexOf('[個人情報検知のため伏せ字:電話番号]') >= 0, '伏せ字へ置換されること');
});

console.log('\n全 ' + pass + ' 件の作業層 API・防御・連携試験に合格しました');
