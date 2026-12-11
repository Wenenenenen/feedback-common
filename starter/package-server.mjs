// 发布包自带服务：只提供本包所属入口，其余路径一律 404。
// 构建时 '__EDITION__' 会被替换为包名（counter 或 desk），本文件原样复制进各发布包。
// 包根就是发布根，目录层级与站点路径一致（<版本>/<片区>/…）：既可交给任意静态
// 托管直接对外，也可用本文件单独启动；不需要构建目录或另一份包。
import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {once} from 'node:events';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.SITE_ROOT ? resolve(process.env.SITE_ROOT) : here;
const PACKAGED_EDITION = '__EDITION__';
const DEFAULT_PORT = PACKAGED_EDITION === 'desk' ? 4174 : 4173;
const editions = ['counter','desk'];
const districts = ['east','west'];
const files = ['index.html','entry.js','rate.js'];

function send(response, body, type = 'text/plain', code = 200) {
  response.writeHead(code, {'Content-Type': type+'; charset=utf-8', 'Cache-Control':'no-store'});
  response.end(body);
}

// 只登记本包版本、两个片区与三个文件；另一版入口、未发布片区、缺失脚本都不登记。
export function createHandler({root, edition}) {
  if (!editions.includes(edition)) {
    return (request, response) => send(response, '入口不存在', 'text/plain', 404);
  }
  const zone = districts.join('|');
  const page = new RegExp('^/'+edition+'/(?:'+zone+')/?$');
  const file = new RegExp('^/'+edition+'/(?:'+zone+')/('+files.join('|')+')$');

  return function handle(request, response) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return send(response, '方法不允许', 'text/plain', 405);
    }
    let pathname;
    try {
      pathname = new URL(request.url ?? '/', 'http://local').pathname;
    } catch {
      return send(response, '入口不存在', 'text/plain', 404);
    }
    const hit = pathname.match(file);
    if (!hit && !page.test(pathname)) return send(response, '入口不存在', 'text/plain', 404);
    // 带与不带结尾斜杠都算同一入口；页面里的脚本按站点绝对路径引用。
    const target = hit ? pathname : pathname.replace(/\/?$/, '/')+'index.html';
    let body;
    try {
      body = readFileSync(join(root, target));
    } catch {
      return send(response, '资源不存在', 'text/plain', 404);
    }
    response.writeHead(200, {
      'Content-Type': (target.endsWith('.js') ? 'text/javascript' : 'text/html')+'; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store'
    });
    response.end(request.method === 'HEAD' ? undefined : body);
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const server = createServer(createHandler({root: ROOT, edition: PACKAGED_EDITION}))
    .listen(Number(process.env.PORT || DEFAULT_PORT), '127.0.0.1');
  await once(server, 'listening');
  console.log('http://127.0.0.1:'+server.address().port);
}
