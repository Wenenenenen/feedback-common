import {createServer} from 'node:http';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {once} from 'node:events';
const directory = process.env.DIST_DIR || 'dist';
function write(name, body) {
  const file = join(directory,name);
  mkdirSync(file.slice(0,file.lastIndexOf('/')), {recursive:true});
  writeFileSync(file, body);
}
function send(response, body, type = 'text/html', code = 200) {
  response.writeHead(code, {'Content-Type': type+'; charset=utf-8', 'Cache-Control':'no-store'});
  response.end(body);
}
function asset(response, name, type) {
  try { send(response,readFileSync(join(directory,name)),type); }
  catch { send(response,'资源不存在','text/plain',404); }
}
async function listen(handle, port = 0) {
  const server = createServer(handle).listen(port,'127.0.0.1');
  await once(server,'listening');
  return {server,url:'http://127.0.0.1:'+server.address().port};
}
function build() {
  for (const [room,title] of [['north','北厅导览'],['south','南厅导览'],['work','换展工作单']]) {
    write(room+'/index.html','<!doctype html><meta charset=utf-8><h1>'+title+'</h1><p id="label"></p><script src="/'+room+'/label.js"></script><script>navigator.serviceWorker.register("/service.js")</script>');
    write(room+'/label.js','label.textContent='+JSON.stringify(room==='work'?'内部排演第 6 稿':room==='north'?'北厅展品 N-17':'南厅展品 S-32'));
  }
  write('shared/service.js', `
const key='exhibit-v1';
const roomPattern= /^\\/(north|south)\\//;
function roomOf(url) {
  const path = new URL(url).pathname;
  const match = path.match(roomPattern);
  return match ? match[1] : null;
}
function offlinePage(room) {
  const title = room === 'north' ? '北厅导览' : room === 'south' ? '南厅导览' : '展厅导览';
  return new Response(
    '<!doctype html><meta charset=utf-8><h1>' + title + '</h1><p>暂无离线内容，请联网后再访问。</p>',
    {status: 503, headers: {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'}}
  );
}
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil((async () => {
  const cache = await caches.open(key);
  // 旧版缓存中已备好的展厅原样迁入新缓存；工作单不属于离线内容，一律不迁移
  const names = await caches.keys();
  for (const name of names) {
    if (name === key) continue;
    const old = await caches.open(name);
    for (const request of await old.keys()) {
      if (roomOf(request.url) && (await cache.match(request)) === undefined) {
        await cache.put(request, await old.match(request));
      }
    }
    await caches.delete(name);
  }
  await self.clients.claim();
})()));
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET' || new URL(event.request.url).origin !== self.location.origin) return;
  const room = roomOf(event.request.url);
  if (!room) return; // 换展工作单等非导览资源不参与离线缓存
  event.respondWith((async () => {
    const cache = await caches.open(key);
    try {
      const response = await fetch(event.request);
      if (response.ok) await cache.put(event.request, response.clone());
      return response;
    } catch {
      // 断网：只展示已缓存（即已备好）且地址完全对得上的本厅资源，不再回退到其他展厅
      const hit = await cache.match(event.request);
      if (hit) return hit;
      if (event.request.mode === 'navigate') return offlinePage(room);
      return Response.error();
    }
  })());
});`);
}
export function start(port=0) {
  return listen((req,res) => {
    const pathname=new URL(req.url,'http://local').pathname;
    const route=pathname.match(/^\/(north|south|work)\/(label\.js)?$/);
    if (route) return asset(res,route[1]+'/'+(route[2]||'index.html'),route[2]?'text/javascript':'text/html');
    if (pathname==='/service.js') return asset(res,'shared/service.js','text/javascript');
    send(res,'入口不存在','text/plain',404);
  },port);
}
if (process.argv[1]?.endsWith('/lab.mjs')) {
  if (process.argv[2] === 'build') build();
  else console.log((await start(Number(process.env.PORT || 4173))).url);
}
