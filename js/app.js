// 作業層PWA 起動・ログイン切替・ログアウト・Service Worker登録・自動同期制御
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var VIEWS = ['bootView', 'loginView', 'appView'];

  function only(id) {
    VIEWS.forEach(function (v) {
      var el = $(v);
      if (el) el.classList.toggle('hidden', v !== id);
    });
  }

  function setSyncChip(text, isLive) {
    var el = $('headerSync');
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('hidden', !text);
    el.classList.toggle('is-live', !!isLive);
  }

  function showLogin(note) {
    if (window.WorkEvents) window.WorkEvents.stop();
    if (window.WorkLive) window.WorkLive.stop();
    if (window.WorkLayer && window.WorkLayer.clearCache) window.WorkLayer.clearCache();
    setSyncChip('', false);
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
    if (window.WorkBackend.isWorker) {
      window.WorkLive.start({
        onMessage: function (m) { window.WorkLayer.onLive(m); },
        onFallback: function () { window.WorkLayer.onRelayEvent(); },
        onAuthLost: function () { showLogin('ログインの期限が切れました。もう一度ログインしてください。'); },
        onStatus: function (st) {
          var trial = window.WorkBackend.isTrial ? '試用: ' : '';
          setSyncChip(trial + (st.state === 'live' ? '即時同期' : '再接続中'), st.state === 'live');
        }
      });
    } else if (window.WorkEvents) {
      window.WorkEvents.start({
        onChange: function (ev) {
          if (window.WorkLayer && window.WorkLayer.onRelayEvent) {
            window.WorkLayer.onRelayEvent(ev);
          }
        },
        onStatus: function (st) {
          if (!st || !st.enabled) { setSyncChip('', false); return; }
          if (st.state === 'live') setSyncChip('自動同期', true);
          else if (st.state === 'retrying') setSyncChip('再接続中', false);
        }
      });
    }
  }

  window.App = { start: start, showLogin: showLogin, setSyncChip: setSyncChip };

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
