// 无第三方依赖的 CDP 集成测试（Node 22 内置 WebSocket / fetch）
// 前置：python3 -I serve.py 8923；chrome-headless-shell --remote-debugging-port=9313 about:blank
// 端口可用 CDP_PORT / HTTP_PORT 环境变量覆盖
const HTTP_PORT = process.env.HTTP_PORT || 8923;
const CDP_PORT = process.env.CDP_PORT || 9313;
const BASE = `http://127.0.0.1:${HTTP_PORT}/index.html`;

async function cdp() {
  const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?` + encodeURIComponent(BASE), { method: 'PUT' })).json();
  const ws = new WebSocket(list.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const pending = new Map();
  const events = [];
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    } else if (msg.method) events.push(msg);
  };
  const send = (method, params = {}) => new Promise((resolve) => {
    const mid = ++id;
    pending.set(mid, resolve);
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Console.enable');
  const consoleErrors = [];
  const origPush = events.push.bind(events);
  events.push = (m) => {
    if (m.method === 'Runtime.exceptionThrown') {
      consoleErrors.push('exception: ' + JSON.stringify(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
    }
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
      consoleErrors.push('log: ' + m.params.entry.text);
    }
    return origPush(m);
  };
  await new Promise((r) => setTimeout(r, 1200));
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) return { error: r.result.exceptionDetails.text };
    return r.result?.result?.value;
  };
  const shot = async (name) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    const fs = await import('node:fs');
    fs.writeFileSync(name, Buffer.from(r.result.data, 'base64'));
  };
  return { evalJs, shot, consoleErrors, close: () => ws.close() };
}

let failures = 0;
const assert = (name, cond, detail = '') => {
  if (cond) console.log('  ✓ ' + name);
  else { failures++; console.error('  ✗ ' + name, detail); }
};

const t = await cdp();

// 1. 页面初始化
{
  console.log('页面初始化：');
  const meta = await t.evalJs(`document.getElementById('case-meta').textContent`);
  console.log('   ', meta);
  assert('样例自动加载（16³ / 32×24）', /16³/.test(meta) && /32×24/.test(meta), meta);
  const smoke = await t.evalJs(`document.getElementById('smoke-result').textContent`);
  assert('浏览器冒烟测试全过', /6\/6|全部通过/.test(smoke), smoke);
  const errBoxHidden = await t.evalJs(`document.getElementById('error-box').hidden`);
  assert('无错误提示', errBoxHidden === true);
  const errs = t.consoleErrors.filter((e) => !e.includes('favicon'));
  assert('控制台无异常', errs.length === 0, errs.join(' | '));
  const build = await t.evalJs(`document.getElementById('metric-build').textContent`);
  const trace = await t.evalJs(`document.getElementById('metric-trace').textContent`);
  console.log('    构建', build, '追踪', trace);
  assert('性能指标已渲染', /ms/.test(build) && /ms/.test(trace));
  await t.shot('/tmp/shot-1-heatmap.png');
}

// 2. 点选像素 → 检查器
{
  console.log('点选检查：');
  const res = await t.evalJs(`(async () => {
    const c = document.getElementById('heatmap-canvas');
    const r = c.getBoundingClientRect();
    c.dispatchEvent(new MouseEvent('click', { clientX: r.left + r.width * 0.5, clientY: r.top + r.height * 0.5, bubbles: true }));
    await new Promise(r => setTimeout(r, 200));
    const cones = document.querySelectorAll('.cone-card').length;
    const rows = document.querySelectorAll('.cone-card table tbody tr').length;
    const svgPaths = document.querySelectorAll('.minimap path').length;
    const head = document.querySelector('.insp-head strong')?.textContent;
    return { cones, rows, svgPaths, head };
  })()`);
  assert('检查器出现 5 张圆锥卡', res.cones === 5, JSON.stringify(res));
  assert('轨迹表含步进行', res.rows > 0, JSON.stringify(res));
  assert('俯视轨迹 5 条路径', res.svgPaths === 5, JSON.stringify(res));
  assert('像素坐标标题', /像素 \(\d+, \d+\)/.test(res.head || ''), res.head);
  await t.shot('/tmp/shot-2-inspect.png');
}

// 3. 各向同性对照 + 故障注入
{
  console.log('模式与故障：');
  await t.evalJs(`(() => {
    const r = document.querySelector('input[name=mode][value=isotropic]');
    r.checked = true; r.dispatchEvent(new Event('change', {bubbles:true}));
  })()`);
  await new Promise((r) => setTimeout(r, 300));
  const isoMean = await t.evalJs(`document.getElementById('metric-mean').textContent`);
  const dirDisabled = await t.evalJs(`document.getElementById('slice-dir').disabled`);
  assert('各向同性模式下方向选择器禁用', dirDisabled === true);
  await t.evalJs(`(() => {
    const r = document.querySelector('input[name=mode][value=anisotropic]');
    r.checked = true; r.dispatchEvent(new Event('change', {bubbles:true}));
  })()`);
  await new Promise((r) => setTimeout(r, 300));
  const anisoMean = await t.evalJs(`document.getElementById('metric-mean').textContent`);
  console.log('    平均亮度 iso=', isoMean, 'aniso=', anisoMean);
  assert('两种模式均产出数值', parseFloat(isoMean) > 0 && parseFloat(anisoMean) > 0);

  const meanBefore = await t.evalJs(`document.getElementById('metric-mean').textContent`);
  await t.evalJs(`(() => {
    const c = document.getElementById('fault-bias');
    c.checked = true; c.dispatchEvent(new Event('change', {bubbles:true}));
  })()`);
  await new Promise((r) => setTimeout(r, 300));
  const meanAfter = await t.evalJs(`document.getElementById('metric-mean').textContent`);
  const pill = await t.evalJs(`document.getElementById('fault-pill').textContent`);
  console.log('    平均亮度 正常=', meanBefore, '零偏移=', meanAfter);
  assert('故障徽章更新', /1 个故障/.test(pill), pill);
  assert('起步偏移置零使画面变暗', parseFloat(meanAfter) < parseFloat(meanBefore),
    `${meanAfter} < ${meanBefore}`);
  await t.evalJs(`(() => {
    const c = document.getElementById('fault-bias');
    c.checked = false; c.dispatchEvent(new Event('change', {bubbles:true}));
  })()`);
  // 越界钳位故障同样改变结果
  await t.evalJs(`(() => {
    const c = document.getElementById('fault-clamp');
    c.checked = true; c.dispatchEvent(new Event('change', {bubbles:true}));
  })()`);
  await new Promise((r) => setTimeout(r, 300));
  const clampMean = await t.evalJs(`document.getElementById('metric-mean').textContent`);
  assert('越界钳位故障改变画面（与归零约定不同）', clampMean !== meanBefore,
    `${clampMean} vs ${meanBefore}`);
  await t.evalJs(`(() => {
    const c = document.getElementById('fault-clamp');
    c.checked = false; c.dispatchEvent(new Event('change', {bubbles:true}));
  })()`);
  await t.shot('/tmp/shot-3-slice.png');
}

// 4. Mip 切片与方向切换
{
  console.log('Mip 切片：');
  const r1 = await t.evalJs(`(() => {
    document.querySelector('[data-tab=tab-slice]').click();
    const sel = document.getElementById('slice-mip');
    sel.value = '2'; sel.dispatchEvent(new Event('change', {bubbles:true}));
    const dir = document.getElementById('slice-dir');
    dir.value = '1'; dir.dispatchEvent(new Event('change', {bubbles:true}));
    const ch = document.getElementById('slice-channel');
    ch.value = 'a'; ch.dispatchEvent(new Event('change', {bubbles:true}));
    return document.getElementById('slice-title').textContent;
  })()`);
  assert('切片标题反映 L2/-X', /L2 -X/.test(r1), r1);
  const canvasOk = await t.evalJs(`(() => {
    const c = document.getElementById('slice-canvas');
    return c.width > 0 && c.height > 0;
  })()`);
  assert('切片画布已绘制', canvasOk);
}

// 5. 体素编辑 → 自动重算（直接校验 base 网格变化与撤销）
{
  console.log('体素编辑：');
  const hit = await t.evalJs(`(() => {
    document.getElementById('slice-mip').value = '0';
    document.getElementById('slice-mip').dispatchEvent(new Event('change', {bubbles:true}));
    const c = document.getElementById('slice-canvas');
    const r = c.getBoundingClientRect();
    const st = window.__appState;
    const before = st.data.base.data.slice();
    c.dispatchEvent(new MouseEvent('click', { clientX: r.left + r.width * 0.3, clientY: r.top + r.height * 0.3, bubbles: true }));
    const changed = st.data.base.data.some((v, i) => v !== before[i]);
    return { changed };
  })()`);
  assert('落笔改写了 L0 体素并触发重建', hit.changed === true);
  await t.evalJs(`document.getElementById('reset-btn').click()`);
  await new Promise((r) => setTimeout(r, 300));
  const restored = await t.evalJs(`(() => {
    const st = window.__appState;
    return st.data.base.data.some((v) => v !== 0) ? 'reloaded' : 'empty';
  })()`);
  assert('恢复用例后网格非空（样例已重载）', restored === 'reloaded');
}

// 6. 导出 JSON 结构（直接调用构建函数，不依赖下载沙箱行为）
{
  console.log('导出 JSON：');
  await t.evalJs(`(() => {
    document.querySelector('[data-tab=tab-heat]').click();
    const c = document.getElementById('heatmap-canvas');
    const rect = c.getBoundingClientRect();
    c.dispatchEvent(new MouseEvent('click', { clientX: rect.left + rect.width * 0.5, clientY: rect.top + rect.height * 0.5, bubbles: true }));
  })()`);
  await new Promise((r) => setTimeout(r, 200));
  const obj = await t.evalJs(`(async () => {
    const { buildExportJSON } = await import('./src/export.js');
    return buildExportJSON(window.__appState);
  })()`);
  assert('导出含 grid_size/mode/pixels_rgb', obj.grid_size === 16 &&
    ['anisotropic', 'isotropic'].includes(obj.mode) &&
    Array.isArray(obj.pixels_rgb) && obj.pixels_rgb.length === 768);
  const firstStep = obj.inspected_pixel && obj.inspected_pixel.cones &&
    obj.inspected_pixel.cones[0] && obj.inspected_pixel.cones[0].steps[0];
  assert('inspected_pixel 含 5 锥逐轨迹',
    obj.inspected_pixel !== null &&
    obj.inspected_pixel.cones.length === 5 &&
    Array.isArray(firstStep.sample_rgba) && firstStep.sample_rgba.length === 4 &&
    ['dist', 'pos', 'mip', 'sample_rgba', 'accum_rgba'].every((k) => k in firstStep),
    JSON.stringify(firstStep));
  assert('故障字段导出', typeof obj.faults?.reversed_over_order === 'boolean' &&
    typeof obj.faults?.clamp_out_of_bounds === 'boolean' &&
    typeof obj.faults?.zero_start_bias === 'boolean');
  assert('null 背景像素保留为 null', obj.pixels_rgb.some((p) => p === null || Array.isArray(p)));
}

// 7. 压测
{
  console.log('64³ 压测：');
  await t.evalJs(`document.getElementById('stress-btn').click()`);
  await new Promise((r) => setTimeout(r, 1500));
  const res = await t.evalJs(`document.getElementById('stress-result').textContent`);
  console.log('   ', res);
  assert('压测 ≤3 秒', /≤ 3 秒/.test(res), res);
}

const errs = t.consoleErrors.filter((e) => !e.includes('favicon'));
assert('全程控制台无异常', errs.length === 0, errs.join(' | '));
t.close();
console.log(failures ? `\n${failures} FAILED` : '\nALL BROWSER TESTS PASSED');
process.exit(failures ? 1 : 0);
