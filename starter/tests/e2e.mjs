// 验收测试：功能正确性、取消/代际语义、CSV 转义、4 倍 CPU 降速下主线程长任务。
// CSV 内容校验通过页面内的 __inspectCsv 钩子在 Worker 中完成，
// 主线程不读取大文本，避免测试自身制造长任务污染性能指标。
// 运行：BASE_URL=http://127.0.0.1:<port> node tests/e2e.mjs
import { chromium } from 'playwright'
import assert from 'node:assert/strict'

const BASE = process.env.BASE_URL || 'http://127.0.0.1:4173'
const N = 180000

function expectedCount(limit) {
  let c = 0
  for (let i = 0; i < N; i++) if ((i * 29) % 101 <= limit) c++
  return c
}

const browser = await chromium.launch()
const context = await browser.newContext()
const page = await context.newPage()
const client = await context.newCDPSession(page)
// 四倍降速：CPU 节流至 1/4
await client.send('Emulation.setCPUThrottlingRate', { rate: 4 })

const failures = []
async function check(name, fn) {
  try {
    await fn()
    console.log('PASS  ' + name)
  } catch (err) {
    console.error('FAIL  ' + name + '\n      ' + err.message)
    failures.push(name)
  }
}

// 在页面内取出当前下载 Blob（不读内容），送 Worker 自检
async function inspectCurrent(limit) {
  return page.evaluate(async lim => {
    const href = document.getElementById('download').href
    const res = await fetch(href)
    const blob = await res.blob()
    return window.__inspectCsv(blob, lim)
  }, limit)
}

// ---------- 0. 装载 ----------
await page.goto(BASE)
await page.waitForFunction(
  () => document.getElementById('run').disabled === false,
  null,
  { timeout: 30000 }
)
await check('Worker 装载完成后生成按钮可用，页面显示 18 万件', async () => {
  const state = await page.locator('#state').textContent()
  assert.match(state, /180,000/)
})

// ---------- 1. 70 公斤正常生成（需求指定的验收场景） ----------
// 观察窗口严格限定为「点生成 → 下载入口可用」，页面装载阶段的任务不计入
await page.evaluate(() => {
  window.__longTasks = []
  new PerformanceObserver(list => {
    for (const entry of list.getEntries()) {
      window.__longTasks.push(entry.duration)
    }
  }).observe({ entryTypes: ['longtask'] })
})
const t0 = Date.now()
await page.fill('#limit', '70')
await page.click('#run')
await page.waitForSelector('#download:not([hidden])', { timeout: 60000 })
const elapsed = Date.now() - t0
const state70 = await page.locator('#state').textContent()
await check('70 公斤生成完成，状态行显示门槛与行数', () => {
  assert.match(state70, /^70 公斤以内 · \d+ 行$/)
})
const count70 = Number(state70.match(/(\d+) 行/)[1])
await check('行数与全部满足 kg<=70 的箱数一致（含等于门槛）', () => {
  assert.equal(count70, expectedCount(70))
})
const linkText = await page.locator('#download').textContent()
await check('下载入口本身标注门槛与行数', () => {
  assert.match(linkText, new RegExp('70 公斤 · ' + count70 + ' 行'))
})
const report70 = await inspectCurrent(70)
await check('CSV 表头与列顺序正确（箱号,重量,品名）', () => {
  assert.deepEqual(report70.header, ['箱号', '重量', '品名'])
  assert.equal(report70.count, count70)
})
await check('按箱号升序、重量均不超过门槛、等于门槛也入单', () => {
  assert.equal(report70.sorted, true)
  assert.equal(report70.weightOk, true)
  assert.equal(report70.hasExact, true, '缺少重量等于门槛的箱')
})
await check('品名中的逗号与双引号经 RFC 4180 转义后可正确还原', () => {
  assert.equal(report70.nameOk, true)
})
await check('原始 CSV 使用 CRLF 且带 UTF-8 BOM（Excel 可直接打开）', () => {
  assert.equal(report70.crlf, true)
  assert.equal(report70.bom, true)
})
console.log('      生成到下载入口可用耗时 ' + elapsed + ' ms（4 倍降速）')

// ---------- 2. 生成期间界面可交互：记交班时刻 ----------
await page.fill('#limit', '30')
await page.click('#run')
await page.click('#note') // 生成进行中点击
const notedWhileRunning = await page.locator('#noted').textContent()
await check('生成期间可记录交班时刻', () => {
  assert.equal(notedWhileRunning, '交班记号 1')
})
await page.waitForSelector('#download:not([hidden])', { timeout: 60000 })

