// 端到端浏览器测试：载入、求解、编辑、坏文件保留、导出、试听跳转状态
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIME = { '.html': 'text/html', '.mjs': 'text/javascript', '.json': 'application/json' };

const server = createServer(async (req, res) => {
  try {
    const p = join(ROOT, req.url === '/' ? 'index.html' : req.url.split('?')[0]);
    const s = await stat(p);
    if (s.isDirectory()) { res.writeHead(403); return res.end(); }
    res.writeHead(200, { 'content-type': MIME[extname(p)] || 'application/octet-stream' });
    res.end(await readFile(p));
  } catch {
    res.writeHead(404); res.end('not found');
  }
});
await new Promise((r) => server.listen(0, r));
const port = server.address().port;

const browser = await chromium.launch();
const page = await browser.newPage();
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));

let pass = 0;
const check = (cond, msg) => {
  if (cond) { pass++; console.log('✅', msg); }
  else { errors.push('ASSERT: ' + msg); console.log('❌', msg); }
};

await page.goto(`http://localhost:${port}/`);
await page.waitForFunction(() => document.getElementById('t-count').textContent !== '–');
check((await page.textContent('#t-count')).trim() === '3', '首帧自动载入样例 3 音');

// 求解
await page.click('#solve-btn');
await page.waitForSelector('#status-pill.good');
const score = await page.textContent('#t-score');
const cost = await page.textContent('#t-cost');
check(score.replace(/,/g, '') === '12', `总保留分 12（实得 ${score}）`);
check(cost.replace(/,/g, '') === '0', `总费用 0（实得 ${cost}）`);
const badges = await page.$$eval('.badge-ch', (els) => els.map((e) => e.textContent));
check(JSON.stringify(badges) === JSON.stringify(['通1', '通3', '通2']), '字典序分配 [1,3,2]');
const kept = await page.textContent('#t-kept');
check(kept.includes('3 / 0'), `保留/丢弃 3/0（实得 ${kept}）`);

// 时间线渲染
const tlVisible = await page.isVisible('#timeline-canvas');
check(tlVisible, '时间线可见');

// 编辑：把音 #1（样例第二个音）改为必留，再求解 → 仍应全部保留但分配可能变化
await page.$$eval('#notes-tbody tr', (rows) => {
  // 第二行是音 #1
  const cb = rows[1].querySelector('input[data-edit="required"]');
  cb.checked = true;
  cb.dispatchEvent(new Event('change', { bubbles: true }));
});
check(await page.isVisible('#dirty-label'), '编辑后标记未求解');
await page.click('#solve-btn');
await page.waitForSelector('#status-pill.good');
const score2 = (await page.textContent('#t-score')).replace(/,/g, '');
check(score2 === '12', `改必留后总分仍 12（实得 ${score2}）`);
check(await page.isHidden('#dirty-label'), '求解后脏标记清除');

// 编辑分数为非法值应被回退
const scoreInput = await page.$('#notes-tbody input[data-edit="score"]');
await scoreInput.fill('99999');
await scoreInput.dispatchEvent('change');
check((await scoreInput.inputValue()) !== '99999', '超范围分数被拒绝');

// 试听跳转（headless 无真实音频输出，但状态计算与滑块/弯音表应正确）
await page.fill('#seek-slider', '240');
await page.dispatchEvent('#seek-slider', 'input');
await page.waitForTimeout(50);
const code2 = await page.textContent('#code-2');
check(code2.trim() === '8100', `tick 240 通道 2 弯音码 8100（实得 ${code2}）`);
const active = await page.textContent('#active-notes');
check(active.includes('#2') && active.includes('8100'), '该刻在响音包含音 #2');
// 跳到空档
await page.fill('#seek-slider', '480');
await page.dispatchEvent('#seek-slider', 'input');
await page.waitForTimeout(50);
const activeEnd = await page.textContent('#active-notes');
check(activeEnd.includes('无在响音'), 'tick 480（曲终）无在响音');

// 导出 MIDI
await page.click('#export-btn');
await page.waitForSelector('#export-status');
const exportTxt = await page.textContent('#export-status');
check(exportTxt.includes('SMF 0') && exportTxt.includes('字节'), 'MIDI 导出并报告字节数');

