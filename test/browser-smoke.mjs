// 浏览器端冒烟测试：用全局 Playwright + 缓存 Chromium 驱动真实页面。
// 运行：node test/browser-smoke.mjs
import { createRequire } from 'node:module';
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const require = createRequire('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/');
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8231/index.html';
const SHOT_DIR = '/tmp/et-shots';
mkdirSync(SHOT_DIR, { recursive: true });

const candidates = [
  '/home/wendy/.cache/ms-playwright/chromium_headless_shell-1255/chrome-linux64/headless_shell',
  '/home/wendy/.cache/ms-playwright/chromium_headless_shell-1255/chrome-linux/headless_shell',
  '/home/wendy/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome',
  '/home/wendy/.cache/ms-playwright/chromium-1200/chrome-linux64/chrome',
];
const executablePath = candidates.find((p) => existsSync(p));
console.log('使用浏览器:', executablePath);

let failures = 0;
const check = (cond, name, extra) => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${extra ? ' → ' + JSON.stringify(extra) : ''}`); }
};

const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--disable-gpu', '--use-angle=swiftshader'],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const consoleErrors = [];
const pageErrors = [];
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('pageerror', (e) => pageErrors.push(String(e && e.stack || e)));

try {
  await page.goto(BASE, { waitUntil: 'networkidle', timeout: 30000 });
  await page.waitForFunction(() => window.__ET && window.__ET.state.result, { timeout: 15000 });
  await page.waitForFunction(() => window.__ET.state.result?.ok === true && window.__ET.state.result.sequence.join(',') === '3,2,-3', { timeout: 10000 });
  console.log('[1] 自动载入仓库样例并求解');
  const st1 = await page.evaluate(() => ({ seq: window.__ET.state.result.sequence, j1: window.__ET.state.result.totals.cost1, j2: window.__ET.state.result.totals.cost2 }));
  check(JSON.stringify(st1.seq) === '[3,2,-3]', '页面解序列 [3,2,-3]', st1);
  check(st1.j1 === 33 && st1.j2 === 6, '页面费用 J1=33 J2=6', st1);
  const badge = await page.textContent('#badgeStatus');
  check(/已求解/.test(badge), '状态徽标显示已求解', badge);
  const cardText = await page.textContent('#summaryCards');
  check(cardText.includes('33'), '摘要卡显示 J1=33');
  const rowCount = await page.locator('#tableBody tr.slot-row').count();
  check(rowCount === 3, '表格渲染 3 个槽行', rowCount);
  const svgPaths = await page.locator('#chart path').count();
  check(svgPaths >= 2, '时间线 SVG 绘制阶梯路径', svgPaths);
  const chipCount = await page.locator('#tableBody .chip').count();
  check(chipCount === 3 * 13, '样例每槽 13 个候选芯片共 39', chipCount);
  await page.screenshot({ path: join(SHOT_DIR, '01-sample-desktop.png'), fullPage: true });

  console.log('[2] 冲突演示');
  await page.getByRole('button', { name: '冲突演示 · 长音漂移' }).click();
  await page.waitForFunction(() => window.__ET.state.result?.ok && window.__ET.state.result.sequence.join(',') === '-1,3,-5,2', { timeout: 10000 });
  const conf = await page.evaluate(() => {
    const r = window.__ET.state.result;
    const h = r.slots.flatMap((s) => s.notes.filter((n) => n.id === 'H').map((n) => n.actual));
    return { seq: r.sequence, hActual: h, naiveJumps: window.__ET.state.naive.heldJumpCount, maxJump: window.__ET.state.naive.maxHeldJump };
  });
  check(JSON.stringify(conf.seq) === '[-1,3,-5,2]', '冲突演示序列 [-1,3,-5,2]', conf);
  check(conf.hActual.every((v) => v === -1), '长音 H 四槽实际偏移恒为 -1', conf.hActual);
  check(conf.naiveJumps === 3 && conf.maxJump === 8, '朴素方案 3 处跳变、最大 8 cent', conf);
  const noteText = await page.textContent('#compareNote');
  check(noteText.includes('长音漂移') || noteText.includes('跳变'), '对比说明展示跳变代价');
  const contLines = await page.locator('#chart line[stroke^="hsl"]').count();
  check(contLines === 1, '图表绘制 1 条延续音水平轨迹（仅 H）', contLines);
  await page.screenshot({ path: join(SHOT_DIR, '02-conflict-desktop.png'), fullPage: true });

  console.log('[3] 无解演示');
  await page.getByRole('button', { name: '无解演示 · 约束矛盾' }).click();
  await page.waitForFunction(() => window.__ET.state.result && window.__ET.state.result.ok === false, { timeout: 10000 });
  const inf = await page.evaluate(() => ({ idx: window.__ET.state.result.firstUnreachable.index, num: window.__ET.state.result.firstUnreachable.slotNumber, reasons: window.__ET.state.result.firstUnreachable.reasons }));
  check(inf.idx === 2 && inf.num === 3, '首个不可达为第 3 槽 index=2', inf);
  check(inf.reasons.some((r) => r.includes('矛盾')), '诊断含矛盾原因', inf.reasons);
  const banner = await page.textContent('#resultBanner');
  check(banner.includes('第 3 槽'), '红色横幅指出第 3 槽', banner.slice(0, 120));
  check(await page.locator('#btnExportCsv').isDisabled(), '无解时导出按钮禁用');
  await page.screenshot({ path: join(SHOT_DIR, '03-infeasible-desktop.png'), fullPage: true });

  console.log('[4] 回到样例并测试锁定交互');
  await page.getByRole('button', { name: /仓库样例/ }).first().click();
  await page.waitForFunction(() => window.__ET.state.result?.ok && window.__ET.state.result.sequence.join(',') === '3,2,-3', { timeout: 10000 });
  // 锁定槽 0 = 0（点击候选芯片）
  await page.locator('#tableBody .chip[data-i="0"][data-v="0"]').click();
  await page.waitForFunction(() => window.__ET.state.locks[0] === 0 && window.__ET.state.result.sequence[0] === 0, { timeout: 10000 });
  const lockedSeq = await page.evaluate(() => window.__ET.state.result.sequence);
  check(lockedSeq[0] === 0, '锁定槽0=0 被遵守', lockedSeq);
  const lockChip = await page.locator('#tableBody .chip.locked-chip[data-i="0"]').count();
  check(lockChip === 1, '锁定芯片呈现 locked 样式');
  // 再次点击同一锁定值解除
  await page.locator('#tableBody .chip.locked-chip[data-i="0"]').click();
  await page.waitForFunction(() => Object.keys(window.__ET.state.locks).length === 0 && window.__ET.state.result.sequence.join(',') === '3,2,-3', { timeout: 10000 });
  check(true, '再次点击锁定值解除并恢复原解');
  // 锁一个导致无解的值：槽 2 锁 99（不在候选）
  await page.evaluate(() => { window.__ET.state.locks[2] = 99; window.__ET.runSolve(); });
  await page.waitForFunction(() => window.__ET.state.result?.ok === false && window.__ET.state.result.firstUnreachable.index === 2, { timeout: 10000 });
  check(true, '经状态钩子注入非法锁后定位第 3 槽不可达');
  // 清除锁定按钮
  await page.click('#btnClearLocks');
  await page.waitForFunction(() => window.__ET.state.result?.ok === true && window.__ET.state.result.sequence.join(',') === '3,2,-3', { timeout: 10000 });
  check(true, '清除全部锁定恢复可行解');

  console.log('[5] 试听（调律 / 等律 / 朴素）');
  await page.click('#modeSeg button[data-mode="tuned"]');
  await page.click('#btnPlay');
  await page.waitForFunction(() => window.__ET.state.playing === true && window.__ET.state.player.ctx !== null, { timeout: 8000 });
  await page.waitForTimeout(900);
  const audioInfo = await page.evaluate(() => ({ sr: window.__ET.state.player.sampleRate, current: document.getElementById('nowSlot').textContent, fill: document.getElementById('progressFill').style.width }));
  check(audioInfo.sr === 48000, 'AudioContext 运行在 48000Hz', audioInfo);
  check(/第 \d+ 槽/.test(audioInfo.current) && parseFloat(audioInfo.fill) > 0, '播放进度推进', audioInfo);
  const oscCount = await page.evaluate(() => window.__ET.state.player.allOscs.size);
  check(oscCount >= 2, '已创建振荡器（含跨槽延续声部）', oscCount);
  await page.click('#btnStop');
  await page.waitForFunction(() => window.__ET.state.playing === false, { timeout: 5000 });
  check(true, '停止播放');
  // 朴素模式调度不报错
  await page.click('#modeSeg button[data-mode="naive"]');
  await page.click('#btnPlay');
  await page.waitForTimeout(700);
  const naivePlaying = await page.evaluate(() => window.__ET.state.playing && window.__ET.state.player.mode === 'naive');
  check(naivePlaying, '朴素跳变示范模式可播放');
  await page.click('#btnStop');
  // 等律模式
  await page.click('#modeSeg button[data-mode="et"]');
  await page.click('#btnPlay');
  await page.waitForTimeout(500);
  const etPlaying = await page.evaluate(() => window.__ET.state.playing && window.__ET.state.player.mode === 'et');
  check(etPlaying, '等律模式可播放');
  await page.click('#btnStop');

  console.log('[6] 导出 CSV / WAV');
  const [csvDownload] = await Promise.all([
    page.waitForEvent('download', { timeout: 15000 }),
    page.click('#btnExportCsv'),
  ]);
  const csvPath = join(SHOT_DIR, 'export.csv');
  await csvDownload.saveAs(csvPath);
  const csvText = readFileSync(csvPath, 'utf8');
  check(csvText.includes('slot_index') && csvText.includes('note_id') && csvText.split('\r\n').length === 1 + 6, 'CSV 下载内容正确（表头+6 音符行）', csvText.split('\r\n').length);
  const [wavDownload] = await Promise.all([
    page.waitForEvent('download', { timeout: 30000 }),
    page.click('#btnWav'),
  ]);
  const wavPath = join(SHOT_DIR, 'export.wav');
  await wavDownload.saveAs(wavPath);
  const wavBuf = readFileSync(wavPath);
  check(wavBuf.slice(0, 4).toString() === 'RIFF' && wavBuf.readUInt32LE(24) === 48000, 'WAV 下载为 48kHz RIFF', { size: wavBuf.length });

  console.log('[7] 2400 槽压力演示（页面内）');
  await page.getByRole('button', { name: '2400 槽 / 120 秒压力' }).click();
  await page.waitForFunction(() => window.__ET.state.result?.ok && window.__ET.state.result.N === 2400, { timeout: 20000 });
  await page.waitForFunction(() => document.querySelectorAll('#tableBody tr.slot-row').length === 100, { timeout: 15000 });
  const stress = await page.evaluate(() => ({ ms: window.__ET.state.result.stats.elapsedMs, rows: document.querySelectorAll('#tableBody tr.slot-row').length, svgEls: document.querySelectorAll('#chart *').length, total: window.__ET.state.norm.model.totalMs }));
  check(stress.total === 120000, '压力数据总长 120000ms', stress);
  check(stress.ms < 5000, `页面求解耗时 ${stress.ms}ms < 5000`);
  check(stress.rows === 100, '分页首页渲染 100 行', stress.rows);
  check(stress.svgEls > 2000, 'SVG 完整绘制（候选线/阶梯/柱）', stress.svgEls);
  // 回归：2400 项朴素序列不得整段内联进对比说明（曾把移动端页面撑到近 9000px）
  const noteLen = await page.evaluate(() => document.getElementById('compareNote').textContent.length);
  check(noteLen < 700, `对比说明对长序列做预览截断（文本 ${noteLen} 字符）`, noteLen);
  // 翻页 + 跳转末槽
  await page.click('#pager button[data-page="next"]');
  await page.waitForTimeout(150);
  check((await page.locator('#tableBody tr.slot-row').count()) === 100, '第二页仍 100 行');
  await page.fill('#jumpSlot', '2400');
  await page.click('#btnJump');
  await page.waitForTimeout(300);
  const lastRow = await page.evaluate(() => document.querySelector('#tableBody tr[data-slot="2399"]') !== null);
  check(lastRow, '跳转槽 2400 定位到末槽行');
  await page.screenshot({ path: join(SHOT_DIR, '04-stress-desktop.png'), fullPage: false });

  console.log('[8] 移动端视口');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOT_DIR, '05-mobile.png'), fullPage: true });
  const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= 390 + 2);
  check(mobileOverflow, '390px 宽度无横向页面溢出', await page.evaluate(() => document.documentElement.scrollWidth));

  console.log('[9] 控制台错误检查');
  check(pageErrors.length === 0, '无未捕获页面异常', pageErrors);
  const interestingConsole = consoleErrors.filter((t) => !/favicon|Failed to load resource.*favicon/i.test(t));
  check(interestingConsole.length === 0, '无 console.error（除 favicon）', interestingConsole.slice(0, 5));
} catch (e) {
  failures++;
  console.error('冒烟脚本异常:', e);
  if (pageErrors.length) console.error('期间页面未捕获异常:\n' + pageErrors.join('\n---\n'));
  await page.screenshot({ path: join(SHOT_DIR, 'error.png'), fullPage: true }).catch(() => {});
} finally {
  await browser.close();
}

console.log(`\n==== 浏览器冒烟：${failures === 0 ? '全部通过' : failures + ' 项失败'} ====`);
process.exit(failures ? 1 : 0);
