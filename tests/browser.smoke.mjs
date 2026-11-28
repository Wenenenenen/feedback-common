// 页面 headless 冒烟测试：node tests/browser.smoke.mjs
// 用全局 Playwright 驱动 chromium，验证完整交互链路
import { chromium } from '/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright/index.mjs';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json' };
const server = createServer((req, res) => {
  const p = req.url === '/' ? '/index.html' : req.url.split('?')[0];
  try {
    const data = readFileSync(join(root, p));
    res.writeHead(200, { 'content-type': mime[extname(p)] || 'application/octet-stream' });
    res.end(data);
  } catch { res.writeHead(404); res.end('not found'); }
});
await new Promise((r) => server.listen(0, r));
const port = server.address().port;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
let pass = 0;
const ok = (name, cond) => { if (!cond) throw new Error('断言失败: ' + name); pass++; console.log('  ok -', name); };

await page.goto(`http://localhost:${port}/index.html`);
await page.waitForSelector('#btn-sample');
ok('页面加载无脚本错误（初始）', errors.length === 0);

// 载入示例
await page.click('#btn-sample');
await page.waitForFunction(() => document.querySelector('#grid-meta').textContent.includes('4×3'));
ok('示例网格载入并显示尺寸', (await page.textContent('#grid-meta')).includes('4×3'));

// 单格查询：点「对该单格查询」（默认 [0,0]）
await page.click('#btn-query');
await page.waitForFunction(() => document.querySelector('#query-result').textContent.includes('总权重'));
ok('单格查询返回总权重', (await page.textContent('#query-result')).includes('1'));

// 矩形查询 [-1,0,2,2] -> 金值 W=7, mean -2/7
await page.fill('#in-x0', '-1'); await page.fill('#in-y0', '0');
await page.fill('#in-x1', '2'); await page.fill('#in-y1', '2');
await page.click('#btn-rect-query');
await page.waitForFunction(() => document.querySelector('#query-result').textContent.includes('-2/7'));
const qr = await page.textContent('#query-result');
ok('矩形查询金值 mean=-2/7', qr.includes('-2/7'));
ok('矩形查询金值 cov xx=73/49', qr.includes('73/49'));
ok('椭圆画布已绘制', await page.evaluate(() => {
  const c = document.querySelector('#ellipse');
  return c.getContext('2d').getImageData(c.width / 2, c.height / 2, 1, 1).data.some((v) => v > 0);
}));

// 非法协方差编辑被拒
await page.fill('#in-cxx', '1'); await page.fill('#in-cxy', '2'); await page.fill('#in-cyy', '1');
await page.click('#btn-apply');
await page.waitForFunction(() => document.querySelector('#edit-status').textContent.includes('拒绝'));
ok('非半正定协方差编辑被拒绝并报格', (await page.textContent('#edit-status')).includes('格 [0,0]'));

// 合法编辑写入
await page.fill('#in-cxx', '5'); await page.fill('#in-cxy', '2'); await page.fill('#in-cyy', '4');
await page.click('#btn-apply');
await page.waitForFunction(() => document.querySelector('#edit-status').textContent.includes('已写入'));
ok('合法编辑写入成功', (await page.textContent('#edit-status')).includes('已写入'));

// 满额回放（示例仅 3 事件，验证流程与计时）
await page.click('#btn-replay-all');
await page.waitForFunction(() => document.querySelector('#replay-badge').textContent.includes('达标'));
ok('回放完成且标记 15s 达标', (await page.textContent('#replay-badge')).includes('达标'));
ok('回放统计显示查询数 2', (await page.textContent('#m-queries')).trim() === '2');

// 单步与复位
await page.click('#btn-reset-replay');
await page.click('#btn-step');
ok('单步回放推进', (await page.textContent('#replay-status')).includes('单步 1/3'));

// 导出（headless 下下载落到临时目录，验证按钮不报错即可）
await page.click('#btn-export');
await page.waitForTimeout(300);
ok('导出按钮执行无页面错误', errors.filter((e) => !e.includes('favicon')).length === 0);

// 拖拽框选
const box = await page.locator('#grid').boundingBox();
await page.mouse.move(box.x + box.width * 0.1, box.y + box.height * 0.1);
await page.mouse.down();
await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.6);
await page.mouse.up();
await page.waitForTimeout(200);
ok('拖拽生成框选矩形', (await page.textContent('#select-chip')).includes('框选'));

// 零权矩形无样本
await page.fill('#in-x0', '0'); await page.fill('#in-y0', '0');
await page.fill('#in-x1', '0'); await page.fill('#in-y1', '0');
await page.click('#btn-rect-query');
await page.waitForFunction(() => document.querySelector('#query-result').textContent.includes('无样本'));
ok('空矩形显示无样本', (await page.textContent('#query-result')).includes('无样本'));

// 深浅色切换
await page.click('#theme-toggle');
ok('主题切换无错误', errors.filter((e) => !e.includes('favicon')).length === 0);

ok('全程无控制台错误', errors.filter((e) => !e.includes('favicon')).length === 0);
await browser.close();
server.close();
console.log(`\n${pass} 项浏览器冒烟测试全部通过`);
process.exit(0);
