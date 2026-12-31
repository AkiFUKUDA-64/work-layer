// 作業層API 通信クライアントとセッション鍵管理
// ・接続先は config.js の BACKEND で決まる（gas / worker）。どちらも同じ形式の POST を受ける
// ・text/plain で POST する（GAS Webアプリは CORS プリフライトに答えられず、Worker でも余分な往復を避けられる）
// ・空の応答 = セッション無効 → 再ログイン
(function () {
  // 切り替え前の試用: ?backend=worker（または gas）を付けて開いた画面だけ接続先が変わる
  function backendName() {
    var m = /[?&]backend=(gas|worker)(?:&|$)/.exec(location.search);
    return m ? m[1] : (window.APP_CONFIG.BACKEND === 'worker' ? 'worker' : 'gas');
  }
  var name = backendName();
  var Backend = {
    name: name,
    isWorker: name === 'worker',
    isTrial: name !== (window.APP_CONFIG.BACKEND === 'worker' ? 'worker' : 'gas'),
    url: function () { return name === 'worker' ? window.APP_CONFIG.WORKER_URL.replace(/\/+$/, '') + '/' : window.APP_CONFIG.API_URL; }
  };

  // ログイン状態は接続先ごとに別に持つ（切り戻したとき、元の接続先のログインがそのまま使える）
  var STORE = Backend.isWorker ? 'worklayer_session_worker' : 'worklayer_session';
  var READS = { login: 1, logout: 1, wk_home: 1, wk_unit: 1, wk_records: 1, wk_graph: 1, wk_bridge_ops: 1, wk_bridge_rules: 1, wk_chat_open: 1, wk_memory_open: 1 };
  var RETRY_WAIT_MS = [300, 1200];

  var Session = {
    get: function () {
      try {
        var s = JSON.parse(localStorage.getItem(STORE) || 'null');
        if (s && /^[0-9a-f]{96}$/.test(s.key) && s.exp > Date.now()) return s;
      } catch (e) {}
      localStorage.removeItem(STORE);
      return null;
    },
    set: function (s) { localStorage.setItem(STORE, JSON.stringify({ key: s.key, exp: s.exp })); },
    clear: function () { localStorage.removeItem(STORE); }
  };

  function authError() {
    var e = new Error('ログインが必要です');
    e.auth = true;
    return e;
  }

  function newCommandId() {
    var a = new Uint8Array(12);
    crypto.getRandomValues(a);
    return 'c_' + Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }

  function post(payload) {
    return fetch(Backend.url(), {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: payload,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'follow'
    }).then(function (r) { return r.text(); });
  }

  function api(action, params, opts) {
    var body = { action: action, params: params || {} };
    if (opts && opts.force) body.force = true;
    if (action !== 'login') {
      var s = Session.get();
      if (!s) return Promise.reject(authError());
      body.key = s.key;
    }
    // Worker は command_id で二重実行を防ぐので、通信が切れても同じ操作を安全に送り直せる（GASでは再送しない）
    var retries = 0;
    if (Backend.isWorker && !READS[action]) {
      body.command_id = (opts && opts.commandId) || newCommandId();
      retries = RETRY_WAIT_MS.length;
    }
    var payload = JSON.stringify(body);

    function attempt(n) {
      return post(payload).catch(function () {
        if (n >= retries) throw new Error('作業層APIにつながりませんでした（通信状況を確かめてください）');
        return new Promise(function (res) { setTimeout(res, RETRY_WAIT_MS[n]); }).then(function () { return attempt(n + 1); });
      });
    }

    return attempt(0).then(function (text) {
      if (!text) {
        if (action !== 'login') Session.clear();
        throw authError();
      }
      var j;
      try { j = JSON.parse(text); } catch (e) { throw new Error('サーバーの応答を読めませんでした'); }
      if (!j.ok) throw new Error(j.error || 'エラーが起きました');
      return j.data;
    });
  }

  window.Session = Session;
  window.WorkBackend = Backend;
  window.newCommandId = newCommandId;
  window.api = api;
})();
