// 只负责应用外壳（页面与脚本）的离线可用性，标本数据一律不经过本缓存：
// 标本正文仅由页面上的「离线袋」CacheStorage 按夹号单独保存。
const SHELL = '标本架外壳-v1';
const SHELL_ASSETS = ['./', './index.html', './app.js'];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(SHELL)
      .then(cache => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== SHELL && k.startsWith('标本架外壳')).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  // 标本数据（data/*.json）忽略，保持网络直达；离线时由页面自行查「离线袋」。
  if (url.origin !== self.location.origin || url.pathname.includes('/data/')) return;
  if (event.request.mode !== 'navigate' && !SHELL_ASSETS.some(a => url.pathname.endsWith(a.replace('./', '/')))) return;
  event.respondWith(
    caches.match(event.request, { ignoreSearch: true, cacheName: SHELL }).then(hit => {
      if (hit) return hit;
      return fetch(event.request).then(resp => {
        const copy = resp.clone();
        caches.open(SHELL).then(cache => cache.put(event.request, copy));
        return resp;
      });
    })
  );
});
