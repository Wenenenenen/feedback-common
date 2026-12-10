// 无头浏览器验收：补记插入/撤回时的锚定、读数与选区保持、撤回竞态。
// 运行：node tests/functional.mjs
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const WORKBENCH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME ||
  ['/home/wendy/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome',
   '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']
    .find((p) => fs.existsSync(p));
if (!CHROME) {
  console.error('找不到 Chromium，可用 CHROME=/path/to/chrome 指定');
  process.exit(1);
}

execFileSync(process.execPath, ['server.cjs', 'build'], { cwd: WORKBENCH, stdio: 'ignore' });
const pageHtml = fs.readFileSync(path.join(WORKBENCH, 'dist', 'index.html'));

// 测试用服务：/notes 依次返回 batches 队列中的一批；记录请求与中止情况。
let batches = [];
const notesLog = { requests: 0, closed: 0 };
const responder = (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/notes') {
    notesLog.requests += 1;
    const batch = batches.shift() || { delay: 0, notes: [] };
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    const timer = setTimeout(() => res.end(JSON.stringify(batch.notes)), batch.delay);
    res.on('close', () => { clearTimeout(timer); notesLog.closed += 1; });
    return;
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(pageHtml);
    return;
  }
  res.writeHead(404); res.end();
};
const server = http.createServer(responder);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = 'http://127.0.0.1:' + server.address().port;

const chrome = spawn(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
  '--force-device-scale-factor=1', '--remote-debugging-port=0', 'about:blank'],
  { stdio: ['ignore', 'ignore', 'pipe'] });
let wsUrl = null;
chrome.stderr.on('data', (d) => { const m = String(d).match(/DevTools listening on (ws:\/\/\S+)/); if (m) wsUrl = m[1]; });
for (let i = 0; i < 100 && !wsUrl; i++) await new Promise((r) => setTimeout(r, 100));
if (!wsUrl) { console.error('Chromium 未就绪'); process.exit(1); }

