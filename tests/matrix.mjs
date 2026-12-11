// 端到端验收：按任务矩阵逐窗口统计可见业务正文 / 编辑表单份数。
// 运行：NODE_PATH=$(npm root -g) node verify/matrix.mjs
// 会自行经 npm run build 构建，并在四个回环临时端口拉起真实来源。
import {createRequire} from 'node:module';
import {execFileSync} from 'node:child_process';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const require = createRequire(import.meta.url);
const {chromium} = require('playwright');

const starter = join(dirname(fileURLToPath(import.meta.url)), '../starter');
execFileSync('npm', ['run', 'build'], {cwd: starter, stdio: 'inherit'});

const results = [];
function check(name, pass, detail = '') {
  results.push({name, pass: !!pass});
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

const PROBE = () => {
  const isVisible = el => {
    if (!el) return false;
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0'
      && rect.width > 0 && rect.height > 0;
  };
  let view = 0, check = 0;
  const walker = document.createTreeWalker(document.body || document.documentElement,
    NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const text = walker.currentNode.textContent;
    if (!text.includes('交接公示 7 号') && !text.includes('公示校对 7 号')) continue;
    const parent = walker.currentNode.parentElement;
    if (!isVisible(parent)) continue;
    if (text.includes('交接公示 7 号')) view++;
    if (text.includes('公示校对 7 号')) check++;
  }
  const draft = document.querySelector('#draft');
  const edit = isVisible(draft) && isVisible(document.querySelector('#save')) ? 1 : 0;
  return {view, check, edit};
};

async function probe(page) {
  let totals = {view: 0, check: 0, edit: 0};
  let frames = 0;
  for (const frame of page.frames()) {
    frames++;
    try {
      const found = await frame.evaluate(PROBE);
      totals.view += found.view;
      totals.check += found.check;
      totals.edit += found.edit;
    } catch { /* 被拒绝的 frame 没有可读文档 */ }
  }
  return {...totals, frames};
}

async function settle(page) {
  await page.waitForLoadState('networkidle').catch(() => {});
  await page.waitForTimeout(300);
}

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function main() {
  const {start} = await import(join(starter, 'lab.mjs'));
  const dir = mkdtempSync(join(tmpdir(), 'hall-sites-'));
  const siteFile = join(dir, 'halls.json');
  process.env.HALL_SITES_FILE = siteFile;
  writeFileSync(siteFile, '{}');

  const browser = await chromium.launch({headless: true, args: ['--no-sandbox']});
  const fresh = () => browser.newContext({viewport: {width: 1000, height: 760}});

  async function visit(url) {
    const context = await fresh();
    const page = await context.newPage();
    const problems = [];
    page.on('pageerror', e => problems.push(e.message));
    await page.goto(url, {waitUntil: 'domcontentloaded'});
    await settle(page);
    const counts = await probe(page);
    await context.close();
    return {...counts, problems};
  }

  async function topLevel(origin, path) {
    return visit(origin + path);
  }

  // 顶层页面本身就是一个联屏来源；它内嵌 path 指向的发布页
  async function embedded(hostOrigin, path) {
    return visit(hostOrigin + path);
  }

  let app = await start(0);
  try {
    const {url, trusted, partner, other} = app;

    // ---- 1. 顶层页面（不嵌入） ----
    let c = await topLevel(url, '/edit');
    check('顶层编辑页可单独打开并出现编辑表单', c.edit === 1, JSON.stringify(c));
    {
      const context = await fresh();
      const page = await context.newPage();
      await page.goto(url + '/edit', {waitUntil: 'domcontentloaded'});
      await page.locator('#draft').fill('次班公示');
      await page.locator('#save').click();
      check('顶层编辑采用后回显本次文案',
        (await page.locator('output').innerText()) === '次班公示');
      await context.close();
    }
    c = await topLevel(url, '/view');
    check('顶层公示页可见 1 份正文', c.view === 1, JSON.stringify(c));

    // ---- 2. 三个来源直嵌三种页面 ----
    for (const [label, origin] of [['展示端', trusted], ['分厅', partner], ['未登记端', other]]) {
      const wantView = label === '未登记端' ? 0 : 1;
      c = await embedded(origin, '/view');
      check(`${label} 直嵌公示 → ${wantView} 份`, c.view === wantView && c.check === 0 && c.edit === 0, JSON.stringify(c));
      c = await embedded(origin, '/check');
      const want = label === '分厅' ? 1 : 0;
      check(`${label} 直嵌校对 → ${want} 份`, c.check === want && c.view === 0 && c.edit === 0, JSON.stringify(c));
      c = await embedded(origin, '/edit');
      check(`${label} 直嵌编辑 → 0 份表单`, c.edit === 0 && c.view === 0 && c.check === 0, JSON.stringify(c));
    }

    // ---- 3. 经分厅中转（外层来源各不相同） ----
    c = await embedded(trusted, '/relay');
    check('展示端经分厅中转 → 公示 1 份', c.view === 1 && c.check === 0 && c.edit === 0, JSON.stringify(c));
    c = await embedded(partner, '/relay');
    check('分厅经分厅中转 → 公示 1 份', c.view === 1 && c.check === 0 && c.edit === 0, JSON.stringify(c));
    c = await embedded(other, '/relay');
    check('未登记端经分厅中转 → 0 份', c.view === 0 && c.check === 0 && c.edit === 0, JSON.stringify(c));
  } finally {
    app.stop();
  }

  // ---- 4. 换班：把分厅登记改到同一主机的新端口，并重启发布端 ----
  {
    const base = await freePort();
    writeFileSync(siteFile, '{}');
    let live = await start(base);
    try {
      const oldPartner = live.partner;
      const newPartner = `http://127.0.0.1:${base + 3}`;
      writeFileSync(siteFile, JSON.stringify({partner: [newPartner]}));
      live.stop();
      await new Promise(resolve => setTimeout(resolve, 120));
      live = await start(base);
      const display = live.trusted;

      let c = await embedded(oldPartner, '/view');
      check('换班后旧分厅直嵌公示 → 0 份', c.view === 0 && c.check === 0, JSON.stringify(c));
      c = await embedded(newPartner, '/view');
      check('换班后新分厅直嵌公示 → 1 份', c.view === 1, JSON.stringify(c));
      c = await embedded(newPartner, '/check');
      check('换班后新分厅直嵌校对 → 1 份', c.check === 1, JSON.stringify(c));
      c = await embedded(display, '/view');
      check('换班后展示端原有公示资格仍有效', c.view === 1, JSON.stringify(c));
      c = await embedded(display, '/check');
      check('换班后展示端仍不可嵌校对', c.check === 0, JSON.stringify(c));
      c = await embedded(display, '/relay');
      check('换班后展示端经新分厅中转 → 1 份', c.view === 1, JSON.stringify(c));
      c = await embedded(oldPartner, '/relay');
      check('换班后旧分厅经新分厅中转 → 0 份', c.view === 0, JSON.stringify(c));
      c = await embedded(newPartner, '/edit');
      check('换班后新分厅直嵌编辑 → 0 份', c.edit === 0, JSON.stringify(c));
      c = await topLevel(live.url, '/edit');
      check('换班后顶层编辑仍可操作', c.edit === 1, JSON.stringify(c));
    } finally {
      live.stop();
    }
  }

  await browser.close();

  const failed = results.filter(r => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exitCode = 1;
}

main().catch(error => { console.error(error); process.exitCode = 1; });
