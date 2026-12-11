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
const route = '<h1>馆内路线确认</h1><label>出发层 <input id="floor" value="2" type="number"></label><button id="confirm">确认路线</button><output id="result"></output>';
function build() {
  for (const mode of ['preview','release']) for (const wing of ['east','west']) {
    const source = [
      "const zone = "+JSON.stringify(wing)+";",
      "document.querySelector('#confirm').onclick = () => {",
      "  if (+floor.value === 0) throw new Error(zone+' 馆区没有零层');",
      "  result.textContent = zone+' 馆区 '+floor.value+' 层';",
      "};"
    ].join('\n');
    write(mode+'/'+wing+'.js', '// 构建输出\n'+source+'\n//# sourceMappingURL='+wing+'.js.map\n');
    write(mode+'/'+wing+'.js.map', JSON.stringify({version:3,sources:['src/'+wing+'-rule.js'],names:[],mappings:';AAAA;AACA;AACA;AACA;AACA',sourcesContent:[source]}));
    write(mode+'/'+wing+'.html', '<!doctype html><meta charset=utf-8>'+route+'<script src="/'+mode+'/assets/'+wing+'.js"></script>');
  }
}
export function start(port=0) {
  return listen((req,res) => {
    const [,mode,section,name] = new URL(req.url,'http://local').pathname.split('/');
    if (!['preview','release'].includes(mode)) return send(res,'入口不存在','text/plain',404);
    if (section==='assets' && /^(east|west)\.js(\.map)?$/.test(name)) {
      return asset(res,mode+'/'+name,name.endsWith('.map')?'application/json':'text/javascript');
    }
    asset(res,mode+'/'+(section==='west'?'west':'east')+'.html','text/html');
  },port);
}
if (process.argv[1]?.endsWith('/lab.mjs')) {
  if (process.argv[2] === 'build') build();
  else console.log((await start(Number(process.env.PORT || 4173))).url);
}