const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let id = 0;
const pending = new Map();
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
};
const send = (method, params = {}, sessionId) => new Promise((res) => {
  const mid = ++id; pending.set(mid, res);
  ws.send(JSON.stringify({ id: mid, method, params, ...(sessionId ? { sessionId } : {}) }));
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (name, cond, extra) => {
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (extra === undefined ? '' : ' — ' + JSON.stringify(extra)));
  if (!cond) failures += 1;
};

async function openPage(url) {
  const t = await send('Target.createTarget', { url: 'about:blank' });
  const at = await send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
  const S = at.sessionId;
  await send('Page.enable', {}, S);
  await send('Runtime.enable', {}, S);
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.__errors=[];addEventListener('error',e=>__errors.push(String(e.message)));addEventListener('unhandledrejection',e=>__errors.push(String(e.reason&&e.reason.message||e.reason)));`,
  }, S);
  const waitForLoad = async () => {
    for (let i = 0; i < 100; i++) {
      const r = await send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true }, S);
      if (r.result.value === 'complete') return true;
      await wait(50);
    }
    return false;
  };
  await send('Page.navigate', { url }, S);
  await waitForLoad();
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, S);
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };
  const clickAt = async (x, y) => {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' }, S);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, S);
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, S);
  };
  return { S, evalJs, clickAt, waitForLoad };
}

// 逐帧记录指定闸位输入框相对视口的纵向位置（不依赖焦点，焦点丢了也能量到位移）
const PROBE = `
window.__probeOn = false;
window.__probe = [];
window.__startProbe = (index) => {
  window.__probe = [];
  window.__probeOn = true;
  const el = document.querySelectorAll('main input')[index];
  const tick = () => {
    if (!window.__probeOn) return;
    const r = el.getBoundingClientRect();
    window.__probe.push({
      top: r.top,
      focused: document.activeElement === el,
      notes: document.querySelectorAll('#alerts div').length,
      status: document.getElementById('status').textContent,
    });
    requestAnimationFrame(tick);
  };
  tick();
};
window.__stopProbe = () => { window.__probeOn = false; return window.__probe; };
`;

// 视口位移：以第一次采样为基准；失焦的帧（top 为 null）单独计
function displacement(samples) {
  const tops = samples.map((s) => s.top).filter((v) => v !== null);
  if (!tops.length) return Infinity;
  const base = tops[0];
  return Math.max(...tops.map((v) => Math.abs(v - base)));
}

function parseAlerts(evalJs) {
  return evalJs(`Array.from(document.querySelectorAll('#alerts div'), el => el.textContent)`);
}

async function waitStatus(evalJs, text, timeout = 6000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if ((await evalJs(`document.getElementById('status').textContent`)) === text) return true;
    await wait(40);
  }
  return false;
}

async function scrollToGate(evalJs, n) {
  return evalJs(`(() => {
    const box = document.getElementById('box');
    const input = document.querySelectorAll('main input')[${n - 1}];
    // 只滚动闸位列表本身，页面窗口保持不动，工具栏按钮始终可点
    document.scrollingElement.scrollTop = 0;
    const rowTop = input.closest('section').offsetTop;
    box.scrollTop = Math.max(0, rowTop - (box.clientHeight - input.closest('section').offsetHeight) / 2);
    input.focus({ preventScroll: true });
    input.value = ${JSON.stringify(String(n * 11))};
    input.setSelectionRange(1, Math.min(3, input.value.length));
    const r = input.getBoundingClientRect();
    return { top: r.top, scrollTop: box.scrollTop,
             inViewport: r.top >= 0 && r.bottom <= innerHeight,
             selection: [input.selectionStart, input.selectionEnd] };
  })()`);
}

async function buttonPoint(evalJs, id) {
  return evalJs(`(() => { const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
}

try {
  // ---------------- 场景 1：插入锚定、顺序、读数与选区 ----------------
  {
    batches = [{ delay: 500, notes: ['补记 1　复检水尺', '补记 2　复检水尺', '补记 3　复检水尺', '补记 4　复检水尺'] }];
    const { S, evalJs, clickAt, waitForLoad } = await openPage(origin + '/');
    await evalJs(PROBE);
    check('初始 64 道闸位', await evalJs(`document.querySelectorAll('main section').length`) === 64);
    check('初始无补记', (await parseAlerts(evalJs)).length === 0);

    // 先录几道闸的读数
    await evalJs(`(() => {
      const inputs = document.querySelectorAll('main input');
      inputs[0].value = '首闸 7'; inputs[10].value = '第11闸 88';
      return null;
    })()`);

    const before = await scrollToGate(evalJs, 32);
    check('中段闸位已滚入视口', before.scrollTop > 400 && before.top >= 0 && before.top < 330, before);

    const pt = await buttonPoint(evalJs, 'push');
    await evalJs('__startProbe(31)');
    await wait(120); // 采两帧基线
    await clickAt(pt.x, pt.y);
    const done = await waitStatus(evalJs, '完成');
    await wait(150);
    const samples = await evalJs('__stopProbe()');
    check('接收完成', done);
    check('补记 4 条', (await parseAlerts(evalJs)).length === 4);
    check('补记按收到顺序排列', JSON.stringify(await parseAlerts(evalJs)) ===
      JSON.stringify(['补记 1　复检水尺', '补记 2　复检水尺', '补记 3　复检水尺', '补记 4　复检水尺']));
    check('补记整列位于闸位之前', await evalJs(`(() => {
      const a = document.getElementById('alerts').getBoundingClientRect();
      const m = document.querySelector('main').getBoundingClientRect();
      return a.top <= m.top && a.bottom <= m.top + 1;
    })()`));
    const d1 = displacement(samples);
    check('插入补记时输入框视口位移 ≤ 2px', d1 <= 2, { max: d1, frames: samples.length });
    check('插入过程中焦点始终在输入框', samples.every((s) => s.focused));
    const kept = await evalJs(`(() => {
      const el = document.activeElement;
      return { label: el.getAttribute('aria-label'), value: el.value,
               selection: [el.selectionStart, el.selectionEnd],
               first: document.querySelectorAll('main input')[0].value,
               eleventh: document.querySelectorAll('main input')[10].value };
    })()`);
    check('录入焦点仍在原闸位', kept.label === '闸位 32', kept.label);
    check('原读数留在原闸位', kept.value === '352' && kept.first === '首闸 7' && kept.eleventh === '第11闸 88', kept);
    check('文字选区保持', JSON.stringify(kept.selection) === '[1,3]', kept.selection);

    // 插入之后继续键入，字符仍落在同一道闸的输入框里
    for (const ch of ['4', '2', '7']) {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, key: ch, windowsVirtualKeyCode: ch.charCodeAt(0) }, S);
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch, windowsVirtualKeyCode: ch.charCodeAt(0) }, S);
    }
    const afterTyping = await evalJs(`(() => { const el = document.activeElement;
      return { label: el.getAttribute('aria-label'), value: el.value,
               filled: Array.from(document.querySelectorAll('main input'), (i, k) => i.value ? k + 1 : 0).filter(Boolean) }; })()`);
    check('插入后继续键入仍落在原闸位', afterTyping.label === '闸位 32' && afterTyping.value === '3427' &&
      JSON.stringify(afterTyping.filled) === '[1,11,32]', afterTyping);

    // ---------------- 场景 2：撤回锚定、只清补记 ----------------
    const beforeClear = await evalJs(`getComputedStyle(document.activeElement).display && document.activeElement.getBoundingClientRect().top`);
    const clearPt = await buttonPoint(evalJs, 'clear');
    await evalJs('__startProbe(31)');
    await wait(120);
    await clickAt(clearPt.x, clearPt.y);
    const retracted = await waitStatus(evalJs, '已撤回');
    await wait(150);
    const samples2 = await evalJs('__stopProbe()');
    check('撤回完成', retracted);
    check('撤回后补记清空', (await parseAlerts(evalJs)).length === 0);
    const d2 = displacement(samples2);
    check('撤回补记时输入框视口位移 ≤ 2px', d2 <= 2, { max: d2, baseline: beforeClear });
    check('撤回过程中焦点始终在输入框', samples2.every((s) => s.focused));
    const kept2 = await evalJs(`(() => {
      const el = document.activeElement;
      return { label: el.getAttribute('aria-label'), value: el.value,
               selection: [el.selectionStart, el.selectionEnd],
               values: Array.from(document.querySelectorAll('main input'), i => i.value).filter(Boolean) };
    })()`);
    check('撤回保留焦点与原闸位', kept2.label === '闸位 32' && kept2.value === '3427', kept2);
    check('撤回保留文字选区', JSON.stringify(kept2.selection) === '[4,4]', kept2.selection);
    check('撤回保留全部已录读数', JSON.stringify(kept2.values) === JSON.stringify(['首闸 7', '第11闸 88', '3427']), kept2.values);

    // ---------------- 场景 3：补记到达途中撤回 ----------------
    notesLog.requests = 0; notesLog.closed = 0;
    batches = [{ delay: 1500, notes: ['迟到 1', '迟到 2'] }];
    const pushPt = await buttonPoint(evalJs, 'push');
    await clickAt(pushPt.x, pushPt.y);
    await wait(300);
    check('迟到补记仍在途中', (await evalJs(`document.getElementById('status').textContent`)) === '接收中');
    const clearPt2 = await buttonPoint(evalJs, 'clear');
    await clickAt(clearPt2.x, clearPt2.y);
    check('途中撤回立即生效', await waitStatus(evalJs, '已撤回', 1000));
    await wait(1800);
    check('撤回后迟到补记没有自动冒出来', (await parseAlerts(evalJs)).length === 0,
      await parseAlerts(evalJs));
    check('撤回后状态仍是已撤回', (await evalJs(`document.getElementById('status').textContent`)) === '已撤回');
    check('撤回中止了在途请求', notesLog.closed >= 1, notesLog);

    // ---------------- 场景 4：两批先后到达 + 单次撤回 ----------------
    batches = [
      { delay: 80, notes: ['批次甲 1', '批次甲 2'] },
      { delay: 350, notes: ['批次乙 1'] },
    ];
    await scrollToGate(evalJs, 20);
    const pushPt2 = await buttonPoint(evalJs, 'push');
    const pr2 = await buttonPoint(evalJs, 'push');
    await clickAt(pushPt2.x, pushPt2.y);
    await wait(40);
    await clickAt(pr2.x, pr2.y);
    await waitStatus(evalJs, '完成', 3000);
    for (let i = 0; i < 80 && (await parseAlerts(evalJs)).length < 3; i++) await wait(50);
    check('两批补记按收到顺序累积', JSON.stringify(await parseAlerts(evalJs)) ===
      JSON.stringify(['批次甲 1', '批次甲 2', '批次乙 1']), await parseAlerts(evalJs));
    check('第二批到来时仍在原闸位', (await evalJs(`document.activeElement.getAttribute('aria-label')`)) === '闸位 20');
    await clickAt(clearPt.x, clearPt.y);
    await waitStatus(evalJs, '已撤回', 1000);
    check('一次撤回清空全部补记', (await parseAlerts(evalJs)).length === 0);
    check('多批后撤回仍保留读数', (await evalJs(`document.querySelectorAll('main input')[19].value`)) === '220');

    // ---------------- 场景 5：空批次 ----------------
    batches = [{ delay: 0, notes: [] }];
    await clickAt(pushPt.x, pushPt.y);
    check('空批次也正常完成', await waitStatus(evalJs, '完成', 1500));
    check('空批次不留下补记', (await parseAlerts(evalJs)).length === 0);

    // ---------------- 场景 6：不同闸位 × 不同批量的插入/撤回位移 ----------------
    const stress = [];
    for (const gate of [8, 16, 32, 48, 56]) {
      for (const count of [4, 16]) {
        // 每次都重新打开页面：补记累积会吃掉滚动余量，靠重新加载回到同一初始状态
        await send('Page.navigate', { url: origin + '/' }, S);
        await waitForLoad();
        await evalJs(PROBE);
        batches = [{ delay: 30, notes: Array.from({ length: count }, (_, i) => '批量补记 ' + (i + 1)) }];
        await scrollToGate(evalJs, gate);
        const pushPt3 = await buttonPoint(evalJs, 'push');
        await evalJs('__startProbe(' + (gate - 1) + ')');
        await wait(100);
        await clickAt(pushPt3.x, pushPt3.y);
        await waitStatus(evalJs, '完成', 3000);
        await wait(120);
        const ins = await evalJs('__stopProbe()');
        const focalAfterInsert = await evalJs(`(() => { const el = document.activeElement;
          return { label: el.getAttribute('aria-label'), value: el.value, sel: [el.selectionStart, el.selectionEnd] }; })()`);
        const clearPt3 = await buttonPoint(evalJs, 'clear');
        await evalJs('__startProbe(' + (gate - 1) + ')');
        await wait(100);
        await clickAt(clearPt3.x, clearPt3.y);
        await waitStatus(evalJs, '已撤回', 2000);
        await wait(120);
        const del = await evalJs('__stopProbe()');
        const focalAfterClear = await evalJs(`(() => { const el = document.activeElement;
          return { label: el.getAttribute('aria-label'), value: el.value, sel: [el.selectionStart, el.selectionEnd] }; })()`);
        stress.push({ gate, count, ins: displacement(ins), del: displacement(del),
          focusOk: focalAfterInsert.label === '闸位 ' + gate && focalAfterClear.label === '闸位 ' + gate,
          valueOk: focalAfterInsert.value === String(gate * 11) && focalAfterClear.value === String(gate * 11),
          selOk: JSON.stringify(focalAfterInsert.sel) === JSON.stringify(focalAfterClear.sel) &&
                 focalAfterClear.sel[0] === 1 });
      }
    }
    check('各闸位/批量下插入位移 ≤ 2px', stress.every((s) => s.ins <= 2), stress.map((s) => [s.gate, s.count, s.ins]));
    check('各闸位/批量下撤回位移 ≤ 2px', stress.every((s) => s.del <= 2), stress.map((s) => [s.gate, s.count, s.del]));
    check('各闸位/批量下焦点不变', stress.every((s) => s.focusOk), stress);
    check('各闸位/批量下读数与选区不变', stress.every((s) => s.valueOk && s.selOk), stress);

    const errors = await evalJs('window.__errors');
    check('页面无脚本错误', errors.length === 0, errors);
  }

  // ---------------- 场景 6：真实 server.cjs 的 /notes ----------------
  {
    const real = await import(pathToFileURL(path.join(WORKBENCH, 'server.cjs')));
    const realServer = real.default;
    await new Promise((r) => realServer.listen(0, '127.0.0.1', r));
    const realOrigin = 'http://127.0.0.1:' + realServer.address().port;
    const { evalJs, clickAt } = await openPage(realOrigin + '/');
    const before = await scrollToGate(evalJs, 40);
    const pt = await buttonPoint(evalJs, 'push');
    await evalJs(PROBE);
    await evalJs('__startProbe(39)');
    await clickAt(pt.x, pt.y);
    check('真实服务返回 4 条补记', await waitStatus(evalJs, '完成', 5000));
    const samples = await evalJs('__stopProbe()');
    check('真实服务补记 4 条', (await parseAlerts(evalJs)).length === 4);
    check('真实服务下插入锚定位移 ≤ 2px', displacement(samples) <= 2, { max: displacement(samples) });
    check('真实服务下仍在原闸位', (await evalJs(`document.activeElement.getAttribute('aria-label')`)) === '闸位 40', before);
    realServer.close();
  }

} catch (err) {
  failures += 1;
  console.error('FAIL 验收中断 —', err);
} finally {
  server.close();
  chrome.kill('SIGKILL');
  console.log(failures === 0 ? '\n全部通过' : '\n失败 ' + failures + ' 项');
  process.exit(failures === 0 ? 0 : 1);
}
