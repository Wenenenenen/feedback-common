// 端到端验收（第二组）：旧联屏页刷新后失格、换班登记文件、localhost 别名与端口隔离。
// 运行：NODE_PATH=$(npm root -g) node verify/rotation.mjs
import {createRequire} from 'node:module';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const require = createRequire(import.meta.url);
const {chromium} = require('playwright');
const starter = join(dirname(fileURLToPath(import.meta.url)), '../starter');
execFileSync('npm', ['run', 'build'], {cwd: starter, stdio: 'inherit'});

const results = [];
const check = (name, pass, detail = '') => {
  results.push({name, pass: !!pass});
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};

const PROBE = () => {
  const visible = el => {
    if (!el) return false;
    const s = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
  };
  let view = 0, check = 0;
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (w.nextNode()) {
    const t = w.currentNode.textContent;
    if (!t.includes('交接公示 7 号') && !t.includes('公示校对 7 号')) continue;
    if (!visible(w.currentNode.parentElement)) continue;
    if (t.includes('交接公示 7 号')) view++;
    if (t.includes('公示校对 7 号')) check++;
  }
  const edit = visible(document.querySelector('#draft')) ? 1 : 0;
  return {view, check, edit};
};

async function probe(page) {
  const totals = {view: 0, check: 0, edit: 0};
  for (const frame of page.frames()) {
    try {
      const f = await frame.evaluate(PROBE);
      totals.view += f.view; totals.check += f.check; totals.edit += f.edit;
    } catch {}
  }
  return totals;
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'hall-rot-'));
  const file = join(dir, 'halls.json');
  const {start} = await import(join(starter, 'lab.mjs'));
  const browser = await chromium.launch({headless: true, args: ['--no-sandbox']});
  const ctx = () => browser.newContext({viewport: {width: 1000, height: 760}});
  const settle = async page => { await page.waitForLoadState('networkidle').catch(() => {}); await page.waitForTimeout(300); };

  const base = 42100;
  const oldPartner = `http://127.0.0.1:${base + 2}`;
  const newPartner = `http://127.0.0.1:${base + 3}`;

  writeFileSync(file, '{}');
  process.env.HALL_SITES_FILE = file;
  let app = await start(base);
  try {
    // 保留旧联屏页，再改登记并重启发布端
    const context = await ctx();
    const page = await context.newPage();
    await page.goto(oldPartner + '/view', {waitUntil: 'domcontentloaded'});
    await settle(page);
    check('换班前旧分厅嵌公示 → 1 份', (await probe(page)).view === 1);

    writeFileSync(file, JSON.stringify({
      display: [`127.0.0.1:${base + 1}`],
      partner: [`127.0.0.1:${base + 3}`],
    }));
    app.stop();
    await new Promise(r => setTimeout(r, 120));
    app = await start(base);
    try {
      await page.reload({waitUntil: 'domcontentloaded'});
      await settle(page);
      const after = await probe(page);
      check('换班后旧联屏页重新载入 → 0 份', after.view === 0 && after.check === 0, JSON.stringify(after));

      await page.goto(newPartner + '/view', {waitUntil: 'domcontentloaded'});
      await settle(page);
      check('换班后新分厅可打开公示', (await probe(page)).view === 1);

      await page.goto(newPartner + '/check', {waitUntil: 'domcontentloaded'});
      await settle(page);
      check('换班后新分厅可打开校对', (await probe(page)).check === 1);
      await context.close();
    } finally {
      // 继续用重启后的实例
    }

    // localhost 与 127.0.0.1：同一端口的两种回环写法视为同一处；端口仍各自独立
    const context2 = await ctx();
    const page2 = await context2.newPage();
    await page2.goto(`http://localhost:${base + 3}/`, {waitUntil: 'domcontentloaded'});
    await settle(page2);
    check('登记端口经 localhost 访问 → 1 份', (await probe(page2)).view === 1);

    await page2.goto(`http://localhost:${base + 2}/`, {waitUntil: 'domcontentloaded'});
    await settle(page2);
    check('未登记端口经 localhost 访问 → 0 份', (await probe(page2)).view === 0);
    await context2.close();

    // 同一主机两端口各作外层窗口，逐窗口核对公示与编辑
    const context3 = await ctx();
    const page3 = await context3.newPage();
    await page3.goto(`http://127.0.0.1:${base + 3}/view`, {waitUntil: 'domcontentloaded'});
    await settle(page3);
    check('并排：登记端口窗口可见公示', (await probe(page3)).view === 1);
    const page4 = await context3.newPage();
    await page4.goto(`http://127.0.0.1:${base + 2}/view`, {waitUntil: 'domcontentloaded'});
    await settle(page4);
    check('并排：未登记端口窗口无正文', (await probe(page4)).view === 0);
    const page5 = await context3.newPage();
    await page5.goto(`http://127.0.0.1:${base + 3}/edit`, {waitUntil: 'domcontentloaded'});
    await settle(page5);
    check('并排：编辑窗口无表单', (await probe(page5)).edit === 0);
    await context3.close();
  } finally {
    app.stop();
    await browser.close();
    rmSync(dir, {recursive: true, force: true});
  }

  const failed = results.filter(r => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exitCode = 1;
}

main().catch(e => { console.error(e); process.exitCode = 1; });
