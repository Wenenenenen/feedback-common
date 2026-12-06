/* browser_smoke.mjs — Playwright 端到端冒烟：
 * 启动本地静态服务 → 打开页面 → 校验样例渲染/归因/步进/编辑重算/导出/ZIP 载入/40k 压测/截图。
 * 运行：node tools/browser_smoke.mjs
 */
import { chromium } from '/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright/index.mjs';
import { startServer } from './serve.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SHOT = path.join(ROOT, 'tools', '.smoke-shots');
fs.mkdirSync(SHOT, { recursive: true });

const PORT = 8931;
const server = await startServer(PORT);
const errors = [];
const checks = [];
function check(name, cond, extra = '') {
  checks.push({ name, ok: !!cond, extra });
  console.log(`${cond ? '✅' : '❌'} ${name}${extra ? ' — ' + extra : ''}`);
}

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });
const page = await context.newPage();
page.on('console', (msg) => {
  if (msg.type() === 'error') {
    const text = msg.text();
    if (!/favicon|Failed to load resource.*404/.test(text)) errors.push('console.error: ' + text);
  }
});
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

try {
  await page.goto(`http://127.0.0.1:${PORT}/index.html`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.DPApp && window.DPEngine, { timeout: 8000 });

  // 1) 样例首屏：自动聚焦第一条违规（cmd 11 → frame 12）
  await page.waitForSelector('.viol-card', { timeout: 5000 });
  const violCount = await page.textContent('#viol-count');
  check('样例违规数徽标 = 2', violCount.trim() === '2', `got ${violCount.trim()}`);
  const kpiCmd = await page.locator('.kpi').first().locator('.k-value').textContent();
  check('KPI 命令总数 = 12', kpiCmd.trim() === '12', kpiCmd.trim());
  const disturbedCards = await page.locator('#snapshot-body .set-card.state-DISTURBED').count();
  check('GRAPHICS 快照显示 2 个 DISTURBED 槽', disturbedCards === 2, `count=${disturbedCards}`);
  const culpritChips = await page.locator('#snapshot-body .set-card .culprit-chip').allInnerTexts();
  check('扰动槽归因芯片均指向 #9', culpritChips.filter((t) => t.includes('#9')).length === 2, JSON.stringify(culpritChips));
  const stepLabel = await page.textContent('#step-label');
  check('首屏停在帧 12/12（聚焦末条违规）', stepLabel.trim() === '12 / 12', stepLabel.trim());
  const pcBad = await page.locator('.pc-cell.is-bad').count();
  const pcValid = await page.locator('.pc-cell.is-valid').count();
  check('Push 矩阵渲染（VERTEX 0-15 失效 16 格；FRAGMENT 16-31 有效 16 格）', pcBad === 16 && pcValid === 16, `bad=${pcBad} valid=${pcValid}`);

  const latentText = await page.textContent('#latent-box');
  check('误报抑制面板：带归因静默字节区间 [0,16) 且无 NaN/undefined',
    latentText.includes('字节[0,16)') && !latentText.includes('undefined') && !latentText.includes('NaN'),
    latentText.replace(/\s+/g, ' ').slice(0, 160));
  await page.locator('.pc-cell[data-stg="FRAGMENT"][data-byte="16"]').click();
  await page.waitForTimeout(100);
  const pcDetail = await page.textContent('#pc-detail');
  check('点选 Push 字节显示 阶段/有效性/写入布局/归因',
    pcDetail.includes('FRAGMENT') && pcDetail.includes('PL_G_B') && pcDetail.includes('有效'),
    pcDetail.replace(/\s+/g, ' ').slice(0, 140));

  await page.screenshot({ path: path.join(SHOT, '01-desktop-sample.png'), fullPage: false });

  // 2) COMPUTE 绑定点隔离：set0 有效，无扰动
  await page.click('.bp-tab[data-bp="COMPUTE"]');
  await page.waitForTimeout(120);
  const cmpValid = await page.locator('#snapshot-body .set-card.state-VALID').count();
  const cmpDist = await page.locator('#snapshot-body .set-card.state-DISTURBED').count();
  const cmpPipe = await page.locator('#snapshot-body .id-chip.cmp').first().textContent();
  check('COMPUTE 独立状态：set0 VALID 且管线 P_C', cmpValid >= 1 && cmpDist === 0 && cmpPipe.includes('P_C'),
    `valid=${cmpValid} dist=${cmpDist} pipe=${cmpPipe}`);
  await page.screenshot({ path: path.join(SHOT, '02-compute-isolated.png') });
  await page.click('.bp-tab[data-bp="GRAPHICS"]');
  await page.waitForTimeout(80);

  // 3) 违规列表点击上游肇事芯片 → 跳转到 cmd 9 帧 10
  await page.click('.viol-card .v-chip.cul[data-jump="9"]');
  await page.waitForTimeout(300);
  const labelAfterJump = await page.textContent('#step-label');
  check('点击肇事 #9 跳转到帧 10', labelAfterJump.trim() === '10 / 12', labelAfterJump.trim());
  const flashRow = await page.locator('.vl-row.flash').count();
  check('目标命令行高亮闪烁', flashRow >= 1);

  // 4) 步进按钮：上一步到帧 9（cmd 8 draw 之后 → 应无违规、状态仍有效）
  await page.click('#step-prev');
  await page.waitForTimeout(120);
  const label9 = await page.textContent('#step-label');
  check('上一步 → 帧 9', label9.trim() === '9 / 12', label9.trim());
  // 帧 9 = cmd8(draw) 之后：GRAPHICS 两个集合仍 VALID（compute 段未污染 graphics）
  const validAt8 = await page.locator('#snapshot-body .set-card.state-VALID').count();
  check('cmd8 后 GRAPHICS set0/1 仍 VALID（跨绑定点不误报）', validAt8 === 2, `valid=${validAt8}`);

  // 5) 键盘右移两次到帧 11（cmd10 push 之后）再到 12
  await page.focus('body');
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(80);
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(80);
  const labelEnd = await page.textContent('#step-label');
  check('键盘 →→ 到帧 11? 实际', labelEnd.trim().startsWith('11'), labelEnd.trim());
  await page.click('#step-next');
  await page.waitForTimeout(120);

  // 6) 编辑插入命令 → 重算 → 导出结构
  const before = await page.evaluate(() => window.DPApp.state.doc.commands.length);
  await page.evaluate(() => window.DPApp.openCmdModal('insert', 11));
  await page.waitForSelector('#cmd-modal:not([hidden])', { timeout: 3000 });
  const opValue = await page.selectOption('#f-op', 'draw');
  await page.click('#cmd-modal-save');
  await page.waitForTimeout(400);
  const after = await page.evaluate(() => window.DPApp.state.doc.commands.length);
  check('插入命令后命令数 12 → 13', before === 12 && after === 13, `${before} -> ${after}`);
  const exp = await page.evaluate(() => window.DPApp.exportObject());
  check('导出含 summary/violations/commands', !!(exp.summary && Array.isArray(exp.violations) && Array.isArray(exp.commands)));
  check('导出 violations 按 cmd_index 升序', exp.violations.every((v, i) => i === 0 || exp.violations[i - 1].cmd_index <= v.cmd_index));
  check('插入的 draw 产生新违规（共 4 条，末条 cmd=12）', exp.violations.length === 4 && exp.violations.at(-1).cmd_index === 12,
    `rows=${exp.violations.length} last=${exp.violations.at(-1)?.cmd_index}`);
  check('导出违规字段恰好为 spec 8 字段', exp.violations.every((v) =>
    ['cmd_index', 'bind_point', 'kind', 'set', 'binding', 'byte_range', 'stages', 'culprit_cmd']
      .every((k) => k in v) && Object.keys(v).length === 8));

  // 7) 撤销恢复 12 条
  await page.click('#btn-undo');
  await page.waitForTimeout(300);
  const undone = await page.evaluate(() => window.DPApp.state.doc.commands.length);
  check('撤销后恢复 12 条', undone === 12, `len=${undone}`);

  // 8) 通过 HTTP 读取仓库 zip（验证 zipread + DecompressionStream 路径）
  await page.click('#btn-fetch-zip');
  await page.waitForFunction(() => window.DPApp.state.sourceName.includes('zip'), { timeout: 8000 });
  const zipV = await page.textContent('#viol-count');
  check('从仓库 zip 载入并校验（2 违规）', zipV.trim() === '2', zipV.trim());

  // 9) 40k 压测按钮
  await page.click('#btn-stress');
  await page.waitForFunction(() => window.DPApp.state.doc.commands.length === 40000, { timeout: 15000 });
  await page.waitForTimeout(1200); // 等待重算渲染
  const cmdPill = await page.textContent('#cmd-count');
  const canvasH = await page.locator('#cmd-canvas').evaluate((el) => Number.parseFloat(el.style.height));
  const renderedRows = await page.locator('#cmd-canvas .vl-row').count();
  check('压测载入 40000 命令且虚拟列表画布高度=1840000px', cmdPill.trim() === '40000/40000' && Math.abs(canvasH - 1840000) < 1,
    `pill=${cmdPill.trim()} canvasH=${canvasH}`);
  check('虚拟滚动只渲染可视行（<60 行 DOM）', renderedRows < 60, `dom rows=${renderedRows}`);
  const timingText = await page.locator('.kpi').nth(5).locator('.k-value').textContent();
  const timingMs = Number(timingText.replace(/[^\d.]/g, ''));
  check('页面显示校验耗时 < 2000ms', timingMs > 0 && timingMs < 2000, `${timingMs}ms`);
  await page.evaluate(() => window.DPApp.setFrame(40000));
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(SHOT, '03-stress-40k.png') });

  // 10) 手机宽度截图与横向溢出检查
  await page.setViewportSize({ width: 420, height: 900 });
  await page.waitForTimeout(300);
  const overflowX = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  check('420px 宽度无页面级横向滚动', overflowX, `scrollWidth=${await page.evaluate(() => document.documentElement.scrollWidth)}`);
  await page.screenshot({ path: path.join(SHOT, '04-mobile.png'), fullPage: false });

  // 11) 重新载入样例，导出模态可打开
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.click('#btn-sample');
  await page.waitForTimeout(300);
  await page.click('#btn-export');
  await page.waitForSelector('#export-modal:not([hidden])', { timeout: 3000 });
  const exportLen = await page.inputValue('#export-json');
  check('导出模态包含完整 JSON 文本', exportLen.length > 100 && exportLen.includes('"violations"'));
  await page.screenshot({ path: path.join(SHOT, '05-export-modal.png') });

} catch (e) {
  errors.push('smoke exception: ' + e.stack);
} finally {
  await browser.close();
  server.close();
}

if (errors.length) {
  console.error('\n浏览器控制台/运行错误：');
  for (const e of errors) console.error(' -', e);
}
const failed = checks.filter((c) => !c.ok);
console.log(`\n冒烟检查 ${checks.length - failed.length}/${checks.length} 通过；截图目录 ${SHOT}`);
if (errors.length || failed.length) {
  process.exit(1);
}
console.log('🎉 browser smoke passed');
