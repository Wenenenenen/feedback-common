// 跨案例浏览器核查：把 /tmp/xover-cases 下的对抗 ZIP 逐个经页面 #zipInput 导入，
// 切换两种边界，把页面 Worker 算出的 CrossoverDesk.getTrack() 全帧码与
// Python oracle 生成的 *.expected.json 逐码比较。
// 用法: node tools/cross-case-browser.mjs [cases-dir]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CASES_DIR = process.argv[2] || '/tmp/xover-cases';
const { chromium } = require(path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'playwright'));

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.zip': 'application/zip', '.svg': 'image/svg+xml' };
const server = http.createServer((req, res) => {
  const u = req.url.split('?')[0];
  const target = path.normalize(path.join(ROOT, u === '/' ? 'index.html' : decodeURIComponent(u)));
  if (!target.startsWith(ROOT) || !fs.existsSync(target)) { res.writeHead(404); res.end('nf'); return; }
  res.writeHead(200, { 'content-type': MIME[path.extname(target)] || 'application/octet-stream' });
  fs.createReadStream(target).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

let failures = 0;
try {
  await page.goto(`http://127.0.0.1:${port}/index.html`);
  await page.waitForFunction(() => /^已完成/.test(document.getElementById('statusText').textContent), null, { timeout: 30000 });

  const index = JSON.parse(fs.readFileSync(path.join(CASES_DIR, 'index.json'), 'utf8'));
  for (const meta of index) {
    const name = meta.name;
    const expected = JSON.parse(fs.readFileSync(path.join(CASES_DIR, name + '.expected.json'), 'utf8'));
    await page.setInputFiles('#zipInput', path.join(CASES_DIR, name + '.zip'));
    // 等待导入案例的首次结果就绪（边界单选可能停在上一案例的模式，下面循环会逐一切换）
    await page.waitForFunction((n) => {
      const t = window.CrossoverDesk && window.CrossoverDesk.getTrack();
      return t && t.N === n && /^已完成/.test(document.getElementById('statusText').textContent);
    }, meta.n, { timeout: 30000 });

    for (const mode of ['zero', 'loop']) {
      // 每个模式都显式选一次（上一案例可能把单选停在 loop）
      await page.check(`input[name=boundary][value=${mode}]`);
      await page.waitForFunction(({ n, m }) => {
        const t = window.CrossoverDesk && window.CrossoverDesk.getTrack();
        return t && t.N === n && t.boundary === m && /^已完成/.test(document.getElementById('statusText').textContent);
      }, { n: meta.n, m: mode }, { timeout: 30000 });
      const got = await page.evaluate(() => {
        const t = window.CrossoverDesk.getTrack();
        return {
          D: t.D,
          dry: Array.from(t.dry), low: Array.from(t.low), mid: Array.from(t.mid), high: Array.from(t.high),
        };
      });
      const exp = expected.boundaries[mode];
      const cmp = (label, a, b) => {
        if (a.length !== b.length) { failures++; console.log(`✗ ${name}/${mode} ${label} 长度 ${a.length}!=${b.length}`); return; }
        let first = -1;
        for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { first = i; break; }
        if (first >= 0) {
          failures++;
          console.log(`✗ ${name}/${mode} ${label} 首差帧 ${first}: page=${a[first]} oracle=${b[first]}`);
        } else {
          console.log(`✓ ${name}/${mode} ${label} 全部 ${a.length} 帧一致 (D=${got.D})`);
        }
      };
      cmp('dry', got.dry, exp.dry);
      cmp('low', got.low, exp.low);
      cmp('mid', got.mid, exp.mid);
      cmp('high', got.high, exp.high);
      // 页面恒等
      const ident = await page.evaluate(() => {
        const t = window.CrossoverDesk.getTrack();
        let bad = 0;
        for (let i = 0; i < t.N; i++) if (t.low[i] + t.mid[i] + t.high[i] !== t.dry[i]) bad++;
        return bad;
      });
      if (ident !== 0) { failures++; console.log(`✗ ${name}/${mode} 页面恒等失败 ${ident} 帧`); }
      else console.log(`✓ ${name}/${mode} 页面 L+M+H=dry 恒等`);
    }
    // 导出当前（loop）整轨三条并回读核对一码
    const dl = await Promise.all([page.waitForEvent('download'), page.click('#btnExportLow')]);
    const buf = fs.readFileSync(await dl[0].path());
    const Wav = require(path.join(ROOT, 'src', 'wav.js'));
    const w = Wav.parsePcm32Wav(buf);
    const expLow = expected.boundaries.loop.low;
    const okWav = w.frames === meta.n && Array.from(w.samples).every((v, i) => v === expLow[i]);
    console.log(`${okWav ? '✓' : '✗'} ${name} 页面导出 low PCM32 与 oracle loop 一致 (${w.frames} 帧, ${dl[0].suggestedFilename()})`);
    if (!okWav) failures++;
  }

  if (errors.length) { failures++; console.log('页面错误:\n' + errors.join('\n')); }
  console.log(failures === 0 ? '\n跨案例浏览器核查全部通过 ✅' : `\n存在 ${failures} 项失败 ❌`);
} catch (e) {
  failures++;
  console.error('核查脚本异常:', e && e.stack ? e.stack : e);
} finally {
  await browser.close();
  server.close();
  process.exit(failures === 0 ? 0 : 1);
}
