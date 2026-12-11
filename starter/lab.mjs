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
function build() {
  write('display/view.html','<!doctype html><meta charset=utf-8><h1>交接公示 7 号</h1>');
  write('display/check.html','<!doctype html><meta charset=utf-8><h1>公示校对 7 号</h1>');
  write('display/edit.html','<!doctype html><meta charset=utf-8><h1>公示文案编辑</h1><label>文案 <input id="draft" value="交接公示 7 号"></label><button id="save">采用</button><output id="status"></output><script>save.onclick=()=>statusLine().textContent=draft.value;function statusLine(){return document.querySelector("output")}</script>');
}
export async function start(port=0) {
  const display=await listen((req,res)=>{
    const path=new URL(req.url,'http://local').pathname;
    if (['/view','/check','/edit'].includes(path)) return asset(res,'display'+path+'.html','text/html');
    send(res,'入口不存在','text/plain',404);
  },port);
  const iframe = target => '<iframe title="交接公示" src="'+target+'"></iframe>';
  let partner;
  const portal = (req,res) => {
    const path=new URL(req.url,'http://local').pathname;
    const target=path==='/relay' ? partner.url+'/view' : display.url+(['/', '/relay'].includes(path)?'/view':path);
    send(res,'<!doctype html><meta charset=utf-8><h1>联屏对照</h1>'+iframe(target));
  };
  const trusted=await listen(portal,port?port+1:0);
  partner=await listen(portal,port?port+2:0);
  const other=await listen(portal,port?port+3:0);
  return {url:display.url, trusted:trusted.url, partner:partner.url, other:other.url, servers:[display.server,trusted.server,partner.server,other.server]};
}
if (process.argv[1]?.endsWith('/lab.mjs')) {
  if (process.argv[2] === 'build') build();
  else console.log((await start(Number(process.env.PORT || 4173))).url);
}
