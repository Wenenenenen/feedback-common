// 端到端验证：worker 归属、主区只显示最后提交且未收起的批次、参照不可变快照。
// 运行：NODE_PATH=$(npm root -g) node tests/e2e.cjs
const path = require('node:path');
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:4173/';
let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; console.log('  ✗', name, extra !== undefined ? JSON.stringify(extra) : ''); }
}

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.goto(BASE);
  const $ = (sel) => page.locator(sel);
  const out = () => $('#out').textContent();
  const ref = () => $('#ref').textContent();
  const workers = () => page.workers().length;
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  const click = (sel) => $(sel).click();
  const setBatch = (v) => $('#batch').selectOption(v);
  const isA = (s) => typeof s === 'string' && s.startsWith('A ');
  const isB = (s) => typeof s === 'string' && s.startsWith('B ');

  // 1. 基础计算：完成后主区显示结果，线程回收为 0
  console.log('1. 基础计算与回收');
  await setBatch('B');
  await click('#startJob');
  check('计算中显示“计算中”', (await out()) === '计算中');
  check('计算期间恰好 1 条线程', workers() === 1, workers());
  await wait(150);
  check('完成后显示 B 批次结果', isB(await out()), await out());
  check('结果到手后线程为 0', workers() === 0, workers());
  const bResult = await out();

  // 2. 反复计算：同时存活线程最多 1 条，且只显示最后提交的批次
  console.log('2. 反复计算的归属');
  await setBatch('A');
  await click('#startJob');              // A 需 340ms
  await wait(60);
  check('A 计算中 1 条线程', workers() === 1, workers());
  await setBatch('B');
  await click('#startJob');              // 旧 A 线程应被立即撤掉
  check('重提后仍至多 1 条线程', workers() <= 1, workers());
  await wait(500);                       // 远超 A 的 340ms
  check('主区只显示最后提交的 B', isB(await out()), await out());
  check('A 的迟到结果没有冒出', !isA(await out()));
  check('全部结束后线程为 0', workers() === 0, workers());

  // 3. 收起主区：进行中的结果到达后不得冒出
  console.log('3. 收起屏蔽迟到结果');
  await setBatch('A');
  await click('#startJob');
  await click('#closeJob');
  check('收起后显示“已收起”', (await out()) === '已收起');
  await wait(500);
  check('A 结果到达后主区仍“已收起”', (await out()) === '已收起', await out());
  check('结束后无线程残留', workers() === 0, workers());

  // 4. 计算中改批次：不影响在算的任务与主区显示
  console.log('4. 计算中切换批次选择');
  await setBatch('A');
  await click('#startJob');
  await setBatch('C');                   // 仅改下拉，不重新提交
  await wait(500);
  check('结果仍属于提交时的 A', isA(await out()), await out());

  // 5. 参照定格：勾选后换批、新计算、收起都不能改变参照
  console.log('5. 参照不可变快照');
  await setBatch('B');
  await click('#startJob');
  await wait(150);
  const pinnedExpected = await out();
  await $('#pin').check();
  check('勾选即定格当前结果', (await ref()) === pinnedExpected, await ref());
  await setBatch('A');
  await click('#startJob');
  await wait(500);
  check('新计算后主区是 A', isA(await out()), await out());
  check('参照仍是 B 的旧结果', (await ref()) === pinnedExpected, await ref());
  await click('#closeJob');
  check('收起主区不改变参照', (await ref()) === pinnedExpected, await ref());
  await setBatch('C');
  check('仅切换下拉不改变参照', (await ref()) === pinnedExpected, await ref());
  await $('#pin').uncheck();
  check('取消勾选主动撤掉参照', (await ref()) === '');

  // 6. 计算中勾选参照：固定当时那一批，等它自己的结果
  console.log('6. 计算中保留参照');
  await setBatch('A');
  await click('#startJob');
  await $('#pin').check();               // A 仍在 340ms 计算窗口内
  check('结果未到前参照为空', (await ref()) === '');
  await wait(500);
  check('等到的是勾选时那批 A 的结果', isA(await ref()), await ref());
  const aPinned = await ref();
  await setBatch('B');
  await click('#startJob');
  await wait(150);
  check('后续计算不串改参照', (await ref()) === aPinned, await ref());
  await $('#pin').uncheck();

  // 7. 收起状态下勾选，仍可定格已完成批次
  console.log('7. 收起状态下保留参照');
  check('基础场景结果可复用', bResult.length > 0);
  await setBatch('B');
  await click('#startJob');
  await wait(150);
  const doneText = await out();
  await click('#closeJob');
  await $('#pin').check();
  check('收起后勾选仍定格该批结果', (await ref()) === doneText, await ref());
  await $('#pin').uncheck();

  // 8. 无线程未完时，收起 1 秒后线程数为 0
  console.log('8. 收起后的 1 秒回收');
  await setBatch('B');
  await click('#startJob');
  await wait(150);
  check('完成时线程已为 0', workers() === 0, workers());
  await click('#closeJob');
  await wait(1100);
  check('收起 1 秒后仍为 0 条线程', workers() === 0, workers());

  // 9. 收起时任务仍在跑：跑完自动回收，且不污染主区
  console.log('9. 收起期间运行任务的回收');
  await setBatch('A');
  await click('#startJob');
  await click('#closeJob');
  await wait(500);
  check('运行结束后线程为 0', workers() === 0, workers());
  check('主区保持已收起', (await out()) === '已收起');

  // 10. 连点三次计算：全程不超过 1 条线程
  console.log('10. 高频重复提交');
  await setBatch('A');
  await click('#startJob');
  let maxSeen = workers();
  for (let i = 0; i < 3; i++) {
    await wait(40);
    await click('#startJob');
    maxSeen = Math.max(maxSeen, workers());
  }
  check('整个过程峰值线程 ≤ 1', maxSeen <= 1, maxSeen);
  await wait(500);
  check('最终只剩最后一次提交的 A 结果', isA(await out()), await out());
  check('最终线程为 0', workers() === 0, workers());

  // 11. 计算中勾选参照后又换批重提：参照等待作废，不能被新批次顶替
  console.log('11. 挂起参照被新提交取代');
  await setBatch('A');
  await click('#startJob');
  await $('#pin').check();               // 等待 A 的结果
  await setBatch('B');
  await click('#startJob');              // A 线程被撤，等待作废
  await wait(200);
  check('参照保持空白，未被 B 顶替', (await ref()) === '', await ref());
  check('主区正常显示 B 的结果', isB(await out()), await out());
  await $('#pin').uncheck();

  await browser.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
