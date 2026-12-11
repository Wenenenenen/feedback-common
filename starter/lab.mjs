import {createServer} from 'node:http';
import {mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {once} from 'node:events';

const directory = 'dist';
const editions = ['counter','desk'];
const districts = ['east','west'];
// 两片区各自的基本费率（公开可发布）；附加点数与调度备注只进入工作台包。
const rows = {
  east: {base: 12, extra: 6, notes: '调度碰头记录 E-41'},
  west: {base: 18, extra: 4, notes: '调度碰头记录 W-73'}
};

function write(name, body) {
  const file = join(directory, name);
  mkdirSync(dirname(file), {recursive: true});
  writeFileSync(file, body);
}

function page(edition, district) {
  const title = district+' '+(edition === 'counter' ? '公开核价台' : '内部工作台');
  const base = '/'+edition+'/'+district+'/';
  return '<!doctype html><meta charset=utf-8><title>'+title+'</title><h1>'+title+'</h1>'
    + '<label>份数 <input id="qty" type="number" value="2"></label>'
    + '<button id="check">计算</button><output id="result"></output>'
    + '<script type="module" src="'+base+'entry.js"></script>';
}

// 公开包只拿到 base；工作台包额外拿到本区的附加点数与备注。
function rateModule(edition, district) {
  const row = rows[district];
  const payload = edition === 'counter' ? {base: row.base} : {base: row.base, extra: row.extra, notes: row.notes};
  return 'export default '+JSON.stringify(payload)+';\n';
}

function entryModule(edition, district) {
  const importRate = 'import rate from "/'+edition+'/'+district+'/rate.js";';
  const head = importRate+'\n'
    + 'const qty = document.getElementById("qty");\n'
    + 'const result = document.getElementById("result");\n'
    + 'document.getElementById("check").addEventListener("click", () => {\n';
  if (edition === 'counter') {
    return head+'  result.textContent = String(Number(qty.value) * rate.base);\n});\n';
  }
  return head+'  result.textContent = [String(Number(qty.value) * rate.base), rate.extra, rate.notes].join(" / ");\n});\n';
}

function build(only) {
  if (only && !editions.includes(only)) throw new Error('未知版本: '+only);
  // 单独重建一个包时保留另一个包，保证两个发布包可以各自独立交付。
  rmSync(only ? join(directory, only) : directory, {recursive: true, force: true});
  const template = readFileSync('package-server.mjs', 'utf8');
  for (const edition of editions) {
    if (only && edition !== only) continue;
    // 包根就是发布根，顶层目录与站点路径一致（<版本>/<片区>/…）。
    for (const district of districts) {
      const dir = edition+'/'+district+'/';
      write(edition+'/'+dir+'index.html', page(edition, district));
      write(edition+'/'+dir+'entry.js', entryModule(edition, district));
      write(edition+'/'+dir+'rate.js', rateModule(edition, district));
    }
    // 每个包自带只认本版入口的服务与启动脚本，单独拷走即可部署。
    write(edition+'/server.mjs', template.replaceAll("'__EDITION__'", JSON.stringify(edition)));
    write(edition+'/package.json', JSON.stringify({
      private: true,
      type: 'module',
      scripts: {start: 'node server.mjs'}
    })+'\n');
  }
}

async function listen(handler, port = 0) {
  const server = createServer(handler).listen(port, '127.0.0.1');
  await once(server, 'listening');
  return {server, url: 'http://127.0.0.1:'+server.address().port};
}

// 开发/联调入口：两个发布包各起一台独立服务。
// app.url 就是公开台服务，只认识 /counter/…，访问 /desk/…、未发布片区或缺失脚本都返回 404；
// app.urls.desk 是工作台服务，只认识 /desk/…。真正交付时两个包分别单独部署。
export async function start(port = 0) {
  const {createHandler} = await import('./package-server.mjs');
  const counter = await listen(createHandler({root: join(directory, 'counter'), edition: 'counter'}), port);
  const desk = await listen(createHandler({root: join(directory, 'desk'), edition: 'desk'}), 0);
  return {
    url: counter.url,
    servers: [counter.server, desk.server],
    urls: {counter: counter.url, desk: desk.url}
  };
}

if (process.argv[1]?.endsWith('/lab.mjs')) {
  if (process.argv[2] === 'build') build(process.argv[3]);
  else {
    const app = await start(Number(process.env.PORT || 4173));
    console.log('公开台 '+app.urls.counter);
    console.log('工作台 '+app.urls.desk);
  }
}
