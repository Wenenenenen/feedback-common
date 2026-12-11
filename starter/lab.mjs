import {createServer} from 'node:http';
import {mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {once} from 'node:events';
const directory = 'dist';
const modes = ['preview','release'];
const wings = ['east','west'];
function write(name, body) {
  const file = join(directory,name);
  mkdirSync(dirname(file), {recursive:true});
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
const base64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function vlq(value) {
  let rest = value < 0 ? ((-value) << 1) | 1 : value << 1;
  let out = '';
  do {
    let digit = rest & 31;
    rest >>>= 5;
    if (rest) digit |= 32;
    out += base64[digit];
  } while (rest);
  return out;
}
// 生成代码第 1 行是构建注释，其后每一行与规则源码逐行对应。
function mappingsFor(source) {
  return ';'+source.split('\n').map((_, index) => vlq(0)+vlq(0)+vlq(index === 0 ? 0 : 1)+vlq(0)).join(';');
}
function ruleSource(wing) {
  return [
    'const zone = '+JSON.stringify(wing)+';',
    "document.querySelector('#confirm').onclick = () => {",
    "  if (+floor.value === 0) throw new Error(zone + ' 馆区没有零层');",
    "  result.textContent = zone + ' 馆区 ' + floor.value + ' 层';",
    '};'
  ].join('\n');
}
function releaseSource(wing) {
  return [
    'const zone = '+JSON.stringify(wing)+';',
    "document.querySelector('#confirm').onclick = () => {",
    '  if (+floor.value === 0) {',
    "    result.textContent = zone + ' 馆区没有零层';",
    '    return;',
    '  }',
    "  result.textContent = zone + ' 馆区 ' + floor.value + ' 层';",
    '};'
  ].join('\n');
}
// 仅协作预览注入：读取本馆区的调试映射，把生成代码行还原成原规则文件和行号。
// 脚本排在馆区脚本之后；确认有效楼层时清除上一次的定位提示。
const debugMarkup = '<p id="debug" role="status"></p>';
function debugScript(wing) {
  return `<script>
(() => {
  const debug = document.querySelector('#debug');
  let generation = 0;
  document.querySelector('#confirm').addEventListener('click', () => {
    if (+document.querySelector('#floor').value !== 0) {
      generation++;
      debug.textContent = '';
    }
  });
  const alphabet = '${base64}';
  function decode(mappings) {
    const lines = [];
    let source = 0, line = 0, column = 0;
    for (const group of mappings.split(';')) {
      const segments = [];
      let generated = 0;
      for (const part of group.split(',')) {
        if (!part) continue;
        const values = [];
        let value = 0, shift = 0;
        for (const char of part) {
          const digit = alphabet.indexOf(char);
          value += (digit & 31) << shift;
          if (digit & 32) { shift += 5; continue; }
          const negative = value & 1;
          value >>>= 1;
          values.push(negative ? -value : value);
          value = 0;
          shift = 0;
        }
        generated += values[0];
        if (values.length > 1) {
          source += values[1];
          line += values[2];
          column += values[3];
          segments.push({generated, source, line});
        }
      }
      lines.push(segments);
    }
    return lines;
  }
  addEventListener('error', async event => {
    if (!event.filename || !event.filename.endsWith('/preview/assets/${wing}.js')) return;
    const result = document.querySelector('#result');
    const debug = document.querySelector('#debug');
    if (result) result.textContent = event.message;
    if (!debug) return;
    const gen = generation;
    try {
      const map = await (await fetch('/preview/assets/${wing}.js.map')).json();
      if (gen !== generation) return;
      const segments = decode(map.mappings)[event.lineno - 1] || [];
      const segment = segments.find(item => item.generated <= (event.colno || 1) - 1) || segments[0];
      const location = segment && segment.source !== undefined
        ? map.sources[segment.source]+':'+(segment.line + 1)
        : map.sources[0]+':?';
      debug.textContent = '调试定位：'+location+'（生成代码 ${wing}.js 第 '+event.lineno+' 行）';
    } catch {
      if (gen === generation) debug.textContent = '调试定位失败';
    }
  });
})();
</script>`;
}
function build(only) {
  if (only && !modes.includes(only)) throw new Error('未知版本: '+only);
  if (only) rmSync(join(directory,only), {recursive:true,force:true});
  else rmSync(directory, {recursive:true,force:true});
  for (const mode of only ? [only] : modes) for (const wing of wings) {
    if (mode === 'preview') {
      const source = ruleSource(wing);
      write(mode+'/'+wing+'.js', '// 构建输出\n'+source+'\n//# sourceMappingURL='+wing+'.js.map\n');
      write(mode+'/'+wing+'.js.map', JSON.stringify({version:3,file:wing+'.js',sources:['src/'+wing+'-rule.js'],sourcesContent:[source],names:[],mappings:mappingsFor(source)}));
      write(mode+'/'+wing+'.html', '<!doctype html><meta charset=utf-8>'+route+debugMarkup+debugScript(wing)+'<script src="/'+mode+'/assets/'+wing+'.js"></script>');
    } else {
      write(mode+'/'+wing+'.js', releaseSource(wing)+'\n');
      write(mode+'/'+wing+'.html', '<!doctype html><meta charset=utf-8>'+route+'<script src="/'+mode+'/assets/'+wing+'.js"></script>');
    }
  }
}
export function start(port=0) {
  return listen((req,res) => {
    let pathname;
    try { pathname = new URL(req.url,'http://local').pathname; }
    catch { return send(res,'入口不存在','text/plain',404); }
    const parts = pathname.split('/').filter(Boolean).map(part => {
      try { return decodeURIComponent(part); }
      catch { return part; }
    });
    const [mode,section,name,...rest] = parts;
    if (!modes.includes(mode)) return send(res,'入口不存在','text/plain',404);
    if (section === 'assets') {
      if (rest.length || !/^(east|west)\.js(\.map)?$/.test(name || '')) return send(res,'资源不存在','text/plain',404);
      if (name.endsWith('.map') && mode !== 'preview') return send(res,'资源不存在','text/plain',404);
      return asset(res,mode+'/'+name,name.endsWith('.map')?'application/json':'text/javascript');
    }
    const wing = (section || '').replace(/\.html$/,'');
    if (rest.length || !wings.includes(wing)) return send(res,'路线页不存在','text/plain',404);
    asset(res,mode+'/'+wing+'.html','text/html');
  },port);
}
if (process.argv[1]?.endsWith('/lab.mjs')) {
  if (process.argv[2] === 'build') build(process.argv[3]);
  else console.log((await start(Number(process.env.PORT || 4173))).url);
}
