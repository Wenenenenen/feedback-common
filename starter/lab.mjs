import {createServer} from 'node:http';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const directory = join(here, 'dist');
const PAGES = ['/view', '/check', '/edit'];

function write(name, body) {
  const file = join(directory, name);
  mkdirSync(dirname(file), {recursive: true});
  writeFileSync(file, body);
}

function send(response, body, type = 'text/html', code = 200, headers = {}) {
  response.writeHead(code, {
    'Content-Type': type + '; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  response.end(body);
}

function asset(response, name, type, headers = {}) {
  try { send(response, readFileSync(join(directory, name)), type, 200, headers); }
  catch { send(response, '资源不存在', 'text/plain', 404); }
}

async function listen(handle, port = 0) {
  const server = createServer(handle).listen(port, '127.0.0.1');
  await once(server, 'listening');
  return {server, url: 'http://127.0.0.1:' + server.address().port};
}

function build() {
  write('display/view.html',
    '<!doctype html><meta charset="utf-8"><title>交接公示 7 号</title>' +
    '<h1>交接公示 7 号</h1>');
  write('display/check.html',
    '<!doctype html><meta charset="utf-8"><title>公示校对 7 号</title>' +
    '<h1>公示校对 7 号</h1>');
  write('display/edit.html',
    '<!doctype html><meta charset="utf-8"><title>公示文案编辑</title>' +
    '<h1>公示文案编辑</h1>' +
    '<label>文案 <input id="draft" value="交接公示 7 号"></label>' +
    '<button id="save">采用</button><output id="status"></output>' +
    '<script>document.getElementById("save").addEventListener("click", () => {' +
    'document.getElementById("status").textContent = document.getElementById("draft").value;' +
    '});</script>');
}

/* ------------------------------------------------------------------ *
 * 来源登记
 *
 * 每个来源按完整站点地址（协议 + 主机 + 端口）区分，端口不同就是两处。
 * 发布端按页面用途下发 frame-ancestors，未登记来源无法把页面嵌入自己的
 * 窗口，经分厅中转时也会核对整条父级链。
 *
 * 默认登记：展示端 = 发布端端口 + 1，分厅 = 发布端端口 + 2。随项目的
 * halls.json 写的数字按偏移解释，因此换端口部署时无需同步改动：
 *     {"display": [1], "partner": [2]}
 *
 * 换班需要改登记时，任选一种写法（后列覆盖前列）：
 *   halls.json        项目目录（或当前目录）中的 JSON 文件
 *   HALL_SITES_FILE   指向登记文件的路径
 *   HALL_SITES        内联 JSON，如 {"partner":["127.0.0.1:4182"]}
 *   HALL_DISPLAY      逗号分隔的展示端来源
 *   HALL_PARTNER      逗号分隔的分厅来源
 *   命令行            --display 4180,4190  --partner 4182
 *
 * 每项可以是：
 *   小整数 相对发布端端口的偏移（3 即发布端端口 + 3 的联屏端）
 *   端口   如 4182，等于发布端同主机上的 4182
 *   字符串 完整来源，如 127.0.0.1:4180 或 http://127.0.0.1:4180
 *
 * 登记在每次请求时重新读取：旧地址随即失去资格，新地址立即可接入；
 * 重启发布端同样按新登记生效。登记详情见 GET /sites。
 * ------------------------------------------------------------------ */

const ROLES = ['display', 'partner'];
const ALIASES = {
  display: ['display', 'displayEnd', 'trusted', 'view'],
  partner: ['partner', 'branch', 'hall', 'relay'],
};

function parseJson(text) {
  if (!text) return null;
  try {
    const data = JSON.parse(text);
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

function readText(file) {
  try { return readFileSync(file, 'utf8'); } catch { return null; }
}

function siteFile() {
  if (process.env.HALL_SITES_FILE) return resolve(process.env.HALL_SITES_FILE);
  if (process.env.HALL_REGISTRY_FILE) return resolve(process.env.HALL_REGISTRY_FILE);
  const names = ['halls.json', 'sites.json', 'registry.json'];
  const roots = [resolve('.'), here, resolve(here, '..')];
  for (const root of roots) {
    for (const name of names) {
      const candidate = join(root, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return join(here, 'halls.json');
}

function splitList(value) {
  const text = String(value).trim();
  // 允许 HALL_PARTNER=4182,4190、HALL_PARTNER=[4182,4190] 与 JSON 数组三种写法。
  const parsed = /^\[/.test(text) ? parseJson(text) : null;
  const items = Array.isArray(parsed) ? parsed : text.replace(/^\[|\]$/g, '').split(',');
  return items.map(item => String(item).trim().replace(/^["']|["']$/g, '')).filter(Boolean);
}

function readSiteSource(value) {
  if (!value) return null;
  const text = String(value).trim();
  if (text.startsWith('{') || text.startsWith('[')) return parseJson(text);
  // 形如路径时读文件，否则当作 JSON 解析失败即忽略。
  const parsed = parseJson(text);
  if (parsed) return parsed;
  return parseJson(readText(resolve(text)));
}

function configuredSites(cli = {}) {
  const out = {};
  let found = false;
  const take = source => {
    if (!source) return;
    for (const role of ROLES) {
      for (const key of ALIASES[role]) {
        if (source[key] !== undefined) {
          out[role] = source[key];
          found = true;
          break;
        }
      }
    }
  };
  take(parseJson(readText(siteFile())));
  take(readSiteSource(process.env.HALL_SITES || process.env.HALL_REGISTRY));
  for (const [name, role] of [['HALL_DISPLAY', 'display'], ['DISPLAY_ORIGINS', 'display'],
    ['DISPLAY_SITE', 'display'], ['HALL_PARTNER', 'partner'], ['PARTNER_ORIGINS', 'partner'],
    ['PARTNER_SITE', 'partner'], ['BRANCH_SITE', 'partner']]) {
    if (process.env[name] !== undefined) { out[role] = splitList(process.env[name]); found = true; }
  }
  for (const role of ROLES) {
    if (cli[role] !== undefined) { out[role] = cli[role]; found = true; }
  }
  return found ? out : null;
}

function normalizeOrigin(value, context) {
  const text = String(value).trim();
  const publication = new URL(context.publicationUrl);
  const base = Number(publication.port) || (publication.protocol === 'https:' ? 443 : 80);
  // 小于 100 的数字按相对发布端端口的偏移解释（1/2/3 即启动时绑定的展示端/
  // 分厅/未登记端）；其它数字按明确的端口号解释，两种写法都不会把不同端口
  // 当成同一处。
  if (/^\d+$/.test(text)) {
    const number = Number(text);
    if (number < 100) {
      if (context.portals[number]) return context.portals[number];
      return publication.protocol + '//' + publication.hostname + ':' + (base + number);
    }
    return publication.protocol + '//' + publication.hostname + ':' + number;
  }
  const absolute = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text) ? text : 'http://' + text;
  try { return new URL(absolute).origin; } catch { return null; }
}

function normalizeList(value, context) {
  const list = Array.isArray(value) ? value : [value];
  const out = [];
  for (const item of list) {
    if (item === undefined || item === null || item === '') continue;
    const origin = normalizeOrigin(item, context);
    if (origin && !out.includes(origin)) out.push(origin);
  }
  return out;
}

function resolveRegistry(defaults, overrides, context) {
  const registry = {
    display: [...defaults.display],
    partner: [...defaults.partner],
  };
  if (overrides) {
    for (const role of ROLES) {
      if (overrides[role] === undefined) continue;
      registry[role] = normalizeList(overrides[role], context);
    }
  }
  return registry;
}

function framePolicy(path, registry) {
  // 'none' 明确禁止任何来源嵌入编辑页；公示页登记展示端与分厅，校对页只登记分厅。
  if (path === '/edit') return "frame-ancestors 'none'";
  let allowed = null;
  if (path === '/view') allowed = [...registry.display, ...registry.partner];
  else if (path === '/check') allowed = [...registry.partner];
  if (allowed === null) return null;
  // 来源按站点地址区分：端口不同算两处，不会因为同主机相邻端口就继承资格。
  // 同端口上 127.0.0.1 与 localhost 只是同一处的两种写法，因此一并列出。
  const origins = [...new Set(expandLoopback(allowed))];
  // frame-ancestors 核对整条父级链，所以经分厅中转时外层页面也必须登记。
  return origins.length ? 'frame-ancestors ' + origins.join(' ') : "frame-ancestors 'none'";
}

function expandLoopback(origins) {
  const out = [];
  for (const origin of origins) {
    if (!out.includes(origin)) out.push(origin);
    const url = new URL(origin);
    const alias = url.hostname === '127.0.0.1' ? 'localhost'
      : url.hostname === 'localhost' ? '127.0.0.1' : null;
    if (!alias) continue;
    const other = url.protocol + '//' + alias + ':' + url.port;
    if (!out.includes(other)) out.push(other);
  }
  return out;
}

function iframe(target) {
  return '<iframe title="交接公示" src="' + target.replace(/&/g, '&amp;').replace(/"/g, '&quot;') + '"></iframe>';
}

function portalPage(registry, publicationUrl, path) {
  let target;
  if (path === '/relay') {
    const partner = registry.partner[0];
    if (!partner) return null;
    target = partner + '/view';
  } else {
    target = publicationUrl + (path === '/' ? '/view' : path);
  }
  return '<!doctype html><meta charset="utf-8"><title>联屏对照</title>' +
    '<h1>联屏对照</h1>' + iframe(target);
}

export async function start(options = 0) {
  const config = typeof options === 'number' ? {port: options} : {...options};
  const port = Number(config.port) || 0;
  const defaults = {display: [], partner: []};
  const overrides = {};
  for (const role of ROLES) {
    if (config[role] !== undefined) overrides[role] = config[role];
  }
  for (const source of [config.sites, config.registry]) {
    if (!source || typeof source !== 'object') continue;
    for (const role of ROLES) {
      for (const key of ALIASES[role]) {
        if (source[key] !== undefined) { overrides[role] = source[key]; break; }
      }
    }
  }
  if (config.sitesFile) process.env.HALL_SITES_FILE = resolve(config.sitesFile);
  let publicationUrl = '';
  const context = {publicationUrl: '', portals: {}};
  const registryNow = () => resolveRegistry(defaults, configuredSites(overrides), context);

  const display = await listen((req, res) => {
    const url = new URL(req.url, 'http://local');
    if (url.pathname === '/sites') {
      const registry = registryNow();
      return send(res, JSON.stringify({publication: publicationUrl, ...registry}),
        'application/json');
    }
    if (!PAGES.includes(url.pathname)) return send(res, '入口不存在', 'text/plain', 404);
    const registry = registryNow();
    const policy = framePolicy(url.pathname, registry);
    const headers = policy ? {'Content-Security-Policy': policy} : {};
    // 编辑页再加一道旧式的拒绝嵌入头，双重保险。
    if (url.pathname === '/edit') headers['X-Frame-Options'] = 'DENY';
    asset(res, 'display' + url.pathname + '.html', 'text/html', headers);
  }, port);
  publicationUrl = display.url;
  context.publicationUrl = publicationUrl;

  const portal = (req, res) => {
    const path = new URL(req.url, 'http://local').pathname;
    if (path !== '/' && path !== '/relay' && !PAGES.includes(path)) {
      return send(res, '入口不存在', 'text/plain', 404);
    }
    // 中转页本身不设嵌入限制：谁是外层由调用方决定，最终是否显示由被嵌入
    // 的公示页按整条父级链判定。
    const registry = registryNow();
    const body = portalPage(registry, publicationUrl, path);
    if (body === null) return send(res, '尚未登记分厅', 'text/plain', 404);
    send(res, body);
  };

  const trusted = await listen(portal, port ? port + 1 : 0);
  const partner = await listen(portal, port ? port + 2 : 0);
  const other = await listen(portal, port ? port + 3 : 0);

  defaults.display = [trusted.url];
  defaults.partner = [partner.url];
  context.portals = {1: trusted.url, 2: partner.url, 3: other.url};

  return {
    url: publicationUrl,
    trusted: trusted.url,
    partner: partner.url,
    other: other.url,
    servers: [display.server, trusted.server, partner.server, other.server],
    registry() { return registryNow(); },
    stop() { for (const server of this.servers) server.close(); },
  };
}

function cliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const match = /^--(display|partner|sites|port)(?:=(.*))?$/.exec(arg);
    if (!match) continue;
    const value = match[2] !== undefined ? match[2] : argv[++i];
    if (value === undefined) continue;
    if (match[1] === 'sites') out.sitesFile = value;
    else if (match[1] === 'port') out.port = Number(value);
    else out[match[1]] = splitList(value);
  }
  return out;
}

if (process.argv[1]?.endsWith('/lab.mjs')) {
  const args = cliArgs(process.argv.slice(2));
  if (process.argv[2] === 'build') {
    build();
  } else {
    const app = await start({...args, port: args.port ?? Number(process.env.PORT || 4173)});
    const registry = app.registry();
    console.log(app.url);
    console.log('展示端 ' + app.trusted + '（登记：' + (registry.display.join(' ') || '无') + '）');
    console.log('分厅 ' + app.partner + '（登记：' + (registry.partner.join(' ') || '无') + '）');
    console.log('未登记端 ' + app.other);
    const stop = () => { app.stop(); process.exit(0); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }
}