// ---------- 3. 取消：已取消的一笔不得出现下载入口 ----------
await page.fill('#limit', '90')
await page.click('#run')
await page.waitForTimeout(150) // 确保生成已开始
const cancelLatencyStart = Date.now()
await page.click('#cancel')
const canceledState = await page.locator('#state').textContent()
const cancelLatency = Date.now() - cancelLatencyStart
await check('取消立即响应（点击到状态更新无卡顿）', () => {
  assert.equal(canceledState, '已取消')
  assert.ok(cancelLatency < 200, '取消响应耗时 ' + cancelLatency + 'ms')
})
await page.waitForTimeout(1500) // 等待 Worker 分块周期全部结束
await check('取消后下载入口不出现，且不会延迟重新出现', async () => {
  assert.equal(await page.locator('#download').isHidden(), true)
  assert.equal(await page.locator('#state').textContent(), '已取消')
})

// ---------- 4. 换门槛重提：旧一代结果不得覆盖新一代 ----------
await page.fill('#limit', '50')
await page.click('#run')
await page.waitForTimeout(100)
// 立即换门槛再提一次，第一代应被取代
await page.fill('#limit', '60')
await page.click('#run')
await page.waitForSelector('#download:not([hidden])', { timeout: 60000 })
const state60 = await page.locator('#state').textContent()
await check('只交付最后一次未取消的生成结果（60 公斤）', () => {
  assert.match(state60, /^60 公斤以内 · \d+ 行$/)
})
const report60 = await inspectCurrent(60)
await check('下载内容确实属于 60 公斤这一代', () => {
  assert.ok(report60.maxKg <= 60)
  assert.equal(report60.count, expectedCount(60))
})

// ---------- 5. 取消后再生成正常，旧取消结果不复活 ----------
await page.click('#run') // 仍为 60
await page.waitForTimeout(100)
await page.click('#cancel')
await page.waitForTimeout(400)
await page.fill('#limit', '20')
await page.click('#run')
await page.waitForSelector('#download:not([hidden])', { timeout: 60000 })
const state20 = await page.locator('#state').textContent()
await check('取消后可重新生成，入口对应最新门槛 20 公斤', () => {
  assert.match(state20, /^20 公斤以内 · \d+ 行$/)
})

// ---------- 6. 边界门槛 0 与 100 ----------
async function boundary(limit) {
  await page.fill('#limit', String(limit))
  await page.click('#run')
  await page.waitForSelector('#download:not([hidden])', { timeout: 60000 })
  const state = await page.locator('#state').textContent()
  const report = await inspectCurrent(limit)
  assert.match(state, new RegExp('^' + limit + ' 公斤以内 · ' + expectedCount(limit) + ' 行$'))
  assert.equal(report.count, expectedCount(limit))
  assert.equal(report.weightOk, true)
}
await check('门槛 0：只入重量为 0 的箱', () => boundary(0))
await check('门槛 100：全部 18 万件入单', () => boundary(100))

// ---------- 7. 非法门槛 ----------
for (const bad of ['-1', '101', '70.5', '']) {
  await page.fill('#limit', bad)
  await page.click('#run')
  const state = await page.locator('#state').textContent()
  await check('非法门槛被拒绝：' + JSON.stringify(bad), () => {
    assert.equal(state, '门槛须为 0 到 100 的整数公斤')
  })
}
// 浏览器禁止向 number 输入框键入非数字，直接置值模拟粘贴/脚本注入场景
await page.evaluate(() => {
  const el = document.getElementById('limit')
  el.value = 'abc'
  el.dispatchEvent(new Event('input', { bubbles: true }))
})
await page.click('#run')
await check('非法门槛被拒绝："abc"', async () => {
  const state = await page.locator('#state').textContent()
  assert.equal(state, '门槛须为 0 到 100 的整数公斤')
})

// ---------- 8. 性能：四倍降速下主线程最长任务 ----------
const observed = await page.evaluate(() => window.__longTasks.slice())
const maxTask = observed.length ? Math.max(...observed) : 0
console.log(
  '      观测到 longtask ' + observed.length +
  ' 个，最长 ' + maxTask.toFixed(2) + ' ms（限制 80 ms）'
)
await check('四倍降速下主线程最长任务不超过 80 ms', () => {
  assert.ok(maxTask <= 80, '最长 longtask=' + maxTask + 'ms')
})

await browser.close()
if (failures.length) {
  console.error('\n' + failures.length + ' 项失败：' + failures.join('、'))
  process.exit(1)
}
console.log('\n全部验收通过')
