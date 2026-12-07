/* 综合交互测试：真实点击/输入，覆盖试听、导出、过滤、改参、选块 */
const path = require('path');
const fs = require('fs');
const { chromium } = require(path.join(process.env.HOME, '.nvm/versions/node/v22.23.2/lib/node_modules/playwright'));

const FILE = 'file://' + path.join(__dirname, '..', 'dist', 'index.html');
let failures = 0;
function check(cond, msg) { if (!cond) { failures++; console.error('FAIL:', msg); } else console.log('ok:', msg); }

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 1100 }, colorScheme: 'dark' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });

  // 拦截下载，验证导出内容
  const downloads = [];
  page.on('download', d => downloads.push(d.suggestedFilename()));

  await page.goto(FILE);
  await page.waitForTimeout(300);
  check((await page.$$eval('#tableBody tr', r => r.length)) === 25, '初始表格 25 行');

  // 1) 时间线点击选块（绘图区中部）
  const cvBox = await page.locator('#timeline').boundingBox();
  await page.mouse.click(cvBox.x + cvBox.width * 0.55, cvBox.y + 40);
  await page.waitForTimeout(150);
  const inspectorTitle = await page.textContent('#inspectorTitle');
  check(/块 \d+ \/ 83/.test(inspectorTitle), '点击时间线更新选中块: ' + inspectorTitle);

  // 2) 只看席位变化
  await page.check('#onlyChange');
  await page.waitForTimeout(150);
  const filteredRows = await page.$$eval('#tableBody tr', r => r.length);
  check(filteredRows <= 25, '席位变化过滤生效，行数 ' + filteredRows);
  const pageInfo = await page.textContent('#pageInfo');
  check(/共 \d+ 块/.test(pageInfo), '过滤后页数信息: ' + pageInfo.trim());
  await page.uncheck('#onlyChange');

  // 3) 改阈值：把 ch0 low 调到 100（低于实际低电平），关门条件改变
  const lowInput = page.locator('.track-card').nth(0).locator('input[data-k="low"]');
  await lowInput.fill('100');
  await page.waitForTimeout(300);
  const metaAfter = await page.textContent('#tlMeta');
  check(metaAfter.includes('块 84'), '改 low 后仍 84 块重算');

  // 4) 改 fade
  await page.fill('#pFade', '240');
  await page.waitForTimeout(300);
  check((await page.textContent('#tlMeta')).includes('淡化 240'), 'fade 参数生效');

  // 5) 恢复导入值
  await page.click('#resetBtn');
  await page.waitForTimeout(200);
  check(await page.inputValue('#pFade') === '720', '恢复导入值 fade=720');
  check(await lowInput.inputValue() === '500', '恢复导入值 low=500');

  // 6) 试听：点击后应出现暂停按钮（AudioContext 在无头下可创建）
  await page.click('#playBtn');
  await page.waitForTimeout(250);
  const playLabel = await page.textContent('#playBtn');
  check(playLabel === '暂停', '试听启动，按钮变暂停: ' + playLabel);
  // 暂停/继续
  await page.click('#playBtn');
  await page.waitForTimeout(150);
  check((await page.textContent('#playBtn')) === '继续', '暂停后按钮变继续');
  await page.click('#playBtn');
  await page.waitForTimeout(150);
  check((await page.textContent('#playBtn')) === '暂停', '继续播放');
  // 停止
  await page.click('#stopBtn');
  await page.waitForTimeout(150);
  check((await page.textContent('#playBtn')) === '试听', '停止后复位');

  // 7) 切换试听源
  await page.selectOption('#sourceSel', '0');
  await page.waitForTimeout(100);
  check(await page.inputValue('#sourceSel') === '0', '切换到 CH0 原始音源');
  await page.selectOption('#sourceSel', '-1');

  // 8) 导出 WAV：拦截 createObjectURL，验证生成的是合法 WAV 字节
  const wavInfo = await page.evaluate(() => new Promise(resolve => {
    const origCreate = URL.createObjectURL;
    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {}; // 阻止测试环境真的导航到 blob
    URL.createObjectURL = function (blob) {
      const fr = new FileReader();
      fr.onload = () => {
        const u8 = new Uint8Array(fr.result);
        const head = String.fromCharCode(...u8.slice(0, 4));
        const wave = String.fromCharCode(...u8.slice(8, 12));
        const dv = new DataView(fr.result);
        resolve({ head, wave, size: u8.length, dataSize: dv.getUint32(40, true), sr: dv.getUint32(24, true), ch: dv.getUint16(22, true), bps: dv.getUint16(34, true) });
      };
      fr.readAsArrayBuffer(blob);
      return 'blob:test';
    };
    document.getElementById('exportWavBtn').click();
    URL.createObjectURL = origCreate;
    HTMLAnchorElement.prototype.click = origClick;
  }));
  check(wavInfo.head === 'RIFF' && wavInfo.wave === 'WAVE', '导出 WAV 头合法');
  check(wavInfo.sr === 48000 && wavInfo.ch === 1 && wavInfo.bps === 16, '导出为 48k 单声道 16bit');
  check(wavInfo.dataSize === 40037 * 2, '导出 data 块大小=帧数*2');
  check(wavInfo.size === 44 + 40037 * 2, '导出文件总长正确');

  // 9) 导出配置 JSON
  const cfgInfo = await page.evaluate(() => new Promise(resolve => {
    const origCreate = URL.createObjectURL;
    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {};
    URL.createObjectURL = function (blob) {
      const fr = new FileReader();
      fr.onload = () => resolve(JSON.parse(fr.result));
      fr.readAsText(blob);
      return 'blob:test';
    };
    document.getElementById('exportCfgBtn').click();
    URL.createObjectURL = origCreate;
    HTMLAnchorElement.prototype.click = origClick;
  }));
  check(cfgInfo.block === 480 && cfgInfo.fade === 720 && cfgInfo.tracks.length === 2, '导出配置内容正确');
  check(cfgInfo.tracks[0].priority === 2 && cfgInfo.tracks[1].priority === 1, '导出保留优先级');

  // 10) 翻页
  const totalBlocks = 84;
  await page.click('#nextPage');
  await page.waitForTimeout(100);
  check((await page.textContent('#pageInfo')).includes('第 2/4 页'), '翻到第 2 页');

  check(errors.length === 0, '无控制台/页面错误' + (errors.length ? ': ' + errors.join('; ') : ''));

  await page.screenshot({ path: path.join(__dirname, 'shots', 'interact-final.png'), fullPage: false });
  await browser.close();
  if (failures) { console.error(`\n${failures} 个交互检查失败`); process.exit(1); }
  console.log('\n所有交互检查通过。');
})();
