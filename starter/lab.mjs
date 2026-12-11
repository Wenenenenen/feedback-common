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
import {createHash} from 'node:crypto';
function build() {
  for (const [version,multiplier,color] of [['v1',7,'navy'],['v2',9,'teal']]) {
    const script = 'document.querySelector("#confirm").onclick=()=>result.textContent="'+version+' / "+(Number(qty.value)*'+multiplier+');';
    const sheet = 'output{display:block;color:'+color+'}';
    const digest = body => 'sha256-'+createHash('sha256').update(body).digest('base64');
    write(version+'/rate.js',script);
    write(version+'/ink.css',sheet);
    write(version+'/manifest.json',JSON.stringify({'rate.js':digest(script),'ink.css':digest(sheet)}));
    write(version+'/index.html','<!doctype html><meta charset=utf-8><h1>校样费用 '+version+'</h1><label>校样份数 <input id="qty" value="3" type="number"></label><button id="confirm">核算</button> <a href="/'+version+'">重试</a><output id="result"></output>');
  }
}
export function start(port=0) {
  return listen((req,res) => {
    const request = new URL(req.url,'http://local');
    const [,version,file] = request.pathname.split('/');
    if (!['v1','v2'].includes(version)) return send(res,'版次不存在','text/plain',404);
    const types = {'rate.js':'text/javascript','ink.css':'text/css','manifest.json':'application/json'};
    if (Object.hasOwn(types,file)) return asset(res,(request.searchParams.has('mix')?'v1':version)+'/'+file,types[file]);
    if (file) return send(res,'文件不存在','text/plain',404);
    const mix = request.searchParams.get('fixture');
    const base = '/'+version+'/';
    const ref = (file,kind) => base+file+(mix===kind || mix==='both'?'?mix=1':'');
    send(res,readFileSync(join(directory,version,'index.html'),'utf8')+'<link rel="stylesheet" href="'+ref('ink.css','style')+'"><script defer src="'+ref('rate.js','script')+'"></script>');
  },port);
}
if (process.argv[1]?.endsWith('/lab.mjs')) {
  if (process.argv[2] === 'build') build();
  else console.log((await start(Number(process.env.PORT || 4173))).url);
}
