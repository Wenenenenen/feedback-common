// 端到端验证：交接简报的完整显示、复制一致性、跨班次先后与传输体积。
// 运行：NODE_PATH=$(npm root -g) node tests/e2e.cjs
// 测试只读取本仓库代码，不访问外部网络。
'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');

const STARTER = path.join(__dirname, '..', 'starter');
const COUNT = 2048;
const PLAIN_BYTES = 122905;

function expectedLines(shift) {
  return Array.from({ length: COUNT }, (_, i) =>
    String(i + 1).padStart(4, '0') + ' ' + shift + '班 核对照明、挂牌、复位与工具编号');
}

function raw(port, shift, acceptEncoding) {
  return new Promise((resolve, reject) => {
    const headers = acceptEncoding ? { 'accept-encoding': acceptEncoding } : {};
    http.get({ host: '127.0.0.1', port, path: '/brief?' + encodeURIComponent(shift), headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra === undefined ? '' : extra); }
}

(async () => {
  // 生产构建
  execFileSync(process.execPath, ['site.cjs', 'build'], { cwd: STARTER, stdio: 'inherit' });

  const server = require(path.join(STARTER, 'site.cjs'))(0);
  let browser;
  try {
    await once(server, 'listening');
    const port = server.address().port;
    const base = 'http://127.0.0.1:' + port;

    // ---------- 服务端：原文与压缩表示 ----------
    {
      const plain = await raw(port, '东', 'identity');
      check('原文响应无 Content-Encoding', plain.headers['content-encoding'] === undefined, plain.headers['content-encoding']);
      check('原文正文 122905 字节', plain.body.length === PLAIN_BYTES, plain.body.length);
      const obj = JSON.parse(plain.body.toString('utf8'));
      check('原文保留 2048 条', obj.lines.length === 2048);
      check('原文首行含中文与行号', obj.lines[0] === expectedLines('东')[0], obj.lines[0]);
      check('原文末行含中文与行号', obj.lines[2047] === expectedLines('东')[2047], obj.lines[2047]);
      check('原文逐行与生成内容一致', obj.lines.join('\n') === expectedLines('东').join('\n'));

      const br = await raw(port, '东', 'gzip, deflate, br');
      check('支持 br 时用 br 编码', br.headers['content-encoding'] === 'br', br.headers['content-encoding']);
      check('br 正文不超过 8 KiB', br.body.length <= 8192, br.body.length);
      check('br 解压后与原文逐字节一致',
        zlib.brotliDecompressSync(br.body).equals(plain.body));

      const gz = await raw(port, '东', 'gzip, deflate');
      check('仅支持 gzip 时用 gzip 编码', gz.headers['content-encoding'] === 'gzip', gz.headers['content-encoding']);
      check('gzip 正文不超过 8 KiB', gz.body.length <= 8192, gz.body.length);
      check('gzip 解压后与原文逐字节一致', zlib.gunzipSync(gz.body).equals(plain.body));

      const defl = await raw(port, '东', 'deflate');
      check('仅支持 deflate 时用 deflate 编码', defl.headers['content-encoding'] === 'deflate', defl.headers['content-encoding']);
      check('deflate 正文不超过 8 KiB', defl.body.length <= 8192, defl.body.length);
      check('deflate 解压后与原文逐字节一致', zlib.inflateSync(defl.body).equals(plain.body));

      const none = await raw(port, '东', '');
      check('未声明编码时发原文', none.headers['content-encoding'] === undefined && none.body.length === PLAIN_BYTES, none.body.length);

      if (typeof zlib.zstdCompressSync === 'function') {
        const zst = await raw(port, '东', 'gzip, br, zstd');
        check('同时支持 br 与 zstd 时仍可选 br', zst.headers['content-encoding'] === 'br', zst.headers['content-encoding']);
        check('br 与 zstd 并存时正文不超过 8 KiB', zst.body.length <= 8192, zst.body.length);
      }

      const zeroBr = await raw(port, '东', 'br;q=0, gzip;q=0, deflate;q=0');
      check('压缩编码都被 q=0 拒绝时回退原文', zeroBr.headers['content-encoding'] === undefined && zeroBr.body.length === PLAIN_BYTES, zeroBr.body.length);

      for (const shift of ['东', '西', '北']) {
        const r = await raw(port, shift, 'gzip, deflate, br');
        check(shift + ' 班压缩正文不超过 8 KiB', r.body.length <= 8192, r.body.length);
        const decoded = JSON.parse(zlib.brotliDecompressSync(r.body).toString('utf8'));
        check(shift + ' 班压缩响应保留班次与 2048 条', decoded.shift === shift && decoded.lines.length === 2048);
      }
    }

    // ---------- 浏览器：完整显示、复制、先后、体积 ----------
    const { chromium } = require('playwright');
    browser = await chromium.launch({ headless: true });

    const open = async (options = {}) => {
      const ctx = await browser.newContext(Object.assign({
        permissions: ['clipboard-read', 'clipboard-write'],
        viewport: { width: 1280, height: 900 }
      }, options));
      const page = await ctx.newPage();
      page.setDefaultTimeout(8000);
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto(base + '/');
      return { ctx, page, errors };
    };

    const checkAndCopy = async (page, shift) => {
      await page.selectOption('#sel', shift);
      await page.click('#load');
      await page.waitForFunction(
        (text) => document.getElementById('out').textContent === text,
        shift + '班 2048条'
      );
      const shown = await page.evaluate(() => document.getElementById('copy').textContent);
      const lines = shown.split('\n');
      const want = expectedLines(shift);
      check(shift + ' 班屏幕显示 2048 条', lines.length === 2048, lines.length);
      check(shift + ' 班首行为班次与行号', lines[0] === want[0], lines[0]);
      check(shift + ' 班末行为班次与行号', lines[2047] === want[2047], lines[2047]);
      check(shift + ' 班中间行未丢失', lines[1023] === want[1023], lines[1023]);
      check(shift + ' 班全部内容与生成记录一致', shown === want.join('\n'));

      await page.click('#copyBtn');
      const clip = await page.evaluate(() => navigator.clipboard.readText());
      check(shift + ' 班复制内容与屏幕逐行一致', clip === shown, clip.slice(0, 40));
      check(shift + ' 班复制保留行号与中文', clip.split('\n')[0] === want[0] && clip.split('\n')[2047] === want[2047]);
    };

    // 冷开页面后首次核对：压缩正文体积与完整内容
    {
      for (const shift of ['东', '西', '北']) {
        const { ctx, page, errors } = await open();
        await page.selectOption('#sel', shift);
        await page.click('#load');
        await page.waitForFunction((text) => document.getElementById('out').textContent === text, shift + '班 2048条');
        const size = await page.evaluate(() => {
          const entry = performance.getEntriesByType('resource').filter((e) => e.name.includes('/brief?')).at(-1);
          return { encoded: entry.encodedBodySize, decoded: entry.decodedBodySize };
        });
        check(shift + ' 班冷开首次核对传输正文不超过 8 KiB', size.encoded <= 8192, size.encoded);
        check(shift + ' 班解压后正文为 122905 字节', size.decoded === PLAIN_BYTES, size.decoded);
        check(shift + ' 班页面无脚本错误', errors.length === 0, errors);
        await checkAndCopy(page, shift);
        await ctx.close();
      }
    }

    // 连续核对：先东（慢）后西（快），最终必须停留在西
    {
      const { ctx, page } = await open();
      await page.selectOption('#sel', '东');
      await page.click('#load');
      await page.selectOption('#sel', '西');
      await page.click('#load');
      await page.waitForFunction(() => document.getElementById('out').textContent === '西班 2048条');
      await page.waitForTimeout(800);
      const shown = await page.evaluate(() => document.getElementById('copy').textContent);
      check('先东后西：晚到的东班不得覆盖西班', shown === expectedLines('西').join('\n'), shown.slice(0, 40));
      await page.click('#copyBtn');
      const clip = await page.evaluate(() => navigator.clipboard.readText());
      check('先东后西：复制仍为西班', clip === expectedLines('西').join('\n'));
      await ctx.close();
    }

    // 三次快速切换：最终保留最后选择的班次
    {
      const { ctx, page } = await open();
      await page.selectOption('#sel', '东');
      await page.click('#load');
      await page.selectOption('#sel', '北');
      await page.click('#load');
      await page.selectOption('#sel', '西');
      await page.click('#load');
      await page.waitForFunction(() => document.getElementById('out').textContent === '西班 2048条');
      await page.waitForTimeout(800);
      const shown = await page.evaluate(() => document.getElementById('copy').textContent);
      check('三次切换：最终保留最后确认的西班', shown === expectedLines('西').join('\n'));
      await ctx.close();
    }

    // 仅接受原文的客户端：内容逐行与压缩客户端一致
    {
      const compressed = await open();
      await compressed.page.selectOption('#sel', '北');
      await compressed.page.click('#load');
      await compressed.page.waitForFunction(() => document.getElementById('out').textContent === '北班 2048条');
      const compressedText = await compressed.page.evaluate(() => document.getElementById('copy').textContent);
      await compressed.ctx.close();

      const identity = await open({ extraHTTPHeaders: { 'accept-encoding': 'identity' } });
      await identity.page.selectOption('#sel', '北');
      await identity.page.click('#load');
      await identity.page.waitForFunction(() => document.getElementById('out').textContent === '北班 2048条');
      const identityText = await identity.page.evaluate(() => document.getElementById('copy').textContent);
      check('仅接受原文的客户端收到同样的北班记录', identityText === compressedText);
      check('仅接受原文的客户端不丢中文与行号',
        identityText === expectedLines('北').join('\n'));
      await identity.ctx.close();
    }

    // 仅接受原文时服务端确实不发压缩编码
    {
      const plain = await raw(port, '北', 'identity');
      check('仅接受原文时响应无 Content-Encoding', plain.headers['content-encoding'] === undefined);
      check('仅接受原文时响应为可读 UTF-8 JSON', JSON.parse(plain.body.toString('utf8')).lines.length === 2048);
    }
  } finally {
    try { if (browser) await browser.close(); } finally { server.close(); }
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
