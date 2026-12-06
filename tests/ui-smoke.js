/*
 * ui-smoke.js — Playwright 浏览器端到端冒烟 + 性能验证。
 *
 * 运行：
 *   NODE_PATH=$(npm root -g) node tests/ui-smoke.js
 * （本机已全局安装 playwright@1.65.1 与 ~/.cache/ms-playwright 浏览器）
 *
 * 覆盖：页面无 JS 错误启动并自动载入样例；API 数值；QP 无损；块检查器；
 * 锁定/解锁级联；Slice 筛选与画布绘制改派；JSON/PGM 下载内容；512² 浏览器耗时预算。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const URL = 'file://' + path.join(ROOT, 'index.html');

if (!fs.existsSync(path.join(ROOT, 'tests', 'fixtures', 'cases', 'case512_perf', 'expected.pgm'))) {
  console.log('未发现测试夹具，先运行 python3 -I tests/gen_fixtures.py …');
  execSync('python3 -I tests/gen_fixtures.py', { cwd: ROOT, stdio: 'inherit' });
}

let playwright;
try {
  playwright = require('playwright');
} catch (e) {
  try {
    playwright = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright');
  } catch (e2) {
    console.error('无法加载 playwright：', e2.message);
    process.exit(2);
  }
}

function findChromium() {
  const base = path.join(process.env.HOME || '/home/wendy', '.cache', 'ms-playwright');
  try {
    const dirs = fs.readdirSync(base).filter((d) => d.startsWith('chromium-') && !d.includes('headless'))
      .map((d) => path.join(base, d, 'chrome-linux', 'chrome'))
      .filter((p) => fs.existsSync(p))
      .sort();
    if (dirs.length) return dirs[dirs.length - 1];
  } catch (e) { /* ignore */ }
  return undefined;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const browser = await playwright.chromium.launch({
    headless: true,
    executablePath: findChromium(),
    args: ['--no-sandbox', '--disable-dev-shm-usage']
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console.error: ' + m.text()); });

  const results = [];
  function check(name, cond, extra) {
    results.push({ name, ok: !!cond, extra: extra || '' });
    console.log(`${cond ? '  ✓' : '  ✗'} ${name}${extra ? ' — ' + extra : ''}`);
    if (!cond) throw new Error('断言失败: ' + name + (extra ? ' (' + extra + ')' : ''));
  }

  try {
    await page.goto(URL, { waitUntil: 'load' });
    await page.waitForFunction(() => window.IntraLab && window.IntraLab.getReport() && window.IntraLab.getReport().blocks.length === 256, { timeout: 15000 });
    await sleep(300);

    // 1. 启动状态 / 数值
    const boot = await page.evaluate(() => {
      const r = window.IntraLab.getReport();
      return {
        size: [r.width, r.height],
        block0: r.blocks[0],
        psnr: r.psnr,
        ms: r.compute_ms,
        canvasW: document.getElementById('baseCanvas').width,
        emptyHidden: document.getElementById('stageEmpty').style.display === 'none'
      };
    });
    check('自动载入 64x64 样例并完成 256 块闭环', boot.size[0] === 64 && boot.size[1] === 64, `ms=${boot.ms.toFixed(1)}`);
    check('首块 (0,0) DC SATD=704 cost=716', boot.block0.satd === 704 && boot.block0.cost === 716,
      `satd=${boot.block0.satd} cost=${boot.block0.cost} mode=${boot.block0.mode}`);
    check('画布 backing store 已按 DPR/缩放分配', boot.canvasW > 64, `baseCanvas.width=${boot.canvasW}`);
    check('空状态遮罩已隐藏', boot.emptyHidden);

    // 2. 导出文本 API
    const jsonText = await page.evaluate(() => window.IntraLab.getJSONText());
    const json = JSON.parse(jsonText);
    check('导出 JSON 顶层 schema', json.width === 64 && json.qp === 22 && json.lambda === 12 &&
      typeof json.psnr === 'number' && json.blocks.length === 256 &&
      ['bx', 'by', 'slice_id', 'avail_flags', 'mpm', 'mode', 'satd', 'cost'].every((k) => k in json.blocks[0]));
    const pgmBytes = await page.evaluate(() => Array.from(window.IntraLab.getPGMBytes()));
    const pgmHead = Buffer.from(pgmBytes.slice(0, 13)).toString('latin1');
    check('重构 PGM 为 P5 且长度=头+4096', pgmHead === 'P5\n64 64\n255\n' && pgmBytes.length === 4109,
      `len=${pgmBytes.length} head=${JSON.stringify(pgmHead)}`);

    // 2b. 真实文件输入路径：setInputFiles 触发 change -> 解析 PGM -> 导入官方配置
    await page.setInputFiles('#pgmInput', path.join(ROOT, 'samples', 'edges_64x64.pgm'));
    await page.waitForFunction(() => /edges_64x64\.pgm$/.test(window.IntraLab.state.imageName || ''), { timeout: 5000 });
    await page.setInputFiles('#configInput', path.join(ROOT, 'samples', 'slices_basic.json'));
    await page.waitForFunction(() => {
      const r = window.IntraLab.getReport();
      return r && r.mb_slices[2] === 1 && r.blocks[0].satd === 704 && r.qp === 22;
    }, { timeout: 5000 });
    check('真实 PGM/JSON 文件输入路径恢复官方基线（slice[2]=1, block0 SATD=704）', true);

    // 3. QP=0 无损级联
    await page.evaluate(() => window.IntraLab.setQP(0));
    await page.waitForFunction(() => window.IntraLab.getReport().qp === 0, { timeout: 5000 });
    const lossless = await page.evaluate(() => {
      const r = window.IntraLab.getReport();
      const orig = r.orig, rec = r.rec;
      let same = 0; for (let i = 0; i < orig.length; i++) if (orig[i] === rec[i]) same++;
      return { psnr: r.psnr, same, total: orig.length, qstep: r.qstep };
    });
    check('QP0 严格无损：rec==orig 全部 4096 像素、psnr=null', lossless.psnr === null && lossless.same === 4096,
      `same=${lossless.same}/${lossless.total} qstep=${lossless.qstep}`);
    await page.evaluate(() => window.IntraLab.setQP(22));
    await page.waitForFunction(() => window.IntraLab.getReport().qp === 22, { timeout: 5000 });

    // 4. 块检查器
    await page.evaluate(() => window.IntraLab.selectBlock(1, 1));
    await sleep(120);
    const insp = await page.evaluate(() => ({
      text: document.getElementById('inspectorBody').innerText,
      candRows: document.querySelectorAll('#inspectorBody tr[data-cand]').length,
      matrixCells: document.querySelectorAll('#inspectorBody .mcell').length,
      availYes: document.querySelectorAll('.avail-cell.yes').length,
      availNo: document.querySelectorAll('.avail-cell.no').length
    }));
    check('检查器渲染 9 个候选模式行', insp.candRows === 9, `rows=${insp.candRows}`);
    check('检查器含可用性/MPM/流水线内容', /参考可用性/.test(insp.text) && /MPM=/.test(insp.text) && /Y = C/.test(insp.text));
    check('块 (1,1) 可用性 3 可用 1 不可用（TR=false）', insp.availYes === 3 && insp.availNo === 1,
      `yes=${insp.availYes} no=${insp.availNo}`);

    // 点击候选行切换详情
    await page.click('tr[data-cand="8"]');
    await sleep(80);
    const candDetail = await page.evaluate(() => document.getElementById('inspectorBody').innerText);
    check('点击候选模式 8 显示其预测详情', /模式8/.test(candDetail) && /未被采用/.test(candDetail));

    // 5. 锁定 (3,3) 模式 7（只需 T，可用）-> 级联
    const lockRes = await page.evaluate(() => {
      const before = window.IntraLab.getReport();
      const beforeMode = before.blocksByBi[3 * 16 + 3].mode;
      window.IntraLab.lockBlock(3, 3, 7);
      const after = window.IntraLab.getReport();
      const b = after.blocksByBi[3 * 16 + 3];
      return { beforeMode, afterMode: b.mode, locked: b.locked, lockMode: b.lock_mode, changeStats: after };
    });
    check('锁定 (3,3)=模式7 生效且标记 locked', lockRes.afterMode === 7 && lockRes.locked === true && lockRes.lockMode === 7,
      `before=${lockRes.beforeMode}`);
    await page.evaluate(() => window.IntraLab.selectBlock(3, 3));
    await sleep(120);
    const lockUi = await page.evaluate(() => ({
      text: document.getElementById('inspectorBody').innerText,
      hasUnlock: !!document.querySelector('[data-act="unlock"]')
    }));
    check('检查器出现锁定状态与解锁按钮', /已锁定模式 7/.test(lockUi.text) && lockUi.hasUnlock);

    // 非法锁定（API 直接传不可用模式）应被拒绝且保留报告
    const rejected = await page.evaluate(() => {
      const r0 = window.IntraLab.getReport();
      window.IntraLab.lockBlock(0, 0, 0); // 内部 recompute 会拒绝并弹 banner
      const r1 = window.IntraLab.getReport();
      return { stillLocked33: r1.blocksByBi[3 * 16 + 3].locked, reportSame: r0 === r1, badKey: !!window.IntraLab.state.configRaw.locked_modes['0,0'] };
    });
    const bannerText = await page.textContent('#banner');
    check('锁定不可用模式 (0,0)mode0 被拒绝并指出坐标/模式', /在块 \(bx=0, by=0\) 不可用/.test(bannerText || '') && /模式 0/.test(bannerText || ''),
      `banner=${(bannerText || '').slice(0, 160)}`);
    check('拒绝后原报告保留（(3,3) 仍锁定）', rejected.stillLocked33 === true && rejected.reportSame === true);
    // 清掉失败尝试写入的非法键（解锁动作会触发一次成功重算，回到 (3,3) 锁定态）
    await page.evaluate(() => window.IntraLab.unlockBlock(0, 0));
    await sleep(100);

    // 解锁 (3,3) 回到干净基线
    await page.evaluate(() => window.IntraLab.unlockBlock(3, 3));
    await page.waitForFunction(() => !window.IntraLab.getReport().blocksByBi[3 * 16 + 3].locked &&
      Object.keys(window.IntraLab.state.configRaw.locked_modes || {}).length === 0, { timeout: 5000 });
    check('解锁后恢复 RDO 自动模式且锁定表清空', true);

    // 6. Slice 筛选
    await page.evaluate(() => window.IntraLab.setSliceFilter(2));
    await sleep(100);
    const filterState = await page.evaluate(() => ({
      f: window.IntraLab.state.sliceFilter,
      sel: document.getElementById('blockSliceFilter').value,
      rows: document.querySelectorAll('#blockTbody tr').length,
      count: document.getElementById('blockCount').textContent
    }));
    check('Slice2 筛选同步下拉与块表', filterState.f === 2 && filterState.sel === '2' && /128\/256/.test(filterState.count),
      `rows=${filterState.rows} count=${filterState.count}`);
    await page.evaluate(() => window.IntraLab.setSliceFilter('all'));

    // 7. 画布绘制 Slice：切到绘制模式，选 Slice 0，点击 MB(2,0) 中心（图像坐标约 (34,2)）
    await page.click('[data-slice-mode="paint"]');
    await page.fill('#paintSliceId', '0');
    await page.click('#btnAddPaintSlice');
    const clickXY = await page.evaluate(() => {
      const c = document.getElementById('overCanvas');
      const r = c.getBoundingClientRect();
      const W = window.IntraLab.getReport().width;
      // 块 (8,0) 中心 -> 图像坐标 (34, 2)
      const ix = 34, iy = 2;
      return { x: r.left + ix / W * r.width, y: r.top + iy / (window.IntraLab.getReport().height) * r.height };
    });
    await page.mouse.click(clickXY.x, clickXY.y);
    await page.waitForFunction(() => window.IntraLab.state.configRaw.mb_slices[2] === 0, { timeout: 5000 });
    await page.waitForFunction(() => window.IntraLab.getReport().blocksByBi[0 * 16 + 8].slice_id === 0, { timeout: 5000 });
    const painted = await page.evaluate(() => {
      const r = window.IntraLab.getReport();
      return { cfg2: window.IntraLab.state.configRaw.mb_slices[2], block80slice: r.blocksByBi[0 * 16 + 8].slice_id };
    });
    check('画布点击把 MB(mbx=2,mby=0) 改派到 Slice0 并级联重算', painted.cfg2 === 0 && painted.block80slice === 0,
      JSON.stringify(painted));
    // 重置地图
    await page.evaluate(() => window.IntraLab.resetSlices());
    await page.waitForFunction(() => window.IntraLab.state.configRaw.mb_slices[2] === 1, { timeout: 5000 });
    await page.waitForFunction(() => window.IntraLab.getReport().mb_slices[2] === 1, { timeout: 5000 });
    check('重置 Slice 地图恢复官方配置', true);
    // 回到查看模式
    await page.click('[data-slice-mode="view"]');

    // 8. 下载导出 JSON / PGM（基线状态，顺序等待避免竞态）
    // 9. 顺序下载校验
    const jsonDownload = await (async () => {
      const p = page.waitForEvent('download', { timeout: 15000 });
      await page.click('#btnExportJson');
      return p;
    })();
    const jsonPath = await jsonDownload.path();
    const dlJson = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    check('下载 JSON 文件名与内容（256 块、block0 satd704）',
      /intra-report_64x64_qp22_.*\.json$/.test(jsonDownload.suggestedFilename()) &&
      dlJson.blocks.length === 256 && dlJson.blocks[0].satd === 704,
      jsonDownload.suggestedFilename());

    const pgmDownload = await (async () => {
      const p = page.waitForEvent('download', { timeout: 15000 });
      await page.click('#btnExportPgm');
      return p;
    })();
    const pgmPath = await pgmDownload.path();
    const dlPgm = fs.readFileSync(pgmPath);
    check('下载 PGM 文件名与 P5 内容（4109 字节）',
      /intra-recon_64x64_qp22_.*\.pgm$/.test(pgmDownload.suggestedFilename()) &&
      dlPgm.slice(0, 13).toString('latin1') === 'P5\n64 64\n255\n' && dlPgm.length === 4109,
      `${pgmDownload.suggestedFilename()} len=${dlPgm.length}`);

    // 10. 视图切换与误差画布
    await page.evaluate(() => window.IntraLab.setView('diff'));
    await sleep(100);
    const diffPixels = await page.evaluate(() => {
      const c = document.getElementById('baseCanvas');
      const ctx = c.getContext('2d');
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      let colored = 0;
      for (let i = 0; i < d.length; i += 4) { if (d[i] !== 20 || d[i + 1] !== 24 || d[i + 2] !== 34) colored++; }
      return colored;
    });
    check('误差视图画布已绘制彩色像素', diffPixels > 1000, `colored=${diffPixels}`);
    await page.evaluate(() => window.IntraLab.setView('rec'));

    // 11. 512x512 浏览器性能 + 正确性（载入夹具满额图与配置）
    const bigPgmB64 = fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'cases', 'case512_perf', 'input.pgm')).toString('base64');
    const bigCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'cases', 'case512_perf', 'config.json'), 'utf8'));
    await page.evaluate((b64) => {
      const bytes = window.IntraPGM.decodeBase64(b64);
      window.IntraLab.loadPgmBytes(bytes, 'case512_perf.pgm');
    }, bigPgmB64);
    await page.waitForFunction(() => window.IntraLab.getReport() && window.IntraLab.getReport().width === 512, { timeout: 10000 });
    await page.evaluate((cfg) => window.IntraLab.loadConfigObject(cfg), bigCfg);
    await page.waitForFunction(() => {
      const r = window.IntraLab.getReport();
      return r && r.width === 512 && r.qp === 24 && r.blocks.length === 16384;
    }, { timeout: 10000 });
    const perf = await page.evaluate(() => {
      const E = window.IntraLab.engine;
      const st = window.IntraLab.state;
      const img = st.image;
      const cfg = st.config;
      E.runEncode(img, cfg); // 预热
      const t0 = performance.now();
      const r = E.runEncode(img, cfg);
      const wall = performance.now() - t0;
      return { engineMs: r.compute_ms, wallMs: wall, blocks: r.blocks.length, psnr: r.psnr };
    });
    check('浏览器内 512² 整帧重算 <= 2000ms', perf.wallMs <= 2000,
      `wall=${perf.wallMs.toFixed(1)}ms engine=${perf.engineMs.toFixed(1)}ms psnr=${perf.psnr.toFixed(2)}`);

    // 与 Node/Python 期望的 PGM 字节一致性（浏览器引擎）
    const browserPgm = await page.evaluate(() => Array.from(window.IntraLab.getPGMBytes()));
    const expectedPgm = fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'cases', 'case512_perf', 'expected.pgm'));
    let mismatch = 0;
    if (browserPgm.length !== expectedPgm.length) mismatch = -1;
    else for (let i = 0; i < browserPgm.length; i++) if (browserPgm[i] !== expectedPgm[i]) { mismatch++; if (mismatch > 3) break; }
    check('浏览器 512² 重构 PGM 与 Python 期望字节一致', mismatch === 0, `mismatch=${mismatch} len=${browserPgm.length}`);

    // 12. 控制台错误
    const realErrors = errors.filter((e) => !/favicon|Failed to load resource.*favicon/i.test(e));
    check('浏览器无未捕获 JS 错误', realErrors.length === 0, realErrors.slice(0, 3).join(' | '));

    console.log(`\nUI 冒烟：${results.length} 项断言全部通过 ✅`);
  } catch (e) {
    console.error('\nUI 冒烟失败：', e && e.stack ? e.stack : e.message);
    console.error('收集到的浏览器错误：\n' + errors.join('\n'));
    await page.screenshot({ path: path.join(ROOT, 'tests', 'ui-smoke-failure.png'), fullPage: true }).catch(() => {});
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
