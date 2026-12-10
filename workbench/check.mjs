// 验收脚本：真实 Chromium 中复核单连接、分区拍号、暂停保留与断线去重。
// 运行：NODE_PATH="$(npm root -g)" node check.mjs
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const here = path.dirname(new URL(import.meta.url).pathname);
process.chdir(here);

fs.mkdirSync('dist', { recursive: true });
fs.copyFileSync('index.html', 'dist/index.html');

const PORT = Number(process.env.PORT || 43000 + Math.floor(Math.random() * 500));
const BASE = 'http://127.0.0.1:' + PORT;
const child = spawn(process.execPath, ['server.cjs'], {
  cwd: here,
  env: { ...process.env, PORT: String(PORT) },
  stdio: 'ignore',
});
const ZONES = ['苗床', '雾化', '顶窗'];

let failures = 0;
function check(cond, msg, detail = '') {
  if (cond) console.log('ok  - ' + msg);
  else { failures += 1; console.log('FAIL- ' + msg + (detail ? ' — ' + detail : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(pathname, init) {
  const r = await fetch(BASE + pathname, init);
  const text = await r.text();
  try { return JSON.parse(text); } catch { return text; }
}
async function stats() { return api('/stats'); }
async function inject(records) {
  return api('/inject', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ records }),
  });
}
async function waitFor(fn, timeout, label) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeout) {
    last = await fn();
    if (last) return last;
    await sleep(50);
  }
  throw new Error('超时：' + label + '（最后值 ' + JSON.stringify(last) + '）');
}

async function zoneText(page, zone) {
  return (await page.locator('output[data-zone="' + zone + '"]').textContent()).trim();
}
function beatOf(text) {
  const m = /第\s*(\d+)\s*拍/.exec(text || '');
  return m ? Number(m[1]) : null;
}
async function beats(page) {
  const out = {};
  for (const zone of ZONES) out[zone] = beatOf(await zoneText(page, zone));
  return out;
}
async function logCount(page) {
  return page.locator('#log li').count();
}
async function active() {
  return (await stats()).active;
}
async function peak() {
  return (await stats()).peak;
}

