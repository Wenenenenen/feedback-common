#!/usr/bin/env node
'use strict';
/*
 * ui.smoke.js — Playwright 浏览器端到端冒烟（node tests/ui.smoke.js）。
 * 自启静态服务器服务仓库根目录；使用全局 playwright 与本机 ms-playwright 缓存。
 * 覆盖：自动加载内置样例、canvas 渲染、§7 导出下载与数值、预算重算、
 *       源开关重算、帧联动、WAV 上传、非法文件拒绝、明暗主题、截图。
 */
const path = require('path');
const fs = require('fs');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(__dirname, 'e2e-out');
fs.mkdirSync(OUT, { recursive: true });

const PLAYWRIGHT = '/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright';
const { chromium } = require(PLAYWRIGHT);

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.wav': 'audio/wav', '.md': 'text/markdown; charset=utf-8', '.png': 'image/png',
};
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  const rel = url === '/' ? '/index.html' : url;
  const file = path.join(ROOT, rel);
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found: ' + rel); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log('  PASS  ' + name);
  else { failures++; console.error('  FAIL  ' + name + (detail ? '  -> ' + detail : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const exeCandidates = [
    path.join(process.env.HOME, '.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell'),
    path.join(process.env.HOME, '.cache/ms-playwright/chromium-1255/chrome-linux/chrome'),
  ];
  const executablePath = exeCandidates.find((p) => fs.existsSync(p));
  const browser = await chromium.launch({ executablePath, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon/i.test(m.text())) errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));

  try {
    console.log('1) 打开页面并等待内置样例自动分析完成');
    await page.goto(`http://127.0.0.1:${port}/index.html`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.MBAApp && window.MBAApp.isReady && window.MBAApp.isReady(), null, { timeout: 30000 });
    await page.waitForSelector('#export-json-btn:not([disabled])', { timeout: 5000 });
    await sleep(400);
    const status = await page.textContent('#status-text');
    check('状态以“完成”开头且含帧数', /^完成/.test(status.trim()) && /375 帧/.test(status), status);
    const fileInfo = await page.textContent('#file-info');
    check('文件信息识别内置样例 48k/2s', /tone_noise_sample\.wav/.test(fileInfo) && /48000 Hz/.test(fileInfo) && /2\.00 s/.test(fileInfo), fileInfo);
    check('无控制台错误', errors.length === 0, errors.join('\n'));

    console.log('2) canvas 实际绘制内容');
    for (const id of ['spectrum-canvas', 'smr-canvas', 'bits-canvas', 'timeline-canvas']) {
      const painted = await page.evaluate((cid) => {
        const c = document.getElementById(cid);
        const ctx = c.getContext('2d');
        const d = ctx.getImageData(0, 0, c.width, c.height).data;
        let n = 0;
        for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 0) n++;
        return n;
      }, id);
      check(`${id} 有绘制像素`, painted > 2000, 'pixels=' + painted);
    }

    console.log('3) 导出 JSON 数值与参考基准一致（默认预算 1024 / frame 0）');
    const exp = await page.evaluate(() => window.MBAApp.getExportJSON());
    check('顶层字段', exp.sample_rate === 48000 && exp.frame_count === 375 && exp.frame_bit_budget === 1024,
      JSON.stringify({ sr: exp.sample_rate, fc: exp.frame_count, b: exp.frame_bit_budget }));
    const f0 = exp.frames[0];
    check('frame0 masker 数量=20', f0.maskers.length === 20, 'n=' + f0.maskers.length);
    check('frame0 含 tonal@11 spl≈78.73',
      f0.maskers.some((m) => m.index === 11 && m.type === 'tonal' && Math.abs(m.spl - 78.7314) < 1e-3),
      JSON.stringify(f0.maskers.find((m) => m.index === 11)));
    check('frame0 含 tonal@37 spl≈70.80',
      f0.maskers.some((m) => m.index === 37 && m.type === 'tonal' && Math.abs(m.spl - 70.8049) < 1e-3));
    check('frame0 alloc_level 与参考一致',
      JSON.stringify(f0.alloc_level) === JSON.stringify([5, 7, 2, 2, 7, 1, 1, 2, 2, 2, 2, 3, 2, 2, 3, 2, 2, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      JSON.stringify(f0.alloc_level));
    check('frame0 bits_used=1018 / remaining=6', f0.bits_used === 1018 && f0.bits_remaining === 6,
      `${f0.bits_used}/${f0.bits_remaining}`);
    check('frame0 min_mnr≈12.609', Math.abs(f0.min_mnr - 12.609) < 0.01, String(f0.min_mnr));
    check('每帧字段完整', exp.frames.every((f) => f.smr.length === 32 && f.alloc_level.length === 32));

    console.log('4) 页面表格渲染');
    const maskerRows = await page.locator('#masker-tbody tr').count();
    const allocRows = await page.locator('#alloc-tbody tr').count();
    const traceRows = await page.locator('#trace-tbody tr[data-round]').count();
    check('掩蔽源表行数 > 15', maskerRows > 15, 'rows=' + maskerRows);
    check('子带分配表 32 行', allocRows === 32, 'rows=' + allocRows);
    check('轮次表有记录（约 50 轮）', traceRows >= 40, 'rows=' + traceRows);
    const statusBadges = await page.locator('#masker-tbody .badge.eliminated').count();
    check('存在“邻近淘汰”状态行（审计可见）', statusBadges >= 1, 'count=' + statusBadges);

    console.log('5) 改预算 512 → 重算并反映到导出');
    await page.fill('#budget-number', '512');
    await page.dispatchEvent('#budget-number', 'change');
    await page.waitForFunction(() => /预算 512 bit 已重算/.test(document.getElementById('status-text').textContent), null, { timeout: 10000 });
    const exp512 = await page.evaluate(() => window.MBAApp.getExportJSON());
    check('导出预算字段=512', exp512.frame_bit_budget === 512);
    check('所有帧 bits_used ≤ 512', exp512.frames.every((f) => f.bits_used <= 512));
    check('frame0 在 512 下用量=504/余 8（末轮无负担得起的下一档）',
      exp512.frames[0].bits_used === 504 && exp512.frames[0].bits_remaining === 8,
      `${exp512.frames[0].bits_used}/${exp512.frames[0].bits_remaining}`);
    await page.screenshot({ path: path.join(OUT, '01-budget512.png') });

    console.log('6) 关闭 frame0 的 tonal@11 源 → 重算');
    await page.fill('#budget-number', '1024');
    await page.dispatchEvent('#budget-number', 'change');
    await page.waitForFunction(() => /预算 1024 bit 已重算/.test(document.getElementById('status-text').textContent), null, { timeout: 10000 });
    await page.uncheck('#masker-tbody input[data-id="tonal@11"]');
    await page.waitForFunction(() => /tonal@11 已禁用/.test(document.getElementById('status-text').textContent), null, { timeout: 10000 });
    const expOff = await page.evaluate(() => window.MBAApp.getExportJSON());
    check('禁用后 frame0 masker 无 tonal@11', !expOff.frames[0].maskers.some((m) => m.index === 11 && m.type === 'tonal'));
    check('禁用后 frame0 masker 数=19（与 Python 对拍一致）', expOff.frames[0].maskers.length === 19,
      'n=' + expOff.frames[0].maskers.length);
    // 重新启用
    await page.check('#masker-tbody input[data-id="tonal@11"]');
    await page.waitForFunction(() => /tonal@11 已启用/.test(document.getElementById('status-text').textContent), null, { timeout: 10000 });
    const expOn = await page.evaluate(() => window.MBAApp.getExportJSON());
    check('重新启用后恢复 20 个 masker 与原分配', expOn.frames[0].maskers.length === 20 &&
      JSON.stringify(expOn.frames[0].alloc_level) === JSON.stringify(f0.alloc_level));

    console.log('7) 帧滑块联动');
    await page.fill('#frame-range', '100');
    await page.dispatchEvent('#frame-range', 'input');
    await page.waitForFunction(() => document.getElementById('frame-label').textContent.includes('帧 100 / 374'), null, { timeout: 5000 });
    const tileFrame = await page.textContent('#tile-frame');
    check('瓦片显示帧 100', tileFrame.trim() === '100', tileFrame);
    await page.screenshot({ path: path.join(OUT, '02-frame100.png') });

    console.log('8) 导出下载（§7 JSON）');
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 10000 }),
      page.click('#export-json-btn'),
    ]);
    const dlPath = path.join(OUT, 'ui-export.json');
    await download.saveAs(dlPath);
    const dlJson = JSON.parse(fs.readFileSync(dlPath, 'utf8'));
    check('下载 JSON 可解析且含 375 帧', dlJson.frame_count === 375 && Array.isArray(dlJson.frames));
    check('下载 JSON 与 API 导出一致', JSON.stringify(dlJson) === JSON.stringify(await page.evaluate(() => window.MBAApp.getExportJSON())));

    console.log('9) 通过文件输入重新上传样例 WAV');
    await page.setInputFiles('#wav-file-input', path.join(ROOT, 'samples', 'tone_noise_sample.wav'));
    await page.waitForFunction(() => /^完成/.test(document.getElementById('status-text').textContent) &&
      /375 帧/.test(document.getElementById('status-text').textContent), null, { timeout: 20000 });
    check('上传后重新分析完成', true);

    console.log('10) 非法 WAV 被拒绝并给出原因');
    const bad = path.join(OUT, 'bad.wav');
    fs.writeFileSync(bad, Buffer.from('this is definitely not a wav file' + ' '.repeat(64)));
    await page.setInputFiles('#wav-file-input', bad);
    await page.waitForSelector('#error-banner:not([hidden])', { timeout: 8000 });
    const errText = await page.textContent('#error-banner');
    check('错误横幅说明 RIFF/WAVE 原因', /RIFF\/WAVE|WAV/.test(errText), errText);
    check('状态为拒绝', /拒绝/.test(await page.textContent('#status-text')));
    // 重新载入好样例，清除错误横幅，便于后续截图
    await page.setInputFiles('#wav-file-input', path.join(ROOT, 'samples', 'tone_noise_sample.wav'));
    await page.waitForFunction(() => document.getElementById('error-banner').hidden === true, null, { timeout: 8000 });
    await page.waitForFunction(() => /^完成/.test(document.getElementById('status-text').textContent), null, { timeout: 20000 });

    console.log('11) 深色主题切换并重绘');
    await page.click('#theme-toggle');
    await sleep(200);
    const theme = await page.getAttribute('html', 'data-theme').catch(() => null) ||
      await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    check('data-theme=dark', theme === 'dark', theme);
    await page.screenshot({ path: path.join(OUT, '03-dark.png'), fullPage: false });
    await page.click('#theme-toggle');
    await sleep(200);
    await page.screenshot({ path: path.join(OUT, '04-light-top.png') });
    await page.screenshot({ path: path.join(OUT, '05-full.png'), fullPage: true });

    check('全程无未捕获页面错误', errors.length === 0, errors.join('\n'));
  } catch (e) {
    failures++;
    console.error('  FAIL  测试异常: ' + (e.stack || e));
    await page.screenshot({ path: path.join(OUT, 'error.png') }).catch(() => {});
  } finally {
    await browser.close();
    server.close();
  }

  if (failures > 0) { console.error(`\nUI 冒烟失败：${failures} 项`); process.exit(1); }
  console.log('\n✅ UI 冒烟全部通过，截图与导出位于 tests/e2e-out/');
})();
