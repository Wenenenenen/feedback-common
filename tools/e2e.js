#!/usr/bin/env node
/*
 * 浏览器端到端测试（Playwright，headless chromium）。
 * 运行：NODE_PATH=$(npm root -g) node tools/e2e.js
 * 覆盖：双文件导入、Worker 计算与取消、点查数值、框选、试听起播、
 *       导出 WAV 与整轨逐样本一致、坏文件定位、取消不覆盖旧结果。
 */
'use strict';
const path = require('path');
const fs = require('fs');
const http = require('http');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const PORT = 8931;

function serve() {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
    '.json': 'application/json', '.wav': 'audio/wav' };
  return http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    const file = path.join(ROOT, decodeURIComponent(url));
    if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
      res.end(data);
    });
  }).listen(PORT);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitStatus(page, pred, timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const text = await page.textContent('#status-pill');
    if (pred(text)) return text;
    await sleep(100);
  }
  throw new Error('等待状态超时: ' + await page.textContent('#status-text'));
}

async function setInputs(page, wavAbs, cfgAbs) {
  await page.setInputFiles('#wav-input', wavAbs);
  await page.setInputFiles('#cfg-input', cfgAbs);
}

async function main() {
  const server = serve();
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

  try {
    await page.goto(`http://127.0.0.1:${PORT}/web/index.html`);

    // ---- 1. 坏 WAV：位深/RIFF 错误要标出位置 ----
    const badWav = path.join(ROOT, 'tests-data', '_bad.wav');
    fs.writeFileSync(badWav, Buffer.from('RIFFxxxxWAVEnot-a-real-file'));
    await page.setInputFiles('#wav-input', badWav);
    await waitStatus(page, (t) => t === '错误');
    const errText = await page.textContent('#status-text');
    console.log('坏 WAV 提示:', errText);
    if (!/RIFF|WAVE|偏移/.test(errText)) throw new Error('坏 WAV 未正确报错');

    // ---- 2. 坏配置：JSON 语法错误带行列号 ----
    const badJson = path.join(ROOT, 'tests-data', '_bad.json');
    fs.writeFileSync(badJson, '{\n  "curves": [}\n]');
    await page.setInputFiles('#cfg-input', badJson);
    await waitStatus(page, (t) => t === '错误');
    const errJson = await page.textContent('#status-text');
    console.log('坏 JSON 提示:', errJson);
    if (!/行/.test(errJson)) throw new Error('JSON 语法错误未带行列定位');

    // ---- 3. 正常用例导入并计算（mid-stereo，96000 帧） ----
    const caseDir = path.join(ROOT, 'tests-data', 'mid-stereo');
    await setInputs(page, path.join(caseDir, 'in.wav'), path.join(caseDir, 'config.json'));
    await page.click('#btn-run');
    await waitStatus(page, (t) => t === '就绪', 30000);
    const perf = await page.textContent('#perf-text');
    console.log('正常计算:', await page.textContent('#status-text'), '|', perf);

    // ---- 4. 点查：与引擎在 Node 侧独立计算的值比对 ----
    // 通过点击画布中央触发点查
    const box = await page.locator('#wave-canvas').boundingBox();
    await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.25);
    await sleep(200);
    const insText = await page.textContent('#inspector');
    if (!/帧号|驱动 x/.test(insText)) throw new Error('点查面板未填充: ' + insText.slice(0, 120));
    console.log('点查面板片段:', insText.replace(/\s+/g, ' ').slice(0, 220));

    // 用 Node 端引擎独立求值，与页面显示比对
    const engine = require(path.join(ROOT, 'web', 'engine-core.js'));
    const cfg = JSON.parse(fs.readFileSync(path.join(caseDir, 'config.json'), 'utf8'));
    const wavBytes = fs.readFileSync(path.join(caseDir, 'in.wav'));
    const wav = engine.parseWav(new Uint8Array(wavBytes));
    const conf = engine.validateConfig(cfg);
    const result = await engine.processAll(wav, conf, {
      yield: () => new Promise((r) => setImmediate(r)),
    });
    // 直接从页面 DOM 取点查帧号
    const f = Number(await page.$eval('#inspector', (el) =>
      Array.from(el.querySelectorAll('.ins-item')).find((d) => d.textContent.includes('帧号'))
        .querySelector('.v').textContent));
    const ch = Number(await page.$eval('#wave-channel', (el) => el.value));
    const pageIntV = Number(await page.$eval('#inspector', (el) =>
      Array.from(el.querySelectorAll('.ins-item')).find((d) => d.textContent.includes('积分 v'))
        .querySelector('.v').textContent));
    const pageDirD = Number(await page.$eval('#inspector', (el) =>
      Array.from(el.querySelectorAll('.ins-item')).find((d) => d.textContent.includes('直算 d'))
        .querySelector('.v').textContent));
    if (pageIntV !== result.integral.v[ch][f]) {
      throw new Error(`点查积分 v 不符 page=${pageIntV} engine=${result.integral.v[ch][f]} f=${f}`);
    }
    if (Math.abs(pageDirD - result.direct.d[ch][f]) > 1e-6) {
      throw new Error('点查直算 d 不符');
    }
    console.log(`点查帧 ${f} ch${ch} 与引擎一致`);

    // ---- 5. 框选 + 试听：起播准备时间 < 300ms ----
    await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.5);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.5);
    await page.mouse.up();
    await sleep(150);
    const sel = await page.textContent('#sel-text');
    if (!/半开区间/.test(sel)) throw new Error('框选未生效: ' + sel);
    console.log('框选:', sel);
    await page.selectOption('#play-mode', 'integral');
    await page.click('#btn-play');
    await page.waitForSelector('#btn-stop:not([disabled])', { timeout: 2000 });
    const playText = await page.textContent('#play-text');
    console.log('试听:', playText);
    const prepMs = Number(/准备 (\d+)ms/.exec(playText)[1]);
    if (prepMs > 300) throw new Error(`试听起播准备 ${prepMs}ms 超过 300ms`);
    await page.click('#btn-stop');

    // ---- 5b. 精确 4096 帧选区，走页面真实试听路径，起播准备 < 300ms ----
    await page.evaluate(([a, b]) => window.__morphTest.setSelection(a, b), [1000, 1000 + 4096]);
    const sel4k = await page.textContent('#sel-text');
    if (!/4096 帧/.test(sel4k)) throw new Error('4096 选区设置失败: ' + sel4k);
    await page.selectOption('#play-mode', 'direct');
    await page.click('#btn-play');
    // 4096 帧仅 85ms，可能在断言前自然播完；停止按钮容错处理
    await page.waitForSelector('#btn-stop:not([disabled])', { timeout: 2000 });
    const playText4k = await page.textContent('#play-text');
    const ms4k = Number(/准备 (\d+)ms/.exec(playText4k)[1]);
    console.log('4096 帧直算试听:', playText4k);
    if (ms4k > 300) throw new Error(`4096 帧片段起播 ${ms4k}ms 超过 300ms`);
    const stopEnabled = await page.$eval('#btn-stop', (el) => !el.disabled);
    if (stopEnabled) await page.click('#btn-stop');

    // ---- 6. 导出 WAV：内容必须与整轨裁出的区间逐样本一致（当前为 4096 选区，直算模式）----
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#btn-export-wav'),
    ]);
    const dlPath = path.join(ROOT, 'tests-data', '_exported.wav');
    await download.saveAs(dlPath);
    const exported = engine.parseWav(new Uint8Array(fs.readFileSync(dlPath)));
    const curSel = await page.textContent('#sel-text');
    const range = /\[(\d+), (\d+)\)/.exec(curSel);
    const s = Number(range[1]);
    const e = Number(range[2]);
    if (exported.frames !== e - s) throw new Error('导出帧数不符');
    const exportMode = await page.$eval('#play-mode', (el) => el.value);
    for (let c2 = 0; c2 < exported.channels; c2++) {
      for (let i = 0; i < exported.frames; i++) {
        if (exported.pcm[c2][i] !== result[exportMode].out[c2][s + i]) {
          throw new Error(`导出与整轨裁切不一致 ch${c2}@${i}`);
        }
      }
    }
    console.log(`导出 WAV ${exported.frames} 帧（${exportMode}）与整轨 subarray 逐样本一致`);

    // ---- 7. 取消必须真的中断执行，且不覆盖旧结果 ----
    // 用满额 60s 文件（引擎约 4~8s），任务足够长，取消能在执行中截获。
    // 当前页面保留的是 mid-stereo 的旧结果，取消后它必须仍可用。
    const bigDir = path.join(ROOT, 'tests-data', 'max-stereo');
    await setInputs(page, path.join(bigDir, 'in.wav'), path.join(bigDir, 'config.json'));
    await page.click('#btn-run');
    await page.waitForSelector('#btn-cancel:not([disabled])', { timeout: 3000 });
    await sleep(250); // 让任务真正跑一段再取消
    await page.click('#btn-cancel');
    const tCancel0 = Date.now();
    let pill = await page.textContent('#status-pill');
    while (pill === '计算中' && Date.now() - tCancel0 < 10000) {
      await sleep(100);
      pill = await page.textContent('#status-pill');
    }
    if (pill === '计算中') throw new Error('取消未在 10s 内生效（同步任务无法响应取消）');
    const cancelText = await page.textContent('#status-text');
    console.log('取消提示:', cancelText, '| pill =', pill);
    if (!/取消/.test(cancelText)) throw new Error('未显示取消提示: ' + cancelText);
    // 旧结果（mid-stereo）应仍可试听/导出：按钮保持可用
    const playDisabled = await page.$eval('#btn-play', (el) => el.disabled);
    if (playDisabled) throw new Error('取消后旧结果不可用（被覆盖了）');
    // 等待一段，确认没有迟到的 done 把状态刷成“就绪”
    await sleep(800);
    const pillAfter = await page.textContent('#status-pill');
    const textAfter = await page.textContent('#status-text');
    if (pillAfter === '就绪' && !/取消/.test(textAfter)) {
      throw new Error('取消后仍收到完成消息，取消语义不成立');
    }
    console.log('取消确实中断了执行，旧结果保留');

    // ---- 8. 同一满额文件正常完成计时（不取消）----
    await page.click('#btn-run');
    await waitStatus(page, (t) => t === '就绪', 60000);
    const perf2 = await page.textContent('#perf-text');
    console.log('满额 60s 立体声:', perf2);
    const engineMs = Number(/引擎 (\d+)ms/.exec(perf2)[1]);
    if (engineMs > 10000) throw new Error(`满额计算 ${engineMs}ms 超过 10 秒`);

    if (errors.length) throw new Error('页面错误:\n' + errors.join('\n'));
    console.log('\n全部 E2E 通过');
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((e) => {
  console.error('E2E 失败:', e);
  process.exit(1);
});