(async () => {
  for (let i = 0; i < 60; i++) {
    try { await stats(); break; } catch { await sleep(100); }
  }

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
  page.setDefaultTimeout(6000);

  try {
    await page.goto(BASE + '/');
    check((await zoneText(page, '苗床')).includes('等待'), '初始未接入时三栏为等待态');

    // ---------- 1. 接入：三栏各自显示带区名的拍号，仅 1 条长连接 ----------
    await page.locator('#start').click();
    await waitFor(async () => {
      const b = await beats(page);
      return ZONES.every((z) => b[z] !== null);
    }, 6000, '三栏收到拍号');
    for (const zone of ZONES) {
      check((await zoneText(page, zone)).startsWith(zone + ' · 第'), zone + ' 栏显示带区名的拍号');
    }
    await sleep(500);
    check((await active()) === 1, '接入后活跃长连接 = 1', '实际 ' + (await active()));
    check((await peak()) === 1, '接入后连接峰值 = 1', '实际 ' + (await peak()));

    // 重复点“接入”不应新建连接
    for (let i = 0; i < 3; i++) await page.locator('#start').click();
    await sleep(400);
    check((await peak()) === 1, '重复接入不新增连接（峰值仍为 1）', '实际 ' + (await peak()));

    // ---------- 2. 连续重连：读数向前、峰值仍为 1 ----------
    const beforeDrop = await beats(page);
    for (let i = 0; i < 3; i++) {
      await page.locator('#drop').click();
      await sleep(200);
      check((await peak()) <= 1, '第 ' + (i + 1) + ' 次重连过程中峰值 ≤ 1', '实际 ' + (await peak()));
    }
    await waitFor(async () => {
      const b = await beats(page);
      return ZONES.every((z) => b[z] > beforeDrop[z]);
    }, 4000, '重连后三栏拍号继续向前');
    check((await active()) === 1, '连续重连后活跃长连接 = 1', '实际 ' + (await active()));
    check((await peak()) === 1, '连续重连全程峰值 = 1', '实际 ' + (await peak()));

    // ---------- 3. 暂停：保留三区读数，连接归零 ----------
    await page.locator('#stop').click();
    await waitFor(async () => (await active()) === 0, 3000, '暂停后连接归零');
    const frozen = await beats(page);
    const frozenText = {};
    for (const zone of ZONES) frozenText[zone] = await zoneText(page, zone);
    const logAtPause = await logCount(page);
    await sleep(900); // 覆盖苗床 5 拍、雾化 3 拍、顶窗 2 拍
    check((await active()) === 0, '暂停完成后活跃长连接 = 0', '实际 ' + (await active()));
    const afterWait = await beats(page);
    check(ZONES.every((z) => afterWait[z] === frozen[z]),
      '暂停期间三区读数保持不变', JSON.stringify({ frozen, afterWait }));
    const frozenStillText = {};
    for (const zone of ZONES) frozenStillText[zone] = await zoneText(page, zone);
    check(ZONES.every((z) => frozenStillText[z] === frozenText[z]),
      '暂停期间三栏文字不变');
    check((await logCount(page)) === logAtPause, '暂停期间不再入拍');
    check((await peak()) === 1, '全程连接峰值仍为 1', '实际 ' + (await peak()));

    // ---------- 4. 恢复：从断点继续向前 ----------
    await page.locator('#start').click();
    await waitFor(async () => {
      const b = await beats(page);
      return ZONES.every((z) => b[z] > frozen[z]);
    }, 4000, '恢复后三区拍号向前');
    check((await active()) === 1, '恢复后重新建立 1 条连接', '实际 ' + (await active()));
    check((await peak()) === 1, '恢复后峰值仍为 1', '实际 ' + (await peak()));

    // ---------- 5. 冻结节拍，注入确定拍号检查分区独立与前向去重 ----------
    await api('/freeze');
    const base = (await stats()).zones.reduce((m, z) => (m[z.name] = z.beat, m), {});
    const mk = (zone, beat) => ({ zone, beat });

    await inject([mk('苗床', base.苗床 + 5)]);
    await waitFor(async () => (await beats(page)).苗床 === base.苗床 + 5, 3000, '苗床注入拍到达');
    let cur = await beats(page);
    check(cur.雾化 === base.雾化 || cur.雾化 >= base.雾化, '苗床更新不影响雾化去重水位');
    check(cur.雾化 === base.雾化 && cur.顶窗 === base.顶窗, '单区新拍不带动其他两区变化', JSON.stringify(cur));

    const logBeforeDup = await logCount(page);
    await inject([mk('苗床', base.苗床 + 5)]);        // 同拍重复
    await inject([mk('雾化', base.雾化 - 3)]);        // 迟到旧拍
    await sleep(500);
    const afterDup = await beats(page);
    check(afterDup.苗床 === base.苗床 + 5, '重复同拍不重复刷新', JSON.stringify(afterDup));
    check(afterDup.雾化 === base.雾化, '旧拍不覆盖雾化新拍', JSON.stringify(afterDup));
    check((await logCount(page)) === logBeforeDup, '重复拍与旧拍不新增入拍记录');

    // 主动重连：服务端补发快照/历史，同拍仍不得重复记
    await page.locator('#drop').click();
    await sleep(900);
    const afterReconnect = await beats(page);
    check(ZONES.every((z) => afterReconnect[z] === afterDup[z]),
      '重连补来的同拍不改变三区读数', JSON.stringify({ afterDup, afterReconnect }));
    check((await logCount(page)) === logBeforeDup, '重连补来的同拍不新增入拍记录');
    check((await peak()) === 1, '冻结节拍后的重连峰值仍为 1', '实际 ' + (await peak()));

    // 新流先送顶窗新拍
    await inject([mk('顶窗', base.顶窗 + 4)]);
    await waitFor(async () => (await beats(page)).顶窗 === base.顶窗 + 4, 3000, '顶窗新拍到达');
    cur = await beats(page);
    check(cur.苗床 === base.苗床 + 5 && cur.雾化 === base.雾化, '顶窗新拍不串改苗床/雾化', JSON.stringify(cur));

    // ---------- 6. 发起重连瞬间暂停：迟到数据不得刷新已暂停栏位 ----------
    await page.locator('#drop').click();
    await page.locator('#stop').click();
    const pausedNow = await beats(page);
    await inject([mk('苗床', base.苗床 + 9)]);
    await sleep(700);
    const afterPausedInject = await beats(page);
    check(ZONES.every((z) => afterPausedInject[z] === pausedNow[z]),
      '暂停后迟到的拍不刷新栏位', JSON.stringify({ pausedNow, afterPausedInject }));
    check((await active()) === 0, '重连中暂停后连接归零', '实际 ' + (await active()));

    // ---------- 7. 恢复后补齐暂停期间漏掉的那一拍 ----------
    await page.locator('#start').click();
    await waitFor(async () => (await beats(page)).苗床 === base.苗床 + 9, 4000, '恢复后补到暂停期间的新拍');
    check((await beats(page)).苗床 === base.苗床 + 9, '恢复后苗床补上第 ' + (base.苗床 + 9) + ' 拍');
    check((await active()) === 1, '恢复后连接恢复为 1', '实际 ' + (await active()));

    // ---------- 8. 线路中断：自动重连，峰值始终 1 ----------
    const beforeDrop2 = await beats(page);
    for (let i = 0; i < 3; i++) {
      await api('/drop', { method: 'POST' });
      await sleep(450);
      check((await peak()) <= 1, '第 ' + (i + 1) + ' 次线路中断后峰值 ≤ 1', '实际 ' + (await peak()));
    }
    await waitFor(async () => (await active()) === 1, 3000, '线路中断后自动重连');
    const statsNow = await stats();
    const expected = statsNow.zones.reduce((m, z) => (m[z.name] = z.beat, m), {});
    const mid = await beats(page);
    check(ZONES.every((z) => mid[z] >= beforeDrop2[z]), '线路中断后读数不倒退', JSON.stringify({ beforeDrop2, mid }));
    check(ZONES.every((z) => mid[z] === expected[z]), '重连快照追上服务端当前拍', JSON.stringify({ mid, expected }));

    // ---------- 9. 收尾：暂停后归零，全程峰值 1 ----------
    await page.locator('#stop').click();
    await waitFor(async () => (await active()) === 0, 3000, '收尾暂停归零');
    check((await active()) === 0, '暂停完成后活跃长连接 = 0');
    check((await peak()) === 1, '整个流程连接峰值 = 1', '实际 ' + (await peak()));

    // ---------- 10. 抗竞态：连点重连不产生并存连接 ----------
    await page.locator('#start').click();
    await waitFor(async () => (await active()) === 1, 3000, '重新接入');
    for (let i = 0; i < 8; i++) await page.locator('#drop').click(); // 不加间隔
    let overlapped = false;
    for (let i = 0; i < 30; i++) {
      const r = await stats();
      if (r.active > 1) overlapped = true;
      await sleep(25);
    }
    check(!overlapped, '连点重连过程中活跃连接从未超过 1');
    check((await peak()) === 1, '连点重连后峰值仍为 1', '实际 ' + (await peak()));
    await waitFor(async () => (await active()) === 1, 3000, '连点后稳定在线');

    // ---------- 11. 刚接入就暂停（连接尚未稳定）也能归零 ----------
    await page.locator('#drop').click();
    await page.locator('#stop').click();
    await waitFor(async () => (await active()) === 0, 3000, '接入瞬间暂停后归零');
    check((await active()) === 0, '接入途中暂停，连接归零', '实际 ' + (await active()));
    check((await peak()) === 1, '抗竞态阶段峰值仍为 1', '实际 ' + (await peak()));
  } catch (e) {
    failures += 1;
    console.log('FAIL- 测试异常：' + e.message);
  } finally {
    await browser.close();
    child.kill('SIGTERM');
    console.log(failures === 0 ? '\n全部通过' : '\n有 ' + failures + ' 项失败');
    process.exit(failures === 0 ? 0 : 1);
  }
})();
