// Service Worker：作業層PWAの静的ファイルのみキャッシュする（GAS API・Googleログイン・中継/eventsは素通し）。
var CACHE = 'worklayer-v4';
var ASSETS = [
  './',
  'index.html',
  'config.js?v=4',
  'js/api.js?v=4',
  'js/events.js?v=4',
  'js/live.js?v=4',
  'js/auth.js?v=4',
  'js/ops.js?v=4',
  'js/work.js?v=4',
  'js/app.js?v=4',
  'css/app.css?v=4',
  'manifest.webmanifest',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png'
];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) {
    return c.addAll(ASSETS.map(function (u) { return new Request(u, { cache: 'reload' }); }));
  }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return /^worklayer-/.test(k) && k !== CACHE; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

function keyOf(req) { return req.mode === 'navigate' ? 'index.html' : req; }

function fromNetwork(req) {
  return fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' }).then(function (res) {
    if (res.ok) {
      var copy = res.clone();
      caches.open(CACHE).then(function (c) { c.put(keyOf(req), copy); });
    }
    return res;
  });
}

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (/\/version\.json$/.test(url.pathname)) return;

  e.respondWith(caches.match(keyOf(req), { ignoreSearch: req.mode === 'navigate' }).then(function (hit) {
    if (hit) {
      if (!url.searchParams.has('v')) e.waitUntil(fromNetwork(req).catch(function () {}));
      return hit;
    }
    return fromNetwork(req).catch(function () { return caches.match(keyOf(req), { ignoreSearch: true }); });
  }));
});

self.addEventListener('message', function (e) {
  if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting();
});
