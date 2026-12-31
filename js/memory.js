// 記憶の画面。つながり（サイドチャットどうしの共有の強さ）・事実・索引・候補を1つずつ出す。本人は読むだけで、書き手はムニン。
(function () {
  var NS = 'http://www.w3.org/2000/svg', ctx = null, data = null, tab = 'graph', picked = '', query = '', timer = 0, texts = {}, refill = null, when = '', ended = false;
  var box = function () { return document.getElementById('memView'); };

  function svg(tag, attrs, kids) {
    var n = document.createElementNS(NS, tag);
    Object.keys(attrs || {}).forEach(function (k) { if (attrs[k] != null) n.setAttribute(k, attrs[k]); });
    (kids || []).forEach(function (c) { n.append(c); });
    return n;
  }
  var label = function (ai) { return ctx.seat(ai).label; };
  var name = function (id) { return ctx.unitName(id) || id; };
  var sum = function (id) { var m = data.memories.find(function (x) { return x.id === id; }); return m ? m.summary : id; };

  /** 点＝サイドチャット（案件）。線の太さ＝同じ記憶を使った強さ（0〜1）。点線＝片方で書いた記憶を、もう片方が使った */
  function graph() {
    var el = ctx.el, edges = data.chat_edges, W = 520, H = 400, cx = W / 2, cy = H / 2 - 4, at = {}, on = {};
    edges.forEach(function (e) { on[e.a] = on[e.b] = true; });
    var linked = data.chats.filter(function (c) { return on[c.id]; }), alone = data.chats.filter(function (c) { return !on[c.id] && (c.written || c.used.length); });
    if (!data.chats.some(function (c) { return c.id === picked; })) picked = '';
    var shown = edges.filter(function (e) { return !picked || e.a === picked || e.b === picked; });
    var strong = edges.filter(function (e) { return e.measured; }).sort(function (a, b) { return b.strength - a.strength; });
    var worth = function (e) { return e.measured ? '強さ ' + e.strength.toFixed(2) : '受け渡しのみ'; }, pair = function (e) { return name(e.a) + ' ― ' + name(e.b); };
    linked.forEach(function (c, i) { var r = -Math.PI / 2 + i * 2 * Math.PI / linked.length; at[c.id] = [cx + 165 * Math.cos(r), cy + 138 * Math.sin(r)]; });
    var pic = svg('svg', { viewBox: '0 0 ' + W + ' ' + H, class: 'mem-graph', role: 'group', 'aria-label': 'サイドチャットどうしの記憶の共有' });
    shown.forEach(function (e) {
      var p = at[e.a], q = at[e.b];
      pic.append(svg('line', { x1: p[0], y1: p[1], x2: q[0], y2: q[1], class: e.measured ? 'edge' : 'edge none', 'stroke-width': e.measured ? (1.5 + e.strength * 8).toFixed(1) : 1.5 }));
      pic.append(svg('line', { x1: p[0], y1: p[1], x2: q[0], y2: q[1], class: 'hit' }, [svg('title', {}, [pair(e) + ': ' + worth(e)])]));
      if (e.measured && (picked || strong.indexOf(e) < 3)) pic.append(svg('text', { x: (p[0] + q[0]) / 2, y: (p[1] + q[1]) / 2 - 10, class: 'val' }, [e.strength.toFixed(2)]));
    });
    var pick = function (id) { picked = picked === id ? '' : id; draw(); };
    linked.forEach(function (c) {
      var p = at[c.id], g = svg('g', { class: 'node' + (picked === c.id ? ' on' : ''), tabindex: 0, role: 'button', 'aria-pressed': picked === c.id, 'data-chat': c.id }, [
        svg('circle', { cx: p[0], cy: p[1], r: 24, class: 'hit' }), svg('circle', { cx: p[0], cy: p[1], r: 7 }),
        svg('text', { x: p[0], y: p[1] < cy - 10 ? p[1] - 15 : p[1] + 24 }, [c.name.length > 12 ? c.name.slice(0, 11) + '…' : c.name, svg('title', {}, [c.name])])]);
      g.addEventListener('click', function () { pick(c.id); });
      g.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(c.id); } });
      pic.append(g);
    });
    var used = picked ? data.memories.filter(function (m) { return m.used_in.indexOf(picked) >= 0; }) : [];
    var rows = shown.slice().sort(function (a, b) { return (b.strength || 0) - (a.strength || 0); });
    return el('div', {}, [
      el('p', { cls: 'mem-lead', text: edges.length ? '線が太いほど、2つのサイドチャットが最近同じ記憶を使っています。点線は、片方で書いた記憶をもう片方が使った組です。選ぶと内訳が出ます。' : 'まだサイドチャットどうしのつながりはありません。別のサイドチャットで書いた記憶を使うと、ここに線が出ます。' }),
      edges.length ? pic : null,
      rows.length ? el('table', { cls: 'mem-table' }, [el('caption', { text: '共有の強さ（0〜1）' })].concat(rows.map(function (e) { return el('tr', {}, [el('td', { text: pair(e) }), el('td', { text: e.measured ? e.strength.toFixed(2) : '受け渡しのみ' })]); }))) : null,
      picked ? el('h3', { text: name(picked) + 'で使った記憶' }) : null,
      picked ? (used.length ? el('ul', { cls: 'mem-used' }, used.map(function (m) { return el('li', { text: m.id + ' ' + m.summary + (m.used_by.length ? '（' + m.used_by.map(label).join('・') + '）' : '') }); })) : el('p', { cls: 'mem-lead', text: 'まだありません。' })) : null,
      alone.length ? el('p', { cls: 'mem-lead', text: 'ほかとつながっていないサイドチャット: ' + alone.map(function (c) { return c.name; }).join('、') }) : null,
      data.unplaced_usage ? el('p', { cls: 'mem-lead', text: 'どのサイドチャットか分からない古い使用記録が' + data.unplaced_usage + '件あります（強さには入れていません）。' }) : null,
      el('p', { cls: 'mem-lead', text: '強さは、同じ記憶をどれだけ同じくらい使ったかです。使った記録の重みは14日で半分になります。' })
    ]);
  }

  /** 事実（補助索引）。はじめは今日有効なものだけ。日付を変えるとその時点、チェックで終わったものも出す */
  function facts() {
    var el = ctx.el, list = el('div'), today = data.today;
    var fill = function () {
      var day = when || today;
      var hit = data.facts.filter(function (x) { return x.valid_from !== x.valid_to && (ended || (x.valid_from <= day && (!x.valid_to || x.valid_to > day))); })
        .sort(function (a, b) { return a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : a.valid_from < b.valid_from ? 1 : -1; });
      list.replaceChildren.apply(list, hit.length ? hit.map(function (x) {
        var past = x.valid_to && x.valid_to <= day, next = x.valid_from > day, last = x.valid_to ? new Date(Date.parse(x.valid_to) - 864e5).toISOString().slice(0, 10) : '';
        var show = function (kind, id) { return kind === '単位' ? name(id) : kind === 'AI' ? label(id) : id; };
        return el('div', { cls: 'mem-item mem-fact' + (past ? ' past' : ''), 'data-fact': x.id }, [
          el('span', { text: (past ? '終了: ' : next ? 'これから: ' : '') + show(x.subject_kind, x.subject) + ' ― ' + (x.topic || x.predicate) + ': ' + show(x.object_kind, x.object) }),
          el('small', { text: [x.predicate, x.valid_from + '〜' + last, '根拠 ' + x.source.join('・'), '信頼度 ' + Math.round(x.confidence * 100) + '%'].join(' ・ ') })
        ]);
      }) : [el('p', { cls: 'mem-lead', text: data.facts.length ? 'この日に有効な事実はありません。' : 'まだ事実がありません。ムニンが記憶から書き出します。' })]);
    };
    var date = el('input', { type: 'date', 'aria-label': 'いつの時点', 'data-when': '1', onchange: function (e) { when = e.target.value; fill(); } });
    date.value = when || today;
    var box = el('input', { type: 'checkbox', 'data-ended': '1', onchange: function (e) { ended = e.target.checked; fill(); } });
    box.checked = ended;
    fill();
    return el('div', {}, [el('p', { cls: 'mem-lead', text: '記憶から書き出した、期間つきの事実です。終わったものも消さずに残します。' }),
      el('div', { cls: 'mem-when' }, [el('label', {}, [el('span', { text: '時点 ' }), date]), el('label', {}, [box, el('span', { text: ' 終わったもの・これからのものも出す' })])]), list]);
  }

  function item(x, meta, extra) {
    var el = ctx.el, body = el('div', { cls: 'mem-body', text: texts[x.id] || '' });
    return el('details', { cls: 'mem-item', 'data-id': x.id, ontoggle: function (e) {
      if (!e.target.open || texts[x.id]) return;
      body.textContent = '読み込み中…';
      window.api('wk_memory_open', { id: x.id }).then(function (d) { texts[x.id] = d.text; body.textContent = d.text; }, function (err) { body.textContent = err.message; });
    } }, [el('summary', {}, [el('span', { text: x.summary }), el('small', { text: meta })]), extra || null, body]);
  }
  function index() {
    var el = ctx.el, q = query.trim().toLowerCase(), list = el('div');
    var fill = function () {
      q = query.trim().toLowerCase();
      var hit = data.memories.filter(function (m) { return m.updated && (!q || (m.id + ' ' + m.summary + ' ' + ctx.unitName(m.unit_id)).toLowerCase().indexOf(q) >= 0); })
        .sort(function (a, b) { return a.updated < b.updated ? 1 : a.updated > b.updated ? -1 : a.id < b.id ? 1 : -1; });
      list.replaceChildren.apply(list, hit.length ? hit.map(function (m) { return item(m, [m.id, ctx.unitName(m.unit_id), m.updated, m.used_in.length ? '使用: ' + m.used_in.map(name).join('・') : '未使用'].concat(m.past ? ['過去の記憶'] : []).join(' ・ ')); }) : [el('p', { cls: 'mem-lead', text: q ? '見つかりません' : 'まだ記憶がありません。' })]);
    };
    var input = el('input', { type: 'search', placeholder: '記憶を検索', 'aria-label': '記憶を検索', cls: 'mem-search', oninput: function (e) { query = e.target.value; fill(); } });
    input.value = query;
    refill = fill;
    fill();
    return el('div', {}, [input, list]);
  }
  function candidates() {
    var el = ctx.el;
    return el('div', {}, [el('p', { cls: 'mem-lead', text: '各AIが出した候補です。残すかどうかはムニンが決めて書きます。' })].concat(
      data.candidates.length ? data.candidates.map(function (c) { return item(c, [c.id, ctx.unitName(c.unit_id), c.by ? label(c.by) : '', c.at].concat(c.target_id ? ['更新先 ' + c.target_id + ' ' + sum(c.target_id)] : []).join(' ・ ')); }) : [el('p', { cls: 'mem-lead', text: '待っている候補はありません。' })]));
  }

  function draw() {
    var el = ctx.el, v = box(), old = v.querySelector('.scroll'), top = old ? old.scrollTop : 0, act = document.activeElement, focus = act && v.contains(act) ? (act.dataset.chat ? '[data-chat="' + act.dataset.chat + '"]' : act.dataset.tab ? '[data-tab="' + act.dataset.tab + '"]' : '') : '';
    var open = [...v.querySelectorAll('details[open]')].map(function (d) { return d.dataset.id; });
    var tabs = [['graph', 'つながり'], ['facts', '事実' + (data ? ' ' + data.facts.filter(function (x) { return x.tense === '今'; }).length : '')], ['index', '索引' + (data ? ' ' + data.memories.filter(function (m) { return m.updated; }).length : '')], ['cand', '候補' + (data ? ' ' + data.candidates.length : '')]];
    var back = el('button', { type: 'button', cls: 'icon back', 'aria-label': '一覧へ戻る', onclick: ctx.back }, [svg('svg', { viewBox: '0 0 24 24' }, [svg('path', { d: 'm15 18-6-6 6-6' })])]);
    v.replaceChildren(
      el('header', { cls: 'head' }, [back, el('div', { cls: 'head-title', text: '記憶' })]),
      el('div', { cls: 'mem-tabs', role: 'tablist' }, tabs.map(function (t) { return el('button', { type: 'button', role: 'tab', 'aria-selected': String(tab === t[0]), 'data-tab': t[0], text: t[1], onclick: function () { tab = t[0]; draw(); } }); })),
      el('div', { cls: 'scroll' }, [el('div', { cls: 'timeline' }, [!data ? el('p', { cls: 'mem-lead', text: '読み込み中…' }) : tab === 'graph' ? graph() : tab === 'facts' ? facts() : tab === 'index' ? index() : candidates()])])
    );
    open.forEach(function (id) { var d = v.querySelector('details[data-id="' + id + '"]'); if (d) d.open = true; });
    v.querySelector('.scroll').scrollTop = top;
    if (focus && v.querySelector(focus)) v.querySelector(focus).focus();
  }
  function load() {
    return window.api('wk_graph', {}).then(function (d) {
      if (!ctx) return;
      data = d; data.candidates = d.candidates || [];
      // 前の版のサーバーにつないだときは、つながりと事実が空になるだけで、索引と候補は読める
      data.chats = d.chats || []; data.chat_edges = d.chat_edges || []; data.facts = d.facts || [];
      data.memories.forEach(function (m) { m.used_in = m.used_in || []; });
      texts = {};
      // 検索の入力中は入力欄を作り直さない（変換中の文字が消えるため）
      if (tab === 'index' && document.activeElement && document.activeElement.classList.contains('mem-search')) refill(); else draw();
    }, function (e) { if (!ctx) return; if (e.auth) ctx.failed(e); else if (!data) box().querySelector('.timeline').textContent = e.message; });
  }

  window.MemoryView = {
    open: function (c) { ctx = c; box().hidden = false; document.getElementById('chatView').hidden = true; draw(); load(); },
    close: function () { if (!ctx) return; ctx = null; data = null; texts = {}; picked = ''; query = ''; when = ''; ended = false; clearTimeout(timer); box().replaceChildren(); box().hidden = true; document.getElementById('chatView').hidden = false; },
    changed: function () { if (ctx) { clearTimeout(timer); timer = setTimeout(load, 500); } }
  };
})();
