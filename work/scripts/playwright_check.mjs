import pw from '/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright/index.js';
import { existsSync } from 'node:fs';
const { chromium } = pw;

const BASE = 'http://127.0.0.1:8317/index.html';
const SHOT = '/home/wendy/jianzhi/feedback-tasks/truetype-outline-raster/work/refpng';
const TTF = '/home/wendy/jianzhi/feedback-tasks/truetype-outline-raster/work/samples-extracted/bench_sans.ttf';
const candidates = [
  '/home/wendy/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome',
  '/home/wendy/.cache/ms-playwright/chromium-1200/chrome-linux64/chrome',
  '/home/wendy/.cache/ms-playwright/chromium-1187/chrome-linux64/chrome',
];
const executablePath = candidates.find(p => existsSync(p));
console.log('using chromium:', executablePath);

const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const page = await browser.newPage({ viewport: { width: 1680, height: 1050 } });
const consoleErrors = [];
const pageErrors = [];
page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('pageerror', e => pageErrors.push(String(e)));

const log = (...a) => console.log('[pw]', ...a);

await page.goto(BASE, { waitUntil: 'networkidle' });
await page.waitForFunction(() => {
  const s = document.getElementById('renderStats')?.textContent || '';
  return s.includes('ms') && !s.includes('等待渲染');
}, { timeout: 20000 });
await page.waitForTimeout(800); // 等 sha/report
log('main stats:', await page.textContent('#renderStats'));
log('covSha:', (await page.textContent('#covSha')).slice(0, 60));
log('verdict:', (await page.textContent('#verdict')).replace(/\s+/g, ' ').slice(0, 120));

// 主画布非白像素统计
const ink = await page.evaluate(() => {
  const c = document.getElementById('mainCanvas');
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  let nonWhite = 0, dark = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i] < 245 || d[i + 1] < 245 || d[i + 2] < 245) nonWhite++;
    if (d[i] < 100 && d[i + 1] < 100 && d[i + 2] < 120) dark++;
  }
  return { nonWhite, dark, w: c.width, h: c.height };
});
log('canvas ink:', JSON.stringify(ink));
await page.screenshot({ path: `${SHOT}/ui-1-render.png` });

// 表格校验行数
const tcRows = await page.locator('#tableChecks .tc-row').count();
log('table check rows:', tcRows);

// 轮廓检查器
await page.click('.tab[data-tab="inspect"]');
await page.waitForTimeout(500);
log('inspect info g2:', await page.textContent('#glyphInfo'));
await page.screenshot({ path: `${SHOT}/ui-2-inspect-g2.png` });
// 选 g10 复合图标
await page.selectOption('#glyphSelect', '10');
await page.waitForTimeout(700);
log('inspect info g10:', await page.textContent('#glyphInfo'));
const compItems = await page.locator('#componentEditor .comp-item').count();
log('component editor items:', compItems);
await page.screenshot({ path: `${SHOT}/ui-3-inspect-g10.png` });

// 编辑 g9 矩阵 m0 = -0.75（先选 g9）
await page.selectOption('#glyphSelect', '9');
await page.waitForTimeout(500);
const m0 = page.locator('#componentEditor input[data-field="m0"]').first();
await m0.fill('-0.75');
await m0.dispatchEvent('change');
await page.waitForTimeout(900);
log('undo disabled after edit?', await page.isDisabled('#btnUndo'));
const bannerHidden = await page.locator('#errorBanner').isHidden();
log('error banner hidden after comp edit:', bannerHidden);
await page.screenshot({ path: `${SHOT}/ui-4-inspect-edit.png` });
// 撤销：应恢复 g9 原始 M a=-1，且撤销按钮禁用
await page.click('#btnUndo');
await page.waitForTimeout(700);
const m0AfterUndo = await page.locator('#componentEditor input[data-field="m0"]').first().inputValue();
log('m0 after undo:', m0AfterUndo, 'undo disabled:', await page.isDisabled('#btnUndo'));
// 重做：回到 -0.75
await page.click('#btnRedo');
await page.waitForTimeout(700);
const m0AfterRedo = await page.locator('#componentEditor input[data-field="m0"]').first().inputValue();
log('m0 after redo:', m0AfterRedo);
await page.click('#btnUndo'); await page.waitForTimeout(400);

// 字距 tab
await page.click('.tab[data-tab="kern"]');
await page.waitForTimeout(400);
log('kern rows:', await page.locator('#kernTable tbody tr').count(), 'gpos rows:', await page.locator('#gposTable tbody tr').count(),
    'text rows:', await page.locator('#textKernTable tbody tr').count());
await page.screenshot({ path: `${SHOT}/ui-5-kern.png`, fullPage: true });
// 编辑 kern (2,3) = -999（第一行 kern 表）
const kernInput = page.locator('#kernTable input.kern-edit').first();
await kernInput.fill('-999'); await kernInput.dispatchEvent('change');
await page.waitForTimeout(900);
log('text kern first effective after edit:', (await page.locator('#textKernTable tbody tr').first().textContent()).replace(/\s+/g, ' ').trim().slice(0, 120));

// 回导校验（会触发下载）
const [download] = await Promise.all([
  page.waitForEvent('download', { timeout: 15000 }).catch(() => null),
  page.click('#btnReimport'),
]);
await page.waitForFunction(() => {
  const t = document.getElementById('reimportResult')?.textContent || '';
  return t.includes('回导') || t.includes('失败');
}, { timeout: 20000 });
await page.waitForTimeout(500);
log('reimport result:', await page.textContent('#reimportResult'));
log('download suggested:', download ? download.suggestedFilename() : '(none)');

// 报告 tab
await page.click('.tab[data-tab="report"]');
await page.waitForTimeout(300);
const reportText = await page.textContent('#reportJson');
const report = JSON.parse(reportText);
log('report keys:', Object.keys(report), 'layout chars:', report.layout.length, 'sha:', report.raster.coverage_sha256?.slice(0, 16));
await page.screenshot({ path: `${SHOT}/ui-6-report.png` });

// 性能基准（浏览器实测）
await page.click('.tab[data-tab="render"]');
await page.click('#btnBench');
await page.waitForFunction(() => (document.getElementById('benchResult')?.textContent || '').includes('ms'), { timeout: 30000 });
log('bench:', (await page.textContent('#benchResult')).replace(/\s+/g, ' ').trim());
await page.screenshot({ path: `${SHOT}/ui-7-bench.png` });

// 上传 bench_sans.ttf 走文件输入（两样本字体名相同，用长 loca 芯片区分）
await page.setInputFiles('#fileInput', TTF);
await page.waitForFunction(() => (document.getElementById('fontMeta')?.textContent || '').includes('long(u32)'), { timeout: 15000 });
await page.waitForTimeout(1200);
log('after upload font:', (await page.textContent('#fontMeta')).replace(/\s+/g, ' ').slice(0, 160));
log('render stats after upload:', (await page.textContent('#renderStats')).slice(0, 120));
await page.screenshot({ path: `${SHOT}/ui-8-upload-bench.png` });

// 切 BGR + 灰度各渲染一次，确认无错
await page.selectOption('#renderMode', 'bgr');
await page.waitForTimeout(700);
await page.selectOption('#renderMode', 'gray');
await page.waitForTimeout(700);
log('mode switch ok, banner hidden:', await page.locator('#errorBanner').isHidden());

log('CONSOLE ERRORS:', consoleErrors.length, consoleErrors.slice(0, 8));
log('PAGE ERRORS:', pageErrors.length, pageErrors.slice(0, 8));
await browser.close();
console.log('PW_DONE');
