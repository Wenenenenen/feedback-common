
const key='exhibit-v0';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  if (event.request.method!=='GET' || new URL(event.request.url).origin!==self.location.origin) return;
  event.respondWith((async () => {
    const cache=await caches.open(key);
    try {
      const response=await fetch(event.request);
      if (response.ok) await cache.put(event.request,response.clone());
      return response;
    } catch {
      return (await cache.match(event.request)) || (await cache.match('/north/')) || Response.error();
    }
  })());
});