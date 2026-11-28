// Playwright 端到端：选中定位、满额计时、导出、错误分类。
// 用法：npm start（8788 端口）后 npm run test:e2e
// 优先本地依赖；否则回退到全局 playwright（NODE_PATH 对 ESM 不生效，故显式解析）。
let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  const { execSync } = await import('node:child_process');
  const { pathToFileURL } = await import('node:url');
  const g = execSync('npm root -g', { encoding: 'utf8' }).trim();
  ({ chromium } = await import(pathToFileURL(g + '/playwright/index.mjs').href));
}

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8788/index.html';
let pass = 0, fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; console.log('  ✓', msg); } else { fail++; console.error('  ✗', msg); }
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await page.goto(BASE);
await page.waitForFunction(() => /最优|无解|超时|出错/.test(document.querySelector('#solvePill').textContent), { timeout: 15000 });

console.log('— 样例首屏');
ok((await page.textContent('#solvePill')).includes('最优'), '首屏自动求解成功');
ok((await page.locator('#hingeTable tbody tr').count()) === 6, '铰链表 6 行');
ok((await page.locator('#netFaces polygon').count()) === 6, '展开图 6 个方片');
ok((await page.textContent('#boundsPill')).includes('格'), '占用范围有显示');

console.log('— 选中切开边 BD，两端都高亮');
await page.click('#hingeTable tbody tr[data-hinge="BD"]');
await page.waitForTimeout(120);
ok((await page.locator('#hingeTable tbody tr.selected').count()) === 1, '选中 1 行');
ok((await page.locator('#netHighlights line').count()) === 2, '切开边有两段高亮线');
ok((await page.locator('#netHighlights circle').count()) === 4, '两端共 4 个端点圆点');

console.log('— 方片页显示格子坐标');
await page.click('#tabFaces');
await page.waitForTimeout(100);
const faceRows = await page.locator('#faceTable tbody tr').count();
ok(faceRows === 6, '方片表 6 行');
const aCells = await page.locator('#faceTable tbody tr[data-face="A"] td').allTextContents();
ok(aCells[1] === '0' && aCells[2] === '0' && aCells[3] === '0', '根片 A 在 (0,0)、旋转 0');

console.log('— 满额输入计时');
const t0 = Date.now();
await page.click('#loadWorst');
await page.waitForFunction(() => /最优|无解|超时/.test(document.querySelector('#solvePill').textContent), { timeout: 15000 });
const dt = Date.now() - t0;
ok(dt < 12000, `满额 18/26 在 ${dt}ms 内返回`);
ok((await page.locator('#hingeTable tbody tr').count()) === 26, '满额 26 条铰链');
await page.click('#tabFaces');
ok((await page.locator('#faceTable tbody tr').count()) === 18, '满额 18 个方片');
const distinct = await page.evaluate(() => {
  const s = window.HingedNet;
  void s;
  const rows = [...document.querySelectorAll('#faceTable tbody tr')].map((tr) => {
    const td = tr.querySelectorAll('td');
    return td[2].textContent + ',' + td[3].textContent;
  });
  return new Set(rows).size;
});
ok(distinct === 18, '18 片的格子坐标互不相同（不重叠）');

console.log('— 导出');
await page.click('#loadSample');
await page.waitForFunction(() => /最优/.test(document.querySelector('#solvePill').textContent), { timeout: 15000 });
const [dSvg] = await Promise.all([page.waitForEvent('download'), page.click('#exportSvg')]);
const [dJson] = await Promise.all([page.waitForEvent('download'), page.click('#exportJson')]);
ok(dSvg.suggestedFilename().endsWith('.svg'), 'SVG 文件名');
ok(dJson.suggestedFilename().endsWith('.json'), 'JSON 文件名');
const fs = await import('node:fs');
const svg = fs.readFileSync(await dSvg.path(), 'utf8');
const layout = JSON.parse(fs.readFileSync(await dJson.path(), 'utf8'));
ok((svg.match(/data-face="/g) || []).length === 6, 'SVG 含 6 个面片');
ok((svg.match(/data-pair="/g) || []).length >= 2, 'SVG 切开边两侧都有配对号');
ok(layout.kept.length === 5 && layout.cutCost === 1, 'JSON kept=5、cutCost=1');
ok(Object.keys(layout.cells).length === 6, 'JSON 含 6 格坐标');
const cutHinge = layout.hinges.find((h) => h.cut);
ok(cutHinge && cutHinge.pair === cutHinge.number, '切开边 pair 号 = 边编号');

console.log('— 端点错配 → 格式错误，指出边号');
const bad = JSON.parse(fs.readFileSync(new URL('../samples/hinged-panel-net.json', import.meta.url), 'utf8'));
bad.hinges[0][4] = 2;
fs.writeFileSync('/tmp/hpn-e2e-bad.json', JSON.stringify(bad));
await page.setInputFiles('#fileInput', '/tmp/hpn-e2e-bad.json');
await page.waitForTimeout(350);
ok((await page.getAttribute('#notice', 'class')).includes('format'), '报格式错误');
const badText = (await page.textContent('#notice')).replace(/\s+/g, ' ');
ok(/EDGE_MISMATCH/.test(badText) && /AC/.test(badText), '指出端点错配边号 AC');
ok((await page.textContent('#solvePill')).includes('输入无效'), '状态条不再残留旧最优解');

console.log('— 合法但无解 → no-solution');
const ns = {
  root: 'A',
  faces: { A: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]], B: [[5, 5, 0], [6, 5, 0], [6, 6, 0], [5, 6, 0]] },
  hinges: [],
};
fs.writeFileSync('/tmp/hpn-e2e-ns.json', JSON.stringify(ns));
await page.setInputFiles('#fileInput', '/tmp/hpn-e2e-ns.json');
await page.waitForTimeout(400);
ok((await page.getAttribute('#notice', 'class')).includes('no-solution'), '报「无解」而非格式错误');

ok(errors.length === 0, '页面无 JS 报错' + (errors.length ? '：' + errors.join(' | ') : ''));

await browser.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
