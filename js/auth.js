// Google Identity Services ログイン → IDトークンを作業層APIへ渡してセッション鍵を取得
(function () {
  var started = Date.now();

  function msg(cls, text) {
    var el = document.getElementById('loginMsg');
    if (!el) return;
    el.className = cls || 'muted small';
    el.textContent = text || '';
  }

  function onCredential(resp) {
    msg('muted small', 'ログインしています…');
    window.api('login', { credential: resp.credential })
      .then(function (d) {
        window.Session.set(d);
        msg('muted small', '');
        window.App.start();
      })
      .catch(function (e) {
        msg('wl-error', e.auth || e.message === 'login failed'
          ? 'ログインできませんでした。許可されたアカウントか確かめてもう一度お試しください。'
          : e.message);
      });
  }

  function init() {
    if (!(window.google && google.accounts && google.accounts.id)) {
      if (Date.now() - started > 15000) {
        msg('wl-error', 'Googleログインを読み込めませんでした。通信状況を確かめて開き直してください。');
        return;
      }
      setTimeout(init, 150);
      return;
    }
    google.accounts.id.initialize({
      client_id: window.APP_CONFIG.CLIENT_ID,
      callback: onCredential,
      auto_select: false,
      cancel_on_tap_outside: true,
      itp_support: true
    });
    var btn = document.getElementById('gsiBtn');
    if (btn) {
      google.accounts.id.renderButton(btn, {
        type: 'standard', theme: 'outline', size: 'large', text: 'signin_with', shape: 'pill', locale: 'ja', width: 280
      });
    }
  }

  function logout() {
    var done = function () {
      window.Session.clear();
      if (window.google && google.accounts && google.accounts.id) google.accounts.id.disableAutoSelect();
      window.App.showLogin();
    };
    window.api('logout').then(done, done);
  }

  window.Auth = { init: init, logout: logout };
})();
