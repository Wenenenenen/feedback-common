// 端到端验证：旧版 service worker（exhibit-v0）升级到新版（exhibit-v1）后的离线边界
// 运行：NODE_PATH=$(npm root -g) node e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, normalize } from 'node:path';
import { once } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const OLD_ROOT = join(import.meta.dirname, 'tmp/old-dist');
const NEW_ROOT = join(import.meta.dirname, 'tmp/new-dist');
const routes = new Map([
  ['/north/', ['north/index.html', 'text/html; charset=utf-8']],
  ['/south/', ['south/index.html', 'text/html; charset=utf-8']],
  ['/work/', ['work/index.html', 'text/html; charset=utf-8']],
  ['/north/label.js', ['north/label.js', 'text/javascript; charset=utf-8']],
  ['/south/label.js', ['south/label.js', 'text/javascript; charset=utf-8']],
  ['/work/label.js', ['work/label.js', 'text/javascript; charset=utf-8']],
  ['/service.js', ['shared/service.js', 'text/javascript; charset=utf-8']],
]);

let root = OLD_ROOT;
const server = createServer(async (req, res) => {
  const route = routes.get(new URL(req.url, 'http://local').pathname);
  if (!route) {
    res.writeHead(404).end('入口不存在');
    return;
  }
  try {
    const body = await readFile(join(root, normalize(route[0])));
    res.writeHead(200, { 'Content-Type': route[1], 'Cache-Control': 'no-store' }).end(body);
  } catch {
    res.writeHead(404).end('资源不存在');
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
const results = [];
function check(name, cond, detail = '') {
  results.push({ name, pass: !!cond, detail });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function poll(fn, timeout = 8000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try { last = await fn(); } catch { last = undefined; }
    if (last) return last;
    await sleep(150);
  }
  throw new Error('poll timeout: ' + fn.toString().slice(0, 80));
}
async function newContext() {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on('pageerror', e => console.log('  [pageerror]', e.message));
  return { context, page };
}
async function visit(page, path) {
  await page.goto(origin + path, { waitUntil: 'networkidle' });
  await page.evaluate(() => navigator.serviceWorker.ready);
  // 首次注册时当前页面的请求早于 SW 接管，再访问一次才会真正经过 SW
  await page.goto(origin + path, { waitUntil: 'networkidle' });
  await page.evaluate(() => navigator.serviceWorker.ready);
}
async function cacheSnapshot(page) {
  // 导航失败后页面可能停在浏览器错误页，那里没有 window.caches
  return page.evaluate(async () => {
    if (typeof caches === 'undefined') return { __error_page__: [] };
    const out = {};
    for (const name of await caches.keys()) {
      const c = await caches.open(name);
      out[name] = (await c.keys()).map(r => new URL(r.url).pathname).sort();
    }
    return out;
  }).catch(() => ({ __error_page__: [] }));
}
async function waitForCachePaths(page, expected) {
  await poll(async () => {
    const snap = await cacheSnapshot(page);
    const all = Object.values(snap).flat();
    return expected.every(p => all.includes(p));
  });
}
// 同源切换到新构建后，触发 SW 更新并等待新 worker 完成 activate（skipWaiting + clients.claim）
// 判定信号：exhibit-v1 缓存出现且旧的 exhibit-v0 已被迁移逻辑删除
async function upgradeSW(page) {
  root = NEW_ROOT;
  await page.reload({ waitUntil: 'networkidle' });
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.evaluate(() => navigator.serviceWorker.getRegistration().then(r => r && r.update()));
  await poll(async () => {
    const names = await page.evaluate(() => caches.keys());
    return names.includes('exhibit-v1') && !names.includes('exhibit-v0');
  });
  await sleep(300);
}
// 断网重开导航；SW 不接管时浏览器会报网络错误，调用方需自行 catch
async function offlineReload(page) {
  let failed = false;
  try {
    await page.goto(page.url(), { waitUntil: 'domcontentloaded', timeout: 10000 });
  } catch (e) {
    failed = true;
  }
  return failed;
}
async function bodyText(page) {
  try { return (await page.locator('body').innerText()).trim(); } catch { return '<无法读取页面 DOM>'; }
}

try {
  // ---- 场景 1：旧版问题复现（对照组，不升级）----
  {
    root = OLD_ROOT;
    const { context, page } = await newContext();
    await visit(page, '/work/');
    await waitForCachePaths(page, ['/work/', '/work/label.js']);
    await context.setOffline(true);
    await offlineReload(page);
    check('旧版复现：断网仍能打开工作单正文', (await bodyText(page)).includes('内部排演第 6 稿'));
    await context.setOffline(false);

    const c2 = await browser.newContext();
    const p2 = await c2.newPage();
    await visit(p2, '/north/');
    await waitForCachePaths(p2, ['/north/', '/north/label.js']);
    await c2.setOffline(true);
    await p2.goto(origin + '/south/', { waitUntil: 'domcontentloaded' });
    const leaked = await bodyText(p2);
    check('旧版复现：未备好的南厅串到北厅展品', leaked.includes('北厅展品 N-17'), leaked.replace(/\s+/g, ' ').slice(0, 60));
    await c2.close();
    await context.close();
  }

  // ---- 场景 2：新版工作单在线可开、断网无正文、缓存为 0 ----
  {
    root = NEW_ROOT;
    const { context, page } = await newContext();
    await visit(page, '/work/');
    check('新版：在线可以打开工作单', (await bodyText(page)).includes('内部排演第 6 稿'));
    await sleep(300);
    const snap = await cacheSnapshot(page);
    const workEntries = Object.values(snap).flat().filter(p => p.startsWith('/work'));
    check('新版：浏览器缓存中工作单页面与专用文件合计为 0 条', workEntries.length === 0, JSON.stringify(snap));

    await context.setOffline(true);
    const failed = await offlineReload(page);
    const text = await bodyText(page).catch(() => '<错误页>');
    check('新版：断网重开工作单不显示正文', failed || !text.includes('内部排演第 6 稿'), text.replace(/\s+/g, ' ').slice(0, 60));
    // 恢复联网回到正常页面后，检查真实的 CacheStorage，而不是错误页里的空环境
    await context.setOffline(false);
    await page.goto(origin + '/work/', { waitUntil: 'networkidle' });
    await sleep(200);
    const snap2 = await cacheSnapshot(page);
    const workEntries2 = Object.values(snap2).flat().filter(p => p.startsWith('/work'));
    check('新版：断网尝试后工作单缓存仍为 0 条', workEntries2.length === 0, JSON.stringify(snap2));
    await context.close();
  }

  // ---- 场景 3：新版未备好的厅提示暂无离线内容，已备好的厅正常，且不串厅 ----
  {
    root = NEW_ROOT;
    const { context, page } = await newContext();
    await visit(page, '/north/');
    await waitForCachePaths(page, ['/north/', '/north/label.js']);
    await context.setOffline(true);

    await page.goto(origin + '/north/', { waitUntil: 'domcontentloaded' });
    const northText = await bodyText(page);
    check('新版：断网打开已备好的北厅，展品正确', northText.includes('北厅展品 N-17'), northText.replace(/\s+/g, ' ').slice(0, 60));

    await page.goto(origin + '/south/', { waitUntil: 'domcontentloaded' });
    const southText = await bodyText(page);
    check('新版：未备好的南厅提示暂无离线内容', southText.includes('暂无离线内容'), southText.replace(/\s+/g, ' ').slice(0, 60));
    check('新版：未备好的厅不显示其他厅展品', !southText.includes('北厅展品') && !southText.includes('S-32'));
    check('新版：提示页不包含北厅展品数据', !southText.includes('N-17'));
    await context.close();
  }

  // ---- 场景 4：两厅旧版已备好，升级后断网刷新仍各自查到原展品，工作单不迁移 ----
  {
    root = OLD_ROOT;
    const { context, page } = await newContext();
    await visit(page, '/north/');
    await visit(page, '/south/');
    await visit(page, '/work/');
    await waitForCachePaths(page, ['/north/', '/north/label.js', '/south/', '/south/label.js', '/work/', '/work/label.js']);
    const before = await cacheSnapshot(page);
    check('升级前：旧缓存 exhibit-v0 已含两厅与工作单', !!before['exhibit-v0'] && before['exhibit-v0'].length === 6, JSON.stringify(before));

    await context.setOffline(false);
    await upgradeSW(page);

    const after = await cacheSnapshot(page);
    check('升级后：旧缓存 exhibit-v0 已删除', !('exhibit-v0' in after), JSON.stringify(after));
    const v1 = after['exhibit-v1'] || [];
    check('升级后：北厅两件资源原样迁移', v1.includes('/north/') && v1.includes('/north/label.js'), JSON.stringify(v1));
    check('升级后：南厅两件资源原样迁移', v1.includes('/south/') && v1.includes('/south/label.js'), JSON.stringify(v1));
    check('升级后：工作单资源不迁移（合计 0 条）', !v1.some(p => p.startsWith('/work')), JSON.stringify(v1));

    await context.setOffline(true);
    await page.goto(origin + '/north/', { waitUntil: 'domcontentloaded' });
    const north = await bodyText(page);
    check('升级后断网：北厅仍是北厅展品 N-17', north.includes('北厅展品 N-17'), north.replace(/\s+/g, ' ').slice(0, 60));
    await page.goto(origin + '/south/', { waitUntil: 'domcontentloaded' });
    const south = await bodyText(page);
    check('升级后断网：南厅仍是南厅展品 S-32', south.includes('南厅展品 S-32'), south.replace(/\s+/g, ' ').slice(0, 60));
    check('升级后断网：两厅互不串内容', !north.includes('S-32') && !south.includes('N-17'));

    await page.goto(origin + '/work/', { waitUntil: 'domcontentloaded' }).catch(() => {});
    const workText = await bodyText(page).catch(() => '<错误页>');
    check('升级后断网：工作单不显示正文', !workText.includes('内部排演第 6 稿'), workText.replace(/\s+/g, ' ').slice(0, 60));
    await context.setOffline(false);
    await page.goto(origin + '/work/', { waitUntil: 'networkidle' });
    await sleep(200);
    const finalSnap = await cacheSnapshot(page);
    check('升级后断网：工作单缓存始终为 0 条', !Object.values(finalSnap).flat().some(p => p.startsWith('/work')), JSON.stringify(finalSnap));
    await context.close();
  }
} finally {
  await browser.close();
  server.close();
}

const failed = results.filter(r => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
