// 端到端浏览器测试（Playwright）：载入样本、对齐、锁无解、撤销恢复、导出 JSON/VTT。
// 运行：先在仓库根启动静态服务，再 node scripts/e2e.mjs
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { chromium } = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8099';
const SAMPLE = '/home/wendy/jianzhi/feedback-tasks/phoneme-lock-aligner/samples/extracted/score.json';
const WAV = '/home/wendy/jianzhi/feedback-tasks/phoneme-lock-aligner/samples/extracted/scratch.wav';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓', name); }
  else { console.error('  ✗ FAIL', name, extra); process.exitCode = 1; }
};

const browser = await chromium.launch();
const page = await browser.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await page.goto(BASE);
await page.waitForFunction(() => document.readyState === 'complete');
await sleep(200);

// 1. 载入 score.json
await page.setInputFiles('#fileScore', SAMPLE);
await page.waitForFunction(() => document.querySelector('#status').className.includes('ok'), { timeout: 8000 });
const status1 = await page.textContent('#status');
check('对齐成功状态', /总成本 0/.test(status1), status1);
const info1 = await page.textContent('#info');
check('信息面板显示成本', /总成本：/.test(info1), info1);

// 2. 载入 WAV 并生成包络
await page.setInputFiles('#fileWav', WAV);
await sleep(300);
check('WAV 载入无错误', !errors.some((e) => /WAV|音频|audio/i.test(e)), errors.join(' | '));

// 3. 热图渲染（canvas 有内容）
const drawn = await page.evaluate(() => {
  const c = document.querySelector('#canvas');
  const ctx = c.getContext('2d');
  const data = ctx.getImageData(0, 0, c.width, c.height).data;
  let nonBlack = 0;
  for (let i = 3; i < data.length; i += 4) if (data[i] > 0) nonBlack++;
  return nonBlack > 1000;
});
check('Canvas 绘制出内容', drawn);

// 4. 加一个必然无解的锁：音素 0 只允许在最后一帧进入（但前面帧它必须出现）
//    用 UI 两次 Shift+点击划定。直接通过文件不可控，改为在页面内调用状态较难，
//    这里用锁面板逻辑：构造一个无解 score 通过重新载入。
const noSolve = JSON.parse(readFileSync(SAMPLE, 'utf8'));
noSolve.locks = { '0': [[35, 35]] }; // 首音素被锁到最后一帧首次进入，导致前面无法推进到 b 并收尾
const noSolvePath = '/tmp/nosolve.json';
writeFileSync(noSolvePath, JSON.stringify(noSolve));
await page.setInputFiles('#fileScore', noSolvePath);
await sleep(500);
const statusErr = await page.textContent('#status');
check('锁定无解被标出', /无解|不存在完整路径/.test(statusErr), statusErr);
const banner = await page.textContent('#info');
check('无解横幅显示', /不存在完整路径|无解/.test(banner), banner);

// 5. 重新载入正常样本，加锁再撤销，确认恢复原结果
await page.setInputFiles('#fileScore', SAMPLE);
await page.waitForFunction(() => document.querySelector('#status').className.includes('ok'), { timeout: 8000 });
const costBefore = (await page.textContent('#status')).match(/总成本 (\d+)/)[1];

// 通过暴露的应用钩子添加锁（等价于 UI 两次 Shift+点击划定闭区间）
await page.evaluate(async () => window.__app.addLockRange(0, 6, 8));
await page.waitForFunction(() => /完成|无解/.test(document.querySelector('#status').textContent), { timeout: 8000 });
const lockRows = await page.locator('#lockList .lock-row').count();
check('锁区间已添加到面板', lockRows >= 1, `rows=${lockRows}`);

// 撤销
await page.click('#btnUndo');
await sleep(200);
const statusAfterUndo = await page.textContent('#status');
check('撤销后恢复结果', new RegExp(`总成本 ${costBefore}`).test(statusAfterUndo), statusAfterUndo);
const lockRowsAfter = await page.locator('#lockList .lock-row').count();
check('撤销后锁被移除', lockRowsAfter === 0, `rows=${lockRowsAfter}`);

// 6. 导出按钮存在且可点（下载在 headless 下用事件捕获文件名与内容）
const [jsonReq] = await Promise.all([
  page.waitForEvent('download').catch(() => null),
  page.click('#btnJson'),
]);
check('JSON 导出触发下载', !!jsonReq, 'no download');
if (jsonReq) check('JSON 文件名', jsonReq.suggestedFilename() === 'alignment.json', jsonReq.suggestedFilename());

const [vttReq] = await Promise.all([
  page.waitForEvent('download').catch(() => null),
  page.click('#btnVtt'),
]);
check('VTT 导出触发下载', !!vttReq, 'no download');
if (vttReq) check('VTT 文件名', vttReq.suggestedFilename() === 'subtitles.vtt', vttReq.suggestedFilename());

check('全程无未捕获 JS 错误', errors.length === 0, errors.join(' | '));

await browser.close();
console.log(`\n${pass} 项检查通过`);
if (process.exitCode) process.exit(process.exitCode);
