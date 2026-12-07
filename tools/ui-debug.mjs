import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { chromium } = require(path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'playwright'));

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.zip': 'application/zip', '.wav': 'audio/wav', '.svg': 'image/svg+xml' };
const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(req.url.split('?')[0]);
  const target = path.normalize(path.join(ROOT, urlPath === '/' ? 'index.html' : urlPath));
  console.log('REQ', req.method, urlPath, '->', target.startsWith(ROOT) ? 'ok' : 'OUT');
  if (!target.startsWith(ROOT) || !fs.existsSync(target)) { res.writeHead(404); res.end('nf'); return; }
  res.writeHead(200, { 'content-type': MIME[path.extname(target)] || 'application/octet-stream' });
  fs.createReadStream(target).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
console.log('server port', port);
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
page.on('console', (m) => console.log('CONSOLE', m.type(), m.text()));
page.on('pageerror', (e) => console.log('PAGEERROR', e.message, e.stack?.split('\n')[1]));
page.on('requestfailed', (r) => console.log('REQFAIL', r.url(), r.failure()?.errorText));
await page.goto(`http://127.0.0.1:${port}/index.html`, { waitUntil: 'load' });
for (const t of [1000, 3000, 8000]) {
  await new Promise((r) => setTimeout(r, t === 1000 ? 1000 : t - (t === 3000 ? 1000 : 3000)));
  const st = await page.evaluate(() => ({
    status: document.getElementById('statusText')?.textContent,
    hasDesk: !!window.CrossoverDesk,
    ready: window.CrossoverDesk?.ready,
    caseInfo: document.getElementById('caseInfo')?.textContent.slice(0, 120),
    rows: document.querySelectorAll('#codeTbody tr[data-frame]').length,
    workerSrc: !!document.querySelector('script[src="src/app.js"]'),
  }));
  console.log('STATE@' + t, JSON.stringify(st, null, 1));
}
await page.screenshot({ path: '/tmp/xover-debug.png', fullPage: true });
console.log('screenshot /tmp/xover-debug.png');
await browser.close();
server.close();
