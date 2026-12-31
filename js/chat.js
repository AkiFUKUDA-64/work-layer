// 作業層の会話画面。一覧・会話・入力欄だけを出し、判断が要るときはその場にカードを出す。
// 表示する文字はすべて textContent で入れる（AIや依頼の文面をHTMLとして解釈しない）。
(function () {
  if (!window.WorkBackend.isWorker) { location.replace('classic.html' + location.search); return; } // GAS版へ戻したときは以前の画面を使う
  var $ = function (id) { return document.getElementById(id); };
  var KIND = { deploy: '本番反映', delete: '削除', send: '外部送信', purchase: '購入' };
  var SEEN = 'worklayer_chat_seen', PICK = 'worklayer_chat_pick';

  var home = null, reqs = new Map(), units = new Map(), agents = { online: false, agents: [] };
  var threads = new Map();   // request_id → { msgs: Map, partial: Map, loaded }
  var drafts = {}, sending = [], cur = '', live = false, openTools = new Set(), busy = new Set(), errorText = '', drawQueued = false;
  var seen = read(SEEN), pick = read(PICK);

  function read(k) { try { return JSON.parse(localStorage.getItem(k) || '{}') || {}; } catch (e) { return {}; } }
  function write(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }

  // ---------- 小さな部品 ----------
  function el(tag, attrs, kids) {
    var n = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      var v = attrs[k];
      if (v == null || v === false) return;
      if (k === 'text') n.textContent = v;
      else if (k.slice(0, 2) === 'on') n.addEventListener(k.slice(2), v);
      else n.setAttribute(k === 'cls' ? 'class' : k, v === true ? '' : v);
    });
    (kids || []).forEach(function (c) { if (c) n.append(c); });
    return n;
  }
  function ago(iso) {
    var m = Math.floor((Date.now() - Date.parse(iso)) / 60000);
    return !(m >= 0) ? '' : m < 1 ? '今' : m < 60 ? m + '分' : m < 1440 ? Math.floor(m / 60) + '時間' : Math.floor(m / 1440) + '日';
  }
  function took(a, b) {
    var s = Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 1000));
    return s < 60 ? s + '秒' : Math.floor(s / 60) + '分' + (s % 60 ? s % 60 + '秒' : '');
  }
  /** 会話が常に1つだけの単位では、単位の名前をそのまま題名にする */
  function titleOf(r) { var u = units.get(r.unit_id); return u && u.single ? u.name : firstLine(r.body); }
  function labelOf(r) { var u = units.get(r.unit_id); return u && u.single ? u.field : r.unit_name; }
  function firstLine(s) { return String(s || '').split('\n')[0].slice(0, 80); }

  // ---------- 文章の整形（見出し・箇条書き・表・コード・太字・リンクだけ） ----------
  function inline(parent, s) {
    var re = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"'）」]+)/g, at = 0, m;
    while ((m = re.exec(s))) {
      parent.append(s.slice(at, m.index));
      if (m[1]) parent.append(el('code', { text: m[1] }));
      else if (m[2]) parent.append(el('strong', { text: m[2] }));
      else parent.append(el('a', { href: m[4] || m[5], target: '_blank', rel: 'noopener noreferrer', text: m[3] || m[5] }));
      at = re.lastIndex;
    }
    parent.append(s.slice(at));
    return parent;
  }
  function cells(l) { return l.trim().replace(/^\||\|$/g, '').split('|').map(function (c) { return c.trim(); }); }
  function markdown(text) {
    var box = el('div', { cls: 'say' }), lines = String(text).split('\n'), i = 0, m;
    while (i < lines.length) {
      var l = lines[i];
      if (/^\s*```/.test(l)) {
        var code = [];
        for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) code.push(lines[i]);
        i++;
        box.append(el('pre', {}, [el('code', { text: code.join('\n') })]));
      } else if ((m = /^#{1,6}\s+(.*)/.exec(l))) { box.append(inline(el('h3'), m[1])); i++; }
      else if (/^\s*\|.*\|\s*$/.test(l) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] || '')) {
        var t = el('table', {}, [el('tr', {}, cells(l).map(function (c) { return inline(el('th'), c); }))]);
        for (i += 2; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]); i++) t.append(el('tr', {}, cells(lines[i]).map(function (c) { return inline(el('td'), c); })));
        box.append(el('div', { cls: 'table' }, [t]));
      } else if (/^\s*(?:[-*・]|\d+[.)])\s+/.test(l)) {
        var num = /^\s*\d/.test(l), list = el(num ? 'ol' : 'ul', num ? { start: parseInt(l, 10) } : {});
        for (; i < lines.length && /^\s*(?:[-*・]|\d+[.)])\s+/.test(lines[i]) && /^\s*\d/.test(lines[i]) === num; i++) list.append(inline(el('li'), lines[i].replace(/^\s*(?:[-*・]|\d+[.)])\s+/, '')));
        box.append(list);
      } else if (!l.trim()) i++;
      else {
        var p = el('p');
        for (var first = true; i < lines.length && lines[i].trim() && (first || !/^\s*(?:```|#{1,6}\s|[-*・]\s|\d+[.)]\s|\|)/.test(lines[i])); i++) { if (!first) p.append(el('br')); inline(p, lines[i]); first = false; }
        box.append(p);
      }
    }
    return box;
  }

  // ---------- 状態 ----------
  function thread(id) {
    if (!threads.has(id)) threads.set(id, { msgs: new Map(), partial: new Map(), fresh: new Set(), loaded: false, loading: false });
    return threads.get(id);
  }
  function running(r) { return !!(r && r.chat && r.chat.state !== 'idle'); }
  function needsOwner(r) { return (r.chat && r.chat.state === 'ask') || (r.pending_gate && !r.pending_gate.expired && !r.pending_gate.tampered) || (r.approved_gate && r.approved_gate.kind !== 'deploy'); }
  function agentOf(ai) { return agents.agents.find(function (a) { return a.ai === ai; }); }
  function seat(ai) { return (home && home.ai_seats && home.ai_seats[ai]) || { label: ai }; }
  function ready(ai) { var a = agentOf(ai); return !!(a && a.ready && (agents.online || a.via)); }
  function viaOf(ai) { var a = agentOf(ai); return a && a.ready && a.via || ''; }

  /** アプリの待機。渡し済み（given）の依頼に返事が無いまま次を待っているなら、手で開いてもらう */
  function waitOf(ai) { var a = agentOf(ai); return a && a.wait && a.wait.until > Date.now() ? a.wait : null; }
  function waitText(r) {
    var w = waitOf(r.assignee), v = lastText(r.id).at(-1);
    if (!w || !v) return '';
    var given = w.given[r.id] === String(v.seq);
    if (w.state === 'taken') return given ? 'が考え中' : 'は前の依頼に回答中';
    return given ? '' : 'が受け取り中（最長30秒ほど）';
  }

  function stateOf(r) {
    if (r.chat && r.chat.state === 'ask') return ['need', '許可待ち'];
    if (r.pending_gate && !r.pending_gate.expired && !r.pending_gate.tampered) return ['need', '承認待ち'];
    if (r.approved_gate && r.approved_gate.kind !== 'deploy') return ['need', '実行待ち'];
    if (r.status === '停止') return ['bad', '停止'];
    if (running(r)) return ['run', '作業中'];
    if (r.chat && r.status !== 'あなた待ち' && r.status !== '完了') return ['', viaOf(r.assignee) ? '返事待ち' : '開始待ち'];
    if (r.chat && r.status === 'あなた待ち' && r.id !== cur && seen[r.id] !== r.updated_at) return ['new', '返答あり'];
    return ['', ago(r.updated_at)];
  }

  // ---------- 一覧 ----------
  function drawList() {
    var q = $('search').value.trim().toLowerCase();
    var all = [...reqs.values()].filter(function (r) { return !q || (r.body + ' ' + r.unit_name).toLowerCase().includes(q); })
      .sort(function (a, b) { return (needsOwner(b) ? 1 : 0) - (needsOwner(a) ? 1 : 0) || Date.parse(b.updated_at) - Date.parse(a.updated_at); });
    var row = function (r) {
      var s = stateOf(r);
      return el('button', { type: 'button', cls: 'row', 'data-id': r.id, 'aria-current': r.id === cur ? 'true' : null, onclick: function () { select(r.id); } }, [
        el('div', { cls: 'row-top' }, [el('span', { text: labelOf(r) }), el('span', { cls: 'st ' + s[0], text: s[1] })]),
        el('div', { cls: 'row-name', text: titleOf(r) })
      ]);
    };
    var open = all.filter(function (r) { return r.status !== '完了'; }), done = all.filter(function (r) { return r.status === '完了'; });
    var box = $('list'), top = box.scrollTop, was = box.querySelector('details');
    var kids = open.map(row);
    if (!open.length) kids.push(el('div', { cls: 'none', text: q ? '見つかりません' : '進行中の会話はありません' }));
    if (done.length) kids.push(el('details', { open: q || (was && was.open) || done.some(function (r) { return r.id === cur; }) }, [el('summary', { text: '完了 ' + done.length })].concat(done.slice(0, 100).map(row))));
    box.replaceChildren.apply(box, kids);
    box.scrollTop = top;
  }

  // ---------- 会話 ----------
  function act(key, action, params, after) {
    if (busy.has(key)) return;
    busy.add(key); errorText = ''; draw();
    window.api(action, params).then(after, function (e) { failed(e); }).then(function () { busy.delete(key); draw(); });
  }
  function failed(e) { if (e.auth) { App.showLogin('ログインの期限が切れました。もう一度ログインしてください。'); return; } errorText = e.message; }

  function askCard(m) {
    var word = { allowed: '許可しました', denied: '断りました', expired: '確認の前に終わりました' }[m.data.status];
    if (word) return el('div', { cls: 'note', text: word + ': ' + firstLine(m.text) });
    var b = function (label, decision, cls) { return el('button', { type: 'button', cls: 'btn ' + (cls || ''), disabled: busy.has(m.id), 'data-ask': decision, text: label, onclick: function () { act(m.id, 'wk_chat_answer', { message_id: m.id, decision: decision }); } }); };
    return el('section', { cls: 'card', 'aria-label': '操作の許可' }, [
      el('h4', { text: seat(m.who).label + ' が許可を求めています: ' + m.data.title }), el('pre', { text: m.text }),
      el('div', { cls: 'acts' }, [b('1回だけ許可', 'allow', 'primary'), m.data.signature && b('この会話では許可（' + m.data.signature.replace(/^コマンド: /, '') + '）', 'allow_thread'), b('断る', 'deny', 'danger')])
    ]);
  }
  function gateCard(m, r) {
    var g = [r.pending_gate, r.approved_gate].find(function (x) { return x && x.id === m.data.approval_id; });
    if (!g) return el('div', { cls: 'note', text: '承認カード（処理済み）: ' + firstLine(m.text) });
    var label = KIND[g.kind] || g.kind;
    if (g.status === '待ち' && (g.expired || g.tampered)) return el('div', { cls: 'note bad', text: label + 'の承認カードは' + (g.expired ? '期限切れ' : '内容の不一致') + 'で無効です。続けるにはメッセージを送ってください。' });
    var info = el('dl', {}, [['対象', g.target], ['変わること', g.what_changes], ['確認結果', g.audit_result], ['戻し方', g.rollback]].reduce(function (a, x) { return x[1] ? a.concat(el('dt', { text: x[0] }), el('dd', { text: x[1] })) : a; }, []));
    var button = function (text, cls, id, fn) { return el('button', { type: 'button', cls: 'btn ' + cls, disabled: busy.has(g.id), 'data-gate': id, text: text, onclick: fn }); };
    var decide = function (decision, comment) { act(g.id, 'wk_decide', { approval_id: g.id, decision: decision, hash: g.hash, comment: comment || '' }); };
    if (g.status === '承認済み') {
      if (g.kind === 'deploy') return el('div', { cls: 'note', text: '本番反映を承認しました。フギンが1回だけ実行します。' });
      return el('section', { cls: 'card' }, [el('h4', { text: '承認済みです。' + label + 'はご自身で実行してください' }), el('pre', { text: m.text }),
        el('div', { cls: 'acts' }, [button('実行した', 'primary', 'done', function () { act(g.id, 'wk_done', { approval_id: g.id, request_id: r.id, hash: g.hash }); })])]);
    }
    return el('section', { cls: 'card', 'aria-label': '承認' }, [
      el('h4', { text: label + 'の承認が必要です' }), el('pre', { text: m.text }), info,
      el('div', { cls: 'acts' }, [
        button('承認する', 'primary', 'approve', function () { decide('approve'); }),
        button('修正を頼む', '', 'revise', function () { var c = prompt('どこを直しますか？'); if (c !== null) decide('revise', c); }),
        button('却下', 'danger', 'reject', function () { decide('reject'); })
      ])
    ]);
  }

  // 変わっていない部品は作り直さない（書きかけの表示中も、選択した文字やボタンの位置を保つ）
  var parts = new Map();
  function part(id, key, build) {
    var p = parts.get(id);
    if (!p || p.key !== key) parts.set(id, p = { key: key, node: build() });
    return p.node;
  }
  function place(box, kids) {
    kids.forEach(function (k, i) { if (box.childNodes[i] !== k) box.insertBefore(k, box.childNodes[i] || null); });
    while (box.childNodes.length > kids.length) box.lastChild.remove();
  }

  function drawTimeline(r) {
    var box = $('timeline'), sc = $('scroll'), stick = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 80;
    var kids = [], mineWaiting = sending.filter(function (s) { return s.id === cur; });
    if (!cur && !mineWaiting.length) { box.replaceChildren(el('div', { cls: 'hero', text: '何を頼みますか？' })); return; }
    var t = cur ? threads.get(cur) : null;
    if (t && !t.loaded && !t.msgs.size) kids.push(el('div', { cls: 'note', text: '読み込み中…' }));
    var steps = [], who = '';
    var flush = function (isLast) {
      if (!steps.length) return;
      var list = steps, key = steps[0].id, now = steps[steps.length - 1], on = isLast && running(r) && now.data.status === 'running';
      kids.push(part('w' + key, JSON.stringify([on, list.length, now.text, list.map(function (s) { return s.data.status; })]), function () { return el('details', { cls: 'work', open: openTools.has(key), ontoggle: function (e) { if (e.target.open) openTools.add(key); else openTools.delete(key); } }, [
        el('summary', { text: on ? '実行中: ' + firstLine(now.text) : '作業 ' + list.length + '件' }),
        el('ol', {}, list.map(function (s) { return el('li', { cls: s.data.status, text: (s.data.status === 'failed' ? '失敗 ' : '') + s.text }); }))
      ]); }));
      steps = [];
    };
    var speaker = function (name) { if (name !== who) { kids.push(part('who' + kids.length + name, '', function () { return el('div', { cls: 'who', text: seat(name).label }); })); who = name; } };
    (t ? [...t.msgs.values()].sort(function (a, b) { return a.seq - b.seq; }) : []).forEach(function (m) {
      if (m.kind === 'step') { steps.push(m); return; }
      if (m.kind === 'note' && m.data.end === 'done' && !m.text) { flush(); if (Date.parse(m.at) - Date.parse(m.data.started_at) >= 5000) kids.push(el('div', { cls: 'note', text: took(m.data.started_at, m.at) + 'で終了' })); return; }
      flush();
      if (m.role === 'owner') { who = ''; kids.push(part(m.id, '', function () { return el('div', { cls: 'mine', text: m.text }); })); }
      else if (m.kind === 'text') { speaker(m.who); kids.push(part(m.id, m.text.length, function () { return markdown(m.text); })); }
      else if (m.kind === 'ask') kids.push(part(m.id, m.data.status + busy.has(m.id), function () { return askCard(m); }));
      else if (m.kind === 'gate') kids.push(part(m.id, JSON.stringify([r.pending_gate, r.approved_gate, busy.has(m.data.approval_id)]), function () { return gateCard(m, r); }));
      else if (m.text || m.data.end) kids.push(el('div', { cls: 'note' + (m.data.stop || m.data.end === 'error' || m.data.end === 'lost' ? ' bad' : ''), text: m.text || '終了しました' }));
    });
    flush(true);
    var writing = t ? [...t.partial.values()].filter(function (p) { return p.text; }) : [];
    writing.forEach(function (p) { speaker(p.who); kids.push(markdown(p.text)); });
    mineWaiting.forEach(function (s) { kids.push(el('div', { cls: 'mine wait', text: s.text })); });
    if (r && r.chat && r.chat.state !== 'ask' && !writing.length) {
      if (running(r)) kids.push(el('div', { cls: 'think', id: 'think', text: seat(r.chat.ai).label + (r.status === '振り分け待ち' ? 'が担当を考え中' : 'が考え中') }));
      else if (r.status === '作業中' || r.status === '確認中' || r.status === '振り分け待ち') kids.push(viaOf(r.assignee) === 'app' && waitText(r) ? el('div', { cls: 'think', id: 'think', text: seat(r.assignee).label + waitText(r) }) : viaOf(r.assignee) === 'app' ? part('app' + r.id, r.assignee + lastText(r.id).length, function () { return appCard(r); }) : el('div', { cls: 'note', text: waitReason(r) }));
    } else if (!cur && mineWaiting.length) kids.push(el('div', { cls: 'think', text: '送信中' }));
    if (r && !r.chat && r.status !== '完了') kids.push(el('div', { cls: 'note', text: '以前の画面で作った依頼です。メッセージを送ると、ここから会話で続けられます。' }));
    place(box, kids);
    if (stick) sc.scrollTop = sc.scrollHeight;
  }
  // Claude席・Gemini席: 本人のアプリが答える。返答はコネクタで直接届くか、本人が貼り付ける。送信は本人が押す（アプリの自動操作はしない）
  var APP = {
    Claude: function (q) { return [['app', 'Claudeアプリで開く', 'claude://claude.ai/new?q=' + q], ['web', 'ブラウザで開く', 'https://claude.ai/new?q=' + q]]; },
    Gemini: function () { return [['copy', '依頼をコピーしてGeminiを開く', 'https://gemini.google.com/app']]; }
  };
  function lastText(id) { return [...thread(id).msgs.values()].filter(function (m) { return m.kind === 'text'; }).sort(function (a, b) { return a.seq - b.seq; }); }
  function askFor(r) { return '作業層コネクタの work_inbox で依頼 ' + r.id + ' を受け取り、答えを work_reply で返してください。'; }
  function fullAsk(r) {
    return askFor(r) + 'コネクタが使えないときは、次の会話の最後の発言への答えだけを、ここに書いてください。\n\n'
      + lastText(r.id).map(function (m) { return '【' + (m.role === 'owner' ? '本人' : seat(m.who).label) + '】\n' + m.text; }).join('\n\n');
  }
  function copy(text, says) {
    var done = function (ok) { says.textContent = ok ? 'コピーしました。アプリに貼り付けて送信してください。' : 'コピーできませんでした。下の「依頼の全文」を選んでコピーしてください。'; };
    try { navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(false); }); } catch (e) { done(false); }
  }
  function appCard(r) {
    var ver = lastText(r.id).at(-1), key = 'paste' + r.id, name = r.assignee, text = fullAsk(r);
    var q = askFor(r) + (name === 'Claude' ? '返したら work_wait を呼んで次の依頼を待ち、届くたびに同じように答えて、また work_wait を呼んでください。私が止めるまで続けてください。' : '');
    var says = el('p', { cls: 'says', role: 'status' });
    var box = el('textarea', { rows: 4, 'data-paste': 'text', 'aria-label': name + 'の返答', placeholder: name + 'の返答をここに貼り付け' });
    return el('section', { cls: 'card', 'aria-label': name + 'アプリで答える' }, [
      el('h4', { text: seat(name).label + 'は、' + name + 'アプリが答えます' }),
      el('p', { text: name === 'Gemini' ? '開いて貼り付け、送信すると、返答がこの会話に届きます。' : '開いて送信すると、返答がこの会話に届きます。その会話を待機させておけば、次からは開かなくても自動で受け取ります。' }),
      el('div', { cls: 'acts' }, APP[name](encodeURIComponent(q)).map(function (b, i) {
        return el('a', { cls: 'btn' + (i ? '' : ' primary'), 'data-app': b[0], href: b[2], target: b[0] === 'app' ? null : '_blank', rel: 'noopener noreferrer', text: b[1], onclick: b[0] === 'copy' ? function () { copy(text, says); } : function () {} });
      })), says,
      el('details', {}, [
        el('summary', { text: '返答が届かないとき（コネクタを使わない）' }),
        el('p', { text: '依頼の全文をアプリに貼り付け、返答をここに戻します。' }),
        el('pre', { text: text }),
        el('div', { cls: 'acts' }, [el('button', { type: 'button', cls: 'btn', 'data-app': 'full', text: '依頼の全文をコピー', onclick: function () { copy(text, says); } })]),
        box,
        el('div', { cls: 'acts' }, [el('button', { type: 'button', cls: 'btn', 'data-paste': 'send', text: 'この返答を載せる', onclick: function () { if (box.value.trim()) act(key, 'wk_chat_paste', { request_id: r.id, version: String(ver ? ver.seq : ''), text: box.value }); } })])
      ])
    ]);
  }
  function waitReason(r) {
    var a = agentOf(r.assignee);
    if (viaOf(r.assignee)) return '受け取りました。' + seat(r.assignee).label + 'の返事を待っています（掲示板経由）。急ぐときは、担当を選んで送ってください。';
    if (!agents.online && !(a && a.via)) return '受け取りました。PCの常駐サーバーがつながると始まります。';
    var name = seat(r.assignee).label;
    if (!a || !a.ready) return name + ' は今使えません' + (a && a.note ? '（' + a.note + '）' : '（常駐サーバーに設定がありません）') + '。別の担当では代用していません。変える場合は、担当を選んで送ってください。';
    return '開始します';
  }

  // ---------- 入力欄 ----------
  function unitNow() { var r = reqs.get(cur); return units.get(r ? r.unit_id : $('unitSel').value); }
  function fill(sel, value, build) {
    var key = JSON.stringify(build.map(function (x) { return [x.group, x.value, x.label]; }));
    if (sel.dataset.key !== key) {
      sel.dataset.key = key;
      var groups = {};
      sel.replaceChildren();
      build.forEach(function (x) {
        var o = el('option', { value: x.value, text: x.label });
        if (!x.group) { sel.append(o); return; }
        if (!groups[x.group]) sel.append(groups[x.group] = el('optgroup', { label: x.group }));
        groups[x.group].append(o);
      });
    }
    if (build.some(function (x) { return x.value === value; })) sel.value = value;
  }
  function drawAi(force) {
    var u = unitNow(), r = reqs.get(cur);
    if (!u) return;
    var names = u.assignees.slice();
    if (u.id === 'u_stock' && names.indexOf('Claude') < 0) names.push('Claude');
    var want = !force && $('aiSel').dataset.for === cur + u.id ? $('aiSel').value : r && r.chat ? (seat(r.chat.ai).code_only || r.chat.ai === 'ムニン' ? '' : r.chat.ai) : undefined; // 新しい会話は「おまかせ」。Geminiなどの使用量を、選び直さないまま使い続けない
    if (want === undefined || (want && names.indexOf(want) < 0)) want = names.length > 1 ? '' : names[0];
    var opts = names.map(function (n) {
      var s = seat(n), a = agentOf(n);
      return { group: s.code_only ? 'コード制作' : '調査・文案・相談', value: n, label: s.label + (ready(n) ? (a.launch ? ' — ' + a.launch + (waitOf(n) ? '（待機中）' : '') : '') : agents.online || (a && a.note) ? '（使えません）' : '（未接続）') };
    }).sort(function (a, b) { return (a.group === 'コード制作' ? 0 : 1) - (b.group === 'コード制作' ? 0 : 1); });
    if (names.length > 1) opts.unshift({ value: '', label: 'おまかせ' + (ready('ムニン') ? '' : '（使えません）') });
    fill($('aiSel'), want, opts);
    $('aiSel').dataset.for = cur + u.id;
  }
  function drawComposer(r) {
    $('unitSel').hidden = !!cur;
    fill($('unitSel'), $('unitSel').value || pick.unit || 'u_work_layer', [...units.values()].map(function (u) { return { group: u.field, value: u.id, label: u.name + (u.status === '停止' ? '（停止中）' : '') }; }));
    drawAi();
    var used = agentOf($('aiSel').value); $('limits').textContent = used && used.limits || '';
    var stop = running(r) && !$('input').value.trim(), b = $('sendBtn');
    if (b.dataset.mode !== (stop ? 'stop' : 'send')) {
      b.dataset.mode = stop ? 'stop' : 'send';
      b.classList.toggle('stop', stop);
      b.setAttribute('aria-label', stop ? 'AIを止める' : '送信');
      b.querySelector('path').setAttribute('d', stop ? 'M7 7h10v10H7z' : 'M12 19V5M5 12l7-7 7 7');
    }
    b.disabled = busy.has('stop' + cur) || (!stop && !$('input').value.trim());
    $('input').placeholder = seat($('aiSel').value).code_only ? '作る・直すコードの内容を書いてください（' + seat($('aiSel').value).label + 'はコード制作専用）' : running(r) ? '追記すると、今の作業の後に続けます' : 'メッセージを入力';
  }
  function drawBanner(r) {
    var b = $('banner'), u = unitNow(), gs = home.global_stop;
    var show = function (text, bad, label, fn) { b.hidden = false; b.classList.toggle('bad', !!bad); b.replaceChildren(el('span', { text: text }), label ? el('button', { type: 'button', cls: 'btn', text: label, disabled: busy.has('resume'), onclick: fn }) : ''); };
    if (errorText) show(errorText, true, '閉じる', function () { errorText = ''; draw(); });
    else if (gs.active) show('すべて停止中です' + (gs.reason ? '（' + gs.reason + '）' : ''), true, '再開する', function () { act('resume', 'wk_resume', { all: true }); });
    else if (u && u.status === '停止') show('「' + u.name + '」は停止中です' + (u.stop_reason ? '（' + u.stop_reason + '）' : ''), true, '再開する', function () { act('resume', 'wk_resume', { unit_id: u.id }); });
    else if (live && !agents.online && !(r && viaOf(r.assignee))) show('PCの常駐サーバーがつながっていません。送った分は、つながると始まります。');
    else b.hidden = true;
  }

  function draw() {
    if (drawQueued || !home) return;
    drawQueued = true;
    requestAnimationFrame(function () {
      drawQueued = false;
      if (!home || $('appView').hidden) return;
      var r = reqs.get(cur);
      if (r && !document.hidden && seen[r.id] !== r.updated_at) { seen[r.id] = r.updated_at; write(SEEN, seen); }
      drawList();
      $('headUnit').textContent = r ? labelOf(r) : '';
      $('headName').textContent = r ? titleOf(r) : '新しい会話';
      $('menu').hidden = !r;
      $('doneBtn').disabled = !r || r.status === '完了';
      $('stopAll').disabled = home.global_stop.active;
      drawTimeline(r);
      drawComposer(r);
      drawBanner(r);
    });
  }

  // ---------- 操作 ----------
  function select(id) {
    drafts[cur] = $('input').value;
    if (id !== cur) { parts.clear(); openTools.clear(); }
    cur = id || '';
    errorText = '';
    $('input').value = drafts[cur] || '';
    $('aiSel').dataset.for = '-';
    $('appView').dataset.view = 'chat';
    window.MemoryView.close();
    $('menu').open = false;
    history.replaceState(null, '', cur ? '#' + cur : location.pathname + location.search);
    if (cur) load(cur);
    resize();
    draw();
    requestAnimationFrame(function () { requestAnimationFrame(function () { $('scroll').scrollTop = $('scroll').scrollHeight; }); });
    if (matchMedia('(min-width: 761px)').matches) $('input').focus();
  }
  function load(id) {
    var t = thread(id);
    if (t.loaded || t.loading) return;
    t.loading = true;
    window.api('wk_chat_open', { request_id: id }).then(function (d) {
      d.messages.forEach(function (m) { if (!t.fresh.has(m.id)) t.msgs.set(m.id, m); }); // 読み込み中に届いた新しい内容を優先する
      d.partial.forEach(function (p) { if (!t.msgs.has(p.id) && !t.partial.has(p.id)) t.partial.set(p.id, p); });
      t.loaded = true;
    }, failed).then(function () { t.loading = false; draw(); });
  }
  function submit() {
    var input = $('input'), text = input.value.trim(), ai = $('aiSel').value, from = cur, u = unitNow();
    if (!text || !u) return;
    var s = { id: cur, text: text };
    sending.push(s);
    input.value = ''; drafts[cur] = ''; errorText = '';
    if (!cur && !u.single) pick.unit = u.id;
    if (seat(ai).code_only) $('aiSel').dataset.for = '-'; // 送るたびに選択を戻す
    write(PICK, pick);
    resize(); draw();
    $('scroll').scrollTop = $('scroll').scrollHeight;
    window.api('wk_chat_send', cur ? { request_id: cur, ai: ai, text: text } : { unit_id: u.id, ai: ai, text: text }).then(function (d) {
      sending.splice(sending.indexOf(s), 1);
      add(d.message);
      if (!from) { if (!d.joined) thread(d.request_id).loaded = true; if (!cur) { var typed = input.value; select(d.request_id); input.value = typed; } }
      draw();
    }, function (e) {
      sending.splice(sending.indexOf(s), 1);
      if (cur === from && !input.value) input.value = text; else drafts[from] = text;
      failed(e); resize(); draw();
    });
  }
  function resize() { var i = $('input'); i.style.height = 'auto'; i.style.height = i.scrollHeight + 'px'; }

  // ---------- 届いた変化 ----------
  function add(m) {
    var t = thread(m.request_id);
    t.msgs.set(m.id, m);
    t.partial.delete(m.id);
    t.fresh.add(m.id);
    if (m.data && m.data.end) t.partial.clear();
  }
  function onMessage(m) {
    if (m.type === 'snapshot') {
      home = m.home;
      reqs = new Map(home.requests.map(function (r) { return [r.id, r]; }));
      units = new Map(home.units.map(function (u) { return [u.id, u]; }));
      threads.clear(); parts.clear(); // つなぎ直した間の抜けを残さない
      if (cur && !reqs.has(cur)) cur = '';
      if (cur) load(cur);
    } else if (m.type === 'patch' && home) {
      ['global_stop', 'pending_gates', 'approved_waiting_done'].forEach(function (k) { home[k] = m.home[k]; });
      m.home.requests.forEach(function (r) { reqs.set(r.id, r); });
      m.home.units.forEach(function (u) { units.set(u.id, u); });
      m.home.removed_requests.forEach(function (id) { reqs.delete(id); });
      (m.chat || []).forEach(add);
    } else if (m.type === 'partial') {
      var t = thread(m.message.request_id);
      if (!t.msgs.has(m.message.id)) t.partial.set(m.message.id, m.message);
      if (m.message.request_id !== cur) return;
    } else if (m.type === 'agents') { agents = m; m.agents.forEach(function (a) { if (a.wait) a.wait.until = Date.now() + a.wait.left_ms; }); }
    if (m.type === 'patch') window.MemoryView.changed();
    draw();
  }

  // ---------- 起動 ----------
  var App = window.App = {
    showLogin: function (note) {
      window.WorkLive.stop();
      home = null; reqs.clear(); threads.clear(); sending = []; drafts = {}; cur = '';
      window.MemoryView.close(); $('timeline').replaceChildren(); $('list').replaceChildren(); $('input').value = '';
      $('appView').hidden = true; $('loginView').hidden = false;
      $('loginNote').textContent = note || ''; $('loginNote').hidden = !note;
    },
    start: function () {
      if (!window.Session.get()) { App.showLogin(); return; }
      $('loginView').hidden = true; $('appView').hidden = false;
      var id = decodeURIComponent(location.hash.slice(1));
      cur = /^REQ-/.test(id) ? id : '';
      $('appView').dataset.view = cur ? 'chat' : 'list';
      window.WorkLive.start({
        onMessage: onMessage,
        onAuthLost: function () { App.showLogin('ログインの期限が切れました。もう一度ログインしてください。'); },
        onStatus: function (st) { live = st.state === 'live'; $('conn').textContent = live ? '' : '再接続中'; $('conn').classList.toggle('off', !live); draw(); }
      });
    }
  };

  $('memBtn').addEventListener('click', function () { drafts[cur] = $('input').value; $('appView').dataset.view = 'chat'; window.MemoryView.open({ seat: seat, el: el, unitName: function (id) { var u = units.get(id); return u ? u.name : id; }, back: function () { window.MemoryView.close(); $('appView').dataset.view = 'list'; }, failed: failed }); });
  $('newBtn').addEventListener('click', function () { select(''); });
  $('backBtn').addEventListener('click', function () { drafts[cur] = $('input').value; $('appView').dataset.view = 'list'; });
  $('search').addEventListener('input', drawList);
  $('aiSel').addEventListener('change', draw);
  $('unitSel').addEventListener('change', function () {
    // 会話が1つだけの単位を選んだら、書きかけの文章ごと、その会話へ移る
    var u = unitNow(), only = u && u.single && [...reqs.values()].find(function (r) { return r.unit_id === u.id; }), typed = $('input').value;
    if (only) { $('unitSel').value = pick.unit || 'u_work_layer'; $('input').value = ''; select(only.id); if (typed) { $('input').value = typed; resize(); } }
    else drawAi(true);
    draw();
  });
  $('input').addEventListener('input', function () { resize(); draw(); });
  $('input').addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229 || matchMedia('(pointer: coarse)').matches) return;
    e.preventDefault(); submit();
  });
  $('composer').addEventListener('submit', function (e) {
    e.preventDefault();
    if ($('sendBtn').dataset.mode === 'stop') act('stop' + cur, 'wk_chat_stop', { request_id: cur }); else submit();
  });
  $('stopAll').addEventListener('click', function () { if (confirm('動いているAIをすべて止めます。よろしいですか？')) act('stopall', 'wk_stop', { all: true, reason: '本人による全停止' }); });
  $('doneBtn').addEventListener('click', function () { $('menu').open = false; act('done' + cur, 'wk_done', { request_id: cur }); });
  $('unitStopBtn').addEventListener('click', function () { var u = unitNow(); $('menu').open = false; if (u && confirm('「' + u.name + '」の作業をすべて止めます。よろしいですか？')) act('unitstop', 'wk_stop', { unit_id: u.id, reason: '本人による停止' }); });
  $('logoutBtn').addEventListener('click', function () { window.Auth.logout(); });
  document.addEventListener('click', function (e) { if (!$('menu').contains(e.target)) $('menu').open = false; });
  document.addEventListener('visibilitychange', draw);
  window.addEventListener('resize', resize);
  setInterval(function () { if (!document.hidden && home) draw(); }, 30000);

  window.Auth.init();
  App.start();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(function () {});
})();
