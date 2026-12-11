import {createServer} from 'node:http';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {once} from 'node:events';
const directory = 'dist';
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
const rows = {east:[12,6,'调度碰头记录 E-41'],west:[18,4,'调度碰头记录 W-73']};
function build() {
  for (const [district,[base,extra,notes]] of Object.entries(rows)) {
    write('common/'+district+'.js','export default '+JSON.stringify({base,extra,notes})+';');
    for (const edition of ['counter','desk']) {
      const markup='<!doctype html><meta charset=utf-8><h1>'+district+' '+edition+'</h1><label>份数 <input id="qty" type="number" value="2"></label><button id="check">计算</button><output id="result"></output><script type="module" src="entry.js"></script>';
      write(edition+'/'+district+'/index.html',markup);
      write(edition+'/'+district+'/entry.js','import row from "/common/'+district+'.js";check.onclick=()=>result.textContent=(Number(qty.value)*row.base)+'+JSON.stringify(edition==='desk'?' / ':'')+'+('+JSON.stringify(edition)+'==="desk" ? row.extra+" / "+row.notes : "");');
    }
  }
}
export function start(port=0) {
  return listen((req,res) => {
    const path=new URL(req.url,'http://local').pathname;
    const route=path.match(/^\/(counter|desk)\/(east|west)\/(entry\.js)?$/);
    if (route) return asset(res,route[1]+'/'+route[2]+'/'+(route[3]||'index.html'),route[3]?'text/javascript':'text/html');
    if (/^\/common\/(east|west)\.js$/.test(path)) return asset(res,path.slice(1),'text/javascript');
    asset(res,'counter/east/index.html','text/html');
  },port);
}
if (process.argv[1]?.endsWith('/lab.mjs')) {
  if (process.argv[2] === 'build') build();
  else console.log((await start(Number(process.env.PORT || 4173))).url);
}
