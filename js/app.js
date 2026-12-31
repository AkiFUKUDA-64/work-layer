// 作業層PWA 起動・ログイン切替・ログアウト・Service Worker登録
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var VIEWS = ['bootView', 'loginView', 'appView'];

  function only(id) {
    VIEWS.forEach(function (v) {
      var el = $(v);
      if (el) el.classList.toggle('hidden', v !== id);
    });
  }

  function showLogin(note) {
    only('loginView');
    if ($('logoutBtn')) $('logoutBtn').classList.add('hidden');
    if ($('loginNote')) {
      $('loginNote').textContent = note || '';
      $('loginNote').classList.toggle('hidden', !note);
    }
  }

  function start() {
    var s = window.Session && window.Session.get();
    if (!s) { showLogin(); return; }
    only('appView');
    if ($('logoutBtn')) $('logoutBtn').classList.remove('hidden');
    if (window.WorkLayer) window.WorkLayer.open();
  }

  window.App = { start: start, showLogin: showLogin };

  document.addEventListener('DOMContentLoaded', function () {
    if ($('headerVer') && typeof APP_VERSION !== 'undefined') {
      $('headerVer').textContent = APP_VERSION;
    }
    if ($('logoutBtn')) {
      $('logoutBtn').addEventListener('click', function () { window.Auth.logout(); });
    }
    window.Auth.init();
    start();
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('sw.js').catch(function () {});
    }
  });
})();
