// 用 Playwright 的 Chromium 本地截图与运行检查（只读页面，不写仓库）。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

const CHROME = '/home/wendy/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome';
const target = process.argv[2] || 'dist/abx-balance-auditor.html';
const outDir = process.argv[3] || '/tmp/abx_shots';
fs.mkdirSync(outDir, { recursive: true });
const fileUrl = 'file://' + path.resolve(target);

const server = http.createServer((req, res) => {
  if (req.url === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    const html = fs.readFileSync(target, 'utf8').replace('<title>', '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n<title>');
    res.end(html);
  } else { res.writeHead(404); res.end(); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const chrome = spawn(CHROME, [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
  '--remote-debugging-port=0', 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
let wsUrl = null;
chrome.stderr.on('data', (d) => {
  const s = String(d);
  if (!wsUrl) {
    const m = s.match(/DevTools listening on (ws:\/\/\S+)/);
    if (m) wsUrl = m[1];
  }
});
await new Promise((r) => setTimeout(r, 1500));
if (!wsUrl) { console.error('no devtools url', chr_err); process.exit(1); }

const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let id = 0;
const pending = new Map();
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg.result); pending.delete(msg.id); }
};
const send = (method, params = {}) => new Promise((res) => {
  const mid = ++id;
  pending.set(mid, res);
  ws.send(JSON.stringify({ id: mid, method, params }));
});

const shot = async (name, w, h, theme) => {
  const url = `http://127.0.0.1:${port}/`;
  // open tab
  const targetRes = await send('Target.createTarget', { url });
  const targetId = targetRes.targetId;
  const attach = await send('Target.attachToTarget', { targetId, flatten: true });
  const sessionId = attach.sessionId;
  const sessSend = (method, params = {}) => new Promise((res) => {
    const mid = ++id;
    pending.set(mid, res);
    ws.send(JSON.stringify({ id: mid, sessionId, method, params }));
  });
  await sessSend('Page.enable');
  await sessSend('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 500 });
  if (theme) await sessSend('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
  await new Promise((r) => setTimeout(r, 800));
  const evalRes = await sessSend('Runtime.evaluate', {
    expression: `(() => {
      const c = document.getElementById('csv-box');
      return {
        title: document.title,
        bodyScroll: document.body.scrollWidth,
        viewport: window.innerWidth,
        hasCore: typeof analyze === 'function',
        csvLines: c ? c.value.split('\\n').length : 0,
        ge: document.getElementById('v-ge-frac').textContent.slice(0, 40),
        errs: document.getElementById('errors').hidden,
        shadows: (() => {
          const out = [];
          document.querySelectorAll('.row [data-state]').forEach(el => out.push(el.textContent));
          return out;
        })(),
        shadowCount: (function(){ let n = 0; document.querySelectorAll('input[type=checkbox]').forEach(c => { if (c.parentElement && c.parentElement.classList.contains('row')) n++; }); return n; })(),
        perBlock: [...document.querySelectorAll('.batch .rows')].map(r => [...r.querySelectorAll('.row')].map(x => x.querySelector('[data-state]')?.textContent).join(',')),
        firstRowCells: [...document.querySelectorAll('.row')].slice(0,4).map(r => [...r.children].map(c => c.tagName + ':' + JSON.stringify(c.textContent)).join(' | ')),
        overflowEls: [...document.querySelectorAll('*')].filter(e => e.scrollWidth > e.clientWidth + 2 && e.clientWidth > 0 && e.clientWidth < document.body.clientWidth).slice(0,8).map(e => (e.id||e.className||e.tagName) + ':' + e.scrollWidth + '/' + e.clientWidth),
      };
    })()`, returnByValue: true,
  });
  const sc = await sessSend('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(outDir, name + '.png'), Buffer.from(sc.data, 'base64'));
  console.log(name, JSON.stringify(evalRes.result.value));
  await send('Target.closeTarget', { targetId });
};

await shot('desktop-light', 1280, 1400, 'light');
await shot('desktop-dark', 1280, 1400, 'dark');
await shot('phone-light', 390, 1600, 'light');
server.close();
chrome.kill();
process.exit(0);
