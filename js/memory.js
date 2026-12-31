// 記憶の画面。つながり（担当どうしの共有の強さ）・索引・候補を1つずつ出す。本人は読むだけで、書き手はムニン。
(function () {
  var NS = 'http://www.w3.org/2000/svg', ctx = null, data = null, tab = 'graph', picked = '', query = '', timer = 0, texts = {}, refill = null;
  var box = function () { return document.getElementById('memView'); };

  function svg(tag, attrs, kids) {
    var n = document.createElementNS(NS, tag);
    Object.keys(attrs || {}).forEach(function (k) { if (attrs[k] != null) n.setAttribute(k, attrs[k]); });
    (kids || []).forEach(function (c) { n.append(c); });
    return n;
  }
  var label = function (ai) { return ctx.seat(ai).label; };
  var sum = function (id) { var m = data.memories.find(function (x) { return x.id === id; }); return m ? m.summary : id; };

  /** 線の太さ＝共有の強さ（0〜1）。点線＝同じ単位の担当だが、まだ使用記録がない組 */
  function graph() {
    var el = ctx.el, ais = data.ais, W = 520, H = 400, cx = W / 2, cy = H / 2 - 4, at = {};
    var strong = data.ai_edges.filter(function (e) { return e.measured; }).sort(function (a, b) { return b.strength - a.strength; });
    var edges = data.ai_edges.filter(function (e) { return (e.measured || !strong.length || picked) && (!picked || e.a === picked || e.b === picked); });
    ais.forEach(function (a, i) { var r = -Math.PI / 2 + i * 2 * Math.PI / ais.length; at[a.id] = [cx + 165 * Math.cos(r), cy + 138 * Math.sin(r)]; });
    var pic = svg('svg', { viewBox: '0 0 ' + W + ' ' + H, class: 'mem-graph', role: 'group', 'aria-label': '担当どうしの記憶の共有' });
    edges.forEach(function (e) {
      var p = at[e.a], q = at[e.b], tip = label(e.a) + ' と ' + label(e.b) + ': ' + (e.measured ? '強さ ' + e.strength.toFixed(2) : '未計測（同じ単位の担当）');
      pic.append(svg('line', { x1: p[0], y1: p[1], x2: q[0], y2: q[1], class: e.measured ? 'edge' : 'edge none', 'stroke-width': e.measured ? (1.5 + e.strength * 8).toFixed(1) : 1 }));
      var hit = svg('line', { x1: p[0], y1: p[1], x2: q[0], y2: q[1], class: 'hit' }, [svg('title', {}, [tip])]);
      pic.append(hit);
      if (e.measured && (picked || strong.indexOf(e) < 3)) pic.append(svg('text', { x: (p[0] + q[0]) / 2, y: (p[1] + q[1]) / 2 - 10, class: 'val' }, [e.strength.toFixed(2)]));
    });
    ais.forEach(function (a) {
      var p = at[a.id], g = svg('g', { class: 'node' + (picked === a.id ? ' on' : ''), tabindex: 0, role: 'button', 'aria-pressed': picked === a.id, 'data-ai': a.id }, [
        svg('circle', { cx: p[0], cy: p[1], r: 24, class: 'hit' }), svg('circle', { cx: p[0], cy: p[1], r: 7 }),
        svg('text', { x: p[0], y: p[1] < cy - 10 ? p[1] - 15 : p[1] + 24 }, [label(a.id)])]);
      var pick = function () { picked = picked === a.id ? '' : a.id; draw(); };
      g.addEventListener('click', pick);
      g.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
      pic.append(g);
    });
    var used = picked ? data.memories.filter(function (m) { return m.used_by.indexOf(picked) >= 0; }) : [];
    var rows = edges.filter(function (e) { return e.measured; }).sort(function (a, b) { return b.strength - a.strength; });
    return el('div', {}, [
      el('p', { cls: 'mem-lead', text: strong.length ? '線が太いほど、最近同じ記憶を使っています。担当を選ぶと内訳が出ます。' : data.measured ? '同じ記憶を2つ以上の担当が使うと、つながりが線で出ます。点線は同じ単位の担当です。' : 'まだ使用記録がありません。AIが記憶を開くと、ここに強さが出ます。点線は同じ単位の担当です。' }),
      pic,
      rows.length ? el('table', { cls: 'mem-table' }, [el('caption', { text: '共有の強さ（0〜1）' })].concat(rows.map(function (e) { return el('tr', {}, [el('td', { text: label(e.a) + ' ― ' + label(e.b) }), el('td', { text: e.strength.toFixed(2) })]); }))) : null,
      picked ? el('h3', { text: label(picked) + 'が使った記憶' }) : null,
      picked ? (used.length ? el('ul', { cls: 'mem-used' }, used.map(function (m) { return el('li', { text: m.id + ' ' + m.summary }); })) : el('p', { cls: 'mem-lead', text: 'まだありません。' })) : null,
      el('p', { cls: 'mem-lead', text: '強さは、同じ記憶をどれだけ同じくらい使ったかです。使った記録の重みは14日で半分になります。' })
    ]);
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
      list.replaceChildren.apply(list, hit.length ? hit.map(function (m) { return item(m, [m.id, ctx.unitName(m.unit_id), m.updated, m.used_by.length ? '使用: ' + m.used_by.map(label).join('・') : '未使用'].join(' ・ ')); }) : [el('p', { cls: 'mem-lead', text: q ? '見つかりません' : 'まだ記憶がありません。' })]);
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
    var el = ctx.el, v = box(), old = v.querySelector('.scroll'), top = old ? old.scrollTop : 0, act = document.activeElement, focus = act && v.contains(act) ? (act.dataset.ai ? '[data-ai="' + act.dataset.ai + '"]' : act.dataset.tab ? '[data-tab="' + act.dataset.tab + '"]' : '') : '';
    var open = [...v.querySelectorAll('details[open]')].map(function (d) { return d.dataset.id; });
    var tabs = [['graph', 'つながり'], ['index', '索引' + (data ? ' ' + data.memories.filter(function (m) { return m.updated; }).length : '')], ['cand', '候補' + (data ? ' ' + data.candidates.length : '')]];
    var back = el('button', { type: 'button', cls: 'icon back', 'aria-label': '一覧へ戻る', onclick: ctx.back }, [svg('svg', { viewBox: '0 0 24 24' }, [svg('path', { d: 'm15 18-6-6 6-6' })])]);
    v.replaceChildren(
      el('header', { cls: 'head' }, [back, el('div', { cls: 'head-title', text: '記憶' })]),
      el('div', { cls: 'mem-tabs', role: 'tablist' }, tabs.map(function (t) { return el('button', { type: 'button', role: 'tab', 'aria-selected': String(tab === t[0]), 'data-tab': t[0], text: t[1], onclick: function () { tab = t[0]; draw(); } }); })),
      el('div', { cls: 'scroll' }, [el('div', { cls: 'timeline' }, [!data ? el('p', { cls: 'mem-lead', text: '読み込み中…' }) : tab === 'graph' ? graph() : tab === 'index' ? index() : candidates()])])
    );
    open.forEach(function (id) { var d = v.querySelector('details[data-id="' + id + '"]'); if (d) d.open = true; });
    v.querySelector('.scroll').scrollTop = top;
    if (focus && v.querySelector(focus)) v.querySelector(focus).focus();
  }
  function load() {
    return window.api('wk_graph', {}).then(function (d) {
      if (!ctx) return;
      data = d; data.candidates = d.candidates || [];
      texts = {};
      // 検索の入力中は入力欄を作り直さない（変換中の文字が消えるため）
      if (tab === 'index' && document.activeElement && document.activeElement.classList.contains('mem-search')) refill(); else draw();
    }, function (e) { if (!ctx) return; if (e.auth) ctx.failed(e); else if (!data) box().querySelector('.timeline').textContent = e.message; });
  }

  window.MemoryView = {
    open: function (c) { ctx = c; box().hidden = false; document.getElementById('chatView').hidden = true; draw(); load(); },
    close: function () { if (!ctx) return; ctx = null; data = null; texts = {}; picked = ''; query = ''; clearTimeout(timer); box().replaceChildren(); box().hidden = true; document.getElementById('chatView').hidden = false; },
    changed: function () { if (ctx) { clearTimeout(timer); timer = setTimeout(load, 500); } }
  };
})();
