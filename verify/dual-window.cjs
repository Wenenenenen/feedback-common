// 双窗口版次隔离端到端验证：旧窗口锁旧版、新窗口拿新版、许可编号取当前输入、零失败请求、不刷新整页
const { spawn } = require('node:child_process');
const path = require('node:path');

const PORT = 4188;
const BASE = `http://127.0.0.1:${PORT}`;
const PW_GLOBAL = '/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright';
let chromium;
try { ({ chromium } = require('playwright')); } catch { ({ chromium } = require(PW_GLOBAL)); }

const srv = spawn(process.execPath, [path.join(__dirname, '..', 'lab', 'preview.cjs')], {
  cwd: path.join(__dirname, '..', 'lab'),
  env: { ...process.env, PORT: String(PORT) },
  stdio: ['ignore', 'pipe', 'inherit'],
});

const waitReady = async () => {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(BASE + '/current');
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server not ready');
};

const failures = []; // 所有窗口的失败请求 / 4xx-5xx 响应
const track = (page, tag) => {
  page.on('requestfailed', (req) => failures.push(`${tag} 请求失败: ${req.url()} ${req.failure()?.errorText}`));
  page.on('response', (res) => {
    if (res.status() >= 400) failures.push(`${tag} HTTP ${res.status()}: ${res.url()}`);
  });
};

const assert = (cond, msg) => {
  if (!cond) throw new Error('断言失败: ' + msg);
  console.log('  ✔ ' + msg);
};

(async () => {
  await waitReady();
  const browser = await chromium.launch();
  try {
    // —— 窗口 A：发布前打开，锁定版次 1 ——
    const ctxA = await browser.newContext();
    const a = await ctxA.newPage();
    let navA = 0;
    a.on('framenavigated', (f) => { if (f === a.mainFrame()) navA++; });
    track(a, '窗口A');
    await a.goto(BASE);
    await a.waitForFunction(() => document.querySelector('#o').textContent === '表单版 1');
    await a.waitForFunction(() => !document.querySelector('#card').disabled);
    console.log('[1] 窗口A 发布前打开，锁定版次 1，表单可编辑');

    await a.fill('#id', 'PX-101'); // 窗口人员正在填写的许可编号

    // —— 主管在 A 上发布新版 ——
    await a.click('#publish');
    await a.waitForFunction(() => document.querySelector('#o').textContent === '新版已发布');
    console.log('[2] 主管发布新版（服务端切到版次 2，旧版资源保留）');

    // 发布后把 A 的许可编号再改一次，验证签章取的是当前输入而非旧值
    await a.fill('#id', 'PX-108');

    // —— 窗口 B：发布后新开，应拿到版次 2 ——
    const ctxB = await browser.newContext();
    const b = await ctxB.newPage();
    let navB = 0;
    b.on('framenavigated', (f) => { if (f === b.mainFrame()) navB++; });
    track(b, '窗口B');
    await b.goto(BASE);
    await b.waitForFunction(() => document.querySelector('#o').textContent === '表单版 2');
    await b.waitForFunction(() => !document.querySelector('#card').disabled);
    console.log('[3] 窗口B 发布后新开，显示新版表单（版次 2）');

    await b.fill('#id', 'PX-202');

    // —— 交错操作：先 B 后 A 签章 ——
    await b.click('#card');
    await b.waitForFunction(() => document.querySelector('#o').textContent === '签章版 2 / PX-202');
    console.log('[4] 窗口B 首次签章成功：新版签章 + B 的许可编号');

    await a.click('#card');
    await a.waitForFunction(() => document.querySelector('#o').textContent === '签章版 1 / PX-108');
    console.log('[5] 窗口A 首次签章成功：打开时的版次 1 签章 + A 当前输入的许可编号');

    // —— 再次交错，确认稳定可重复 ——
    await a.fill('#id', 'PX-109');
    await a.click('#card');
    await a.waitForFunction(() => document.querySelector('#o').textContent === '签章版 1 / PX-109');
    await b.click('#card');
    await b.waitForFunction(() => document.querySelector('#o').textContent === '签章版 2 / PX-202');
    console.log('[6] 两窗口再次交错签章，版次与编号仍各自正确');

    const outA = await a.textContent('#o');
    const outB = await b.textContent('#o');
    assert(outA === '签章版 1 / PX-109', `窗口A 最终状态 = "${outA}"（版次1、编号为当前输入）`);
    assert(outB === '签章版 2 / PX-202', `窗口B 最终状态 = "${outB}"（版次2、编号为当前输入）`);
    assert(navA === 1, `窗口A 全程主框架导航仅初始 1 次（实际 ${navA}），签章未刷新整页`);
    assert(navB === 1, `窗口B 全程主框架导航仅初始 1 次（实际 ${navB}），签章未刷新整页`);
    assert(failures.length === 0, '两窗口版本资源请求失败均为 0 次' + (failures.length ? '：\n' + failures.join('\n') : ''));

    // —— 边界：从未发布过的版次 3 仍应 404 ——
    const r3 = await fetch(BASE + '/edition/3.js');
    assert(r3.status === 404, `未发布版次 /edition/3.js 返回 404（实际 ${r3.status}）`);
    const r1 = await fetch(BASE + '/edition/1.js');
    const t1 = await r1.text();
    assert(r1.status === 200 && t1 === 'export default 1', '发布后旧版 /edition/1.js 仍 200 且内容不可变');

    console.log('\n全部通过 ✅');
  } finally {
    await browser.close().catch(() => {});
    srv.kill();
  }
})().catch((e) => {
  console.error('\n验证失败 ❌', e);
  srv.kill();
  process.exit(1);
});