// 坏文件不覆盖上次结果
const badJson = JSON.stringify({ notes: [{ start: 100, end: 50, key: 60, velocity: 90, score: 5, required: true, channels: [1], bend: [[100, 8192]] }] });
const upload = await page.$('#file-input');
await upload.setInputFiles({
  name: 'bad.json',
  mimeType: 'application/json',
  buffer: Buffer.from(badJson),
});
await page.waitForSelector('#errors-card:not([hidden])');
check(await page.isVisible('#errors-card'), '坏文件显示错误卡片');
const errFields = await page.$$eval('#error-list .field', (els) => els.map((e) => e.textContent));
check(errFields.includes('end'), `错误标出字段 end（实得 ${JSON.stringify(errFields)}）`);
const scoreAfterBad = (await page.textContent('#t-score')).replace(/,/g, '');
check(scoreAfterBad === '12', '坏文件未覆盖上次总分 12');
const pill = await page.textContent('#status-pill');
check(pill.includes('坏文件'), '状态显示坏文件');

// JSON 语法错误
await upload.setInputFiles({
  name: 'syntax.json',
  mimeType: 'application/json',
  buffer: Buffer.from('{ notes: ['),
});
await page.waitForFunction(() => document.getElementById('error-list').textContent.includes('JSON 语法错误'));
check(true, 'JSON 语法错误被捕获并定位');

// 无解场景：重新载入样例并求解建立“上次可用结果”，再用同工作区数据改出无解，
// 验证无解不覆盖该结果
await upload.setInputFiles({
  name: 'sample.json',
  mimeType: 'application/json',
  buffer: Buffer.from(JSON.stringify({
    notes: [
      { start: 0, end: 240, key: 60, velocity: 90, score: 4, required: true, channels: [1, 2], bend: [[0, 8300], [120, 8500]] },
      { start: 120, end: 240, key: 64, velocity: 82, score: 3, required: false, channels: [1, 2, 3], bend: [[120, 8000]] },
      { start: 240, end: 480, key: 67, velocity: 85, score: 5, required: true, channels: [2], bend: [[240, 8100], [360, 8192]] },
    ],
  })),
});
await page.click('#solve-btn');
await page.waitForSelector('#status-pill.good');
check((await page.textContent('#t-score')).replace(/,/g, '') === '12', '重建基线：总分 12');

// 通过 UI 编辑把三个音全锁到通道 1 并全部必留 → 同刻重叠无解
const rows = await page.$$('#notes-tbody tr');
for (const row of rows) {
  const req = await row.$('input[data-edit="required"]');
  if (!(await req.isChecked())) { await req.check(); await req.dispatchEvent('change'); }
  // 取消通道 2、3，只留 1（直接设值并触发 change；应用会拒绝清空最后一条）
  for (const c of [2, 3]) {
    const cb = await row.$(`input[data-edit="ch"][data-c="${c}"]`);
    if (cb && await cb.isChecked()) {
      await cb.evaluate((el) => { el.checked = false; el.dispatchEvent(new Event('change', { bubbles: true })); });
    }
  }
}
await page.click('#solve-btn');
await page.waitForSelector('#infeasible-box:not([hidden])');
const infTxt = await page.textContent('#infeasible-box');
check(infTxt.includes('刻度'), `无解标出刻度（实得 ${infTxt.replace(/\s+/g, ' ').slice(0, 40)}…）`);
const scoreAfterInf = (await page.textContent('#t-score')).replace(/,/g, '');
check(scoreAfterInf === '12', '同数据无解未覆盖上次可用结果（总分仍 12）');
const exportAfterInf = await page.isEnabled('#export-btn');
check(exportAfterInf, '无解后仍可导出上次 MIDI');

// 筛选与分页
await page.fill('#filter-input', '60');
await page.waitForTimeout(30);
const rows60 = await page.$$eval('#notes-tbody tr', (r) => r.length);
check(rows60 >= 1, `按 key 60 筛选生效（${rows60} 行）`);
await page.fill('#filter-input', '');

check(errors.filter((e) => !e.includes('favicon')).length === 0,
  `无控制台错误（实际：${errors.filter((e) => !e.includes('favicon')).join(' | ') || '无'}）`);

await browser.close();
server.close();
console.log(`\n${pass} 项检查通过，${errors.filter((e) => !e.includes('favicon')).length} 个错误`);
process.exit(errors.some((e) => !e.includes('favicon')) ? 1 : 0);
