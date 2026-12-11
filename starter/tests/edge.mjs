// 边界测试：取消在 Worker 各阶段到达、连续取消、?small 模式
import { chromium } from 'playwright'
import assert from 'node:assert/strict'

const browser = await chromium.launch()
const context = await browser.newContext()
const page = await context.newPage()
const client = await context.newCDPSession(page)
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

// ---- small 模式：1000 件，全流程正常 ----
await page.goto('http://127.0.0.1:38863/?small')
await page.waitForFunction(() => document.getElementById('run').disabled === false)
const smallState = await page.locator('#state').textContent()
await check('?small 模式装载 1,000 件', () => {
  assert.match(smallState, /1,000/)
})
await page.fill('#limit', '50')
await page.click('#run')
await page.waitForSelector('#download:not([hidden])', { timeout: 15000 })
const smallReport = await page.evaluate(async () => {
  const res = await fetch(document.getElementById('download').href)
  const blob = await res.blob()
  return window.__inspectCsv(blob, 50)
})
await check('?small 模式清单内容正确', () => {
  assert.equal(smallReport.sorted, true)
  assert.equal(smallReport.nameOk, true)
  assert.ok(smallReport.count > 0 && smallReport.count <= 1000)
})

// ---- 回全量，做取消时序压力 ----
await page.goto('http://127.0.0.1:38863/')
await page.waitForFunction(() => document.getElementById('run').disabled === false)

// 连续多轮：生成后在 0~300ms 随机时刻取消。
// 若点击取消的瞬间 Worker 已完成收尾，结果正常交付也是正确行为，
// 因此每轮只接受两个确定结局之一：已取消（无入口）或已完成（入口对应本轮门槛）。
let canceledRounds = 0
let completedRounds = 0
for (let round = 0; round < 8; round++) {
  const limit = 10 + round * 10
  const cancelAt = Math.floor(Math.random() * 300)
  await page.fill('#limit', String(limit))
  await page.click('#run')
  await page.waitForTimeout(cancelAt)
  const stillRunning = (await page.locator('#state').textContent()).startsWith('正在生成')
  if (!stillRunning) {
    completedRounds++
    continue
  }
  await page.click('#cancel')
  // 等待两个终态之一出现
  await page.waitForFunction(
    () =>
      document.getElementById('state').textContent === '已取消' ||
      document.getElementById('download').hidden === false
  )
  const state = await page.locator('#state').textContent()
  if (state === '已取消') {
    canceledRounds++
    await check('第 ' + round + ' 轮取消成功，无下载入口（取消于 ' + cancelAt + 'ms）', async () => {
      assert.equal(await page.locator('#download').isHidden(), true)
    })
  } else {
    completedRounds++
    await check('第 ' + round + ' 轮取消晚于完成，结果正常交付（' + limit + ' 公斤）', () => {
      assert.match(state, new RegExp('^' + limit + ' 公斤以内 · \\d+ 行$'))
    })
  }
}
assert.ok(canceledRounds + completedRounds === 8)
console.log('      取消成功 ' + canceledRounds + ' 轮，完成在先 ' + completedRounds + ' 轮')
// 最后一轮（门槛 80）应正常交付
await page.fill('#limit', '80')
await page.click('#run')
await page.waitForSelector('#download:not([hidden])', { timeout: 60000 })
const finalState = await page.locator('#state').textContent()
await check('多轮取消后最终生成正常交付', () => {
  assert.match(finalState, /^80 公斤以内 · \d+ 行$/)
})
const finalHidden = await page.locator('#download').isHidden()
await check('最终下载入口可见', () => assert.equal(finalHidden, false))

// ---- 空闲状态反复点取消，不报错、不改状态 ----
await page.click('#cancel')
await page.click('#cancel')
const idleState = await page.locator('#state').textContent()
await check('空闲时取消为无操作', () => assert.match(idleState, /^80 公斤以内/))

// ---- 生成中多次记交班时刻 ----
await page.fill('#limit', '95')
await page.click('#run')
for (let k = 0; k < 5; k++) {
  await page.click('#note')
}
const noteText = await page.locator('#noted').textContent()
await check('生成中连记 5 次交班时刻全部生效', () => {
  assert.equal(noteText, '交班记号 5')
})
await page.waitForSelector('#download:not([hidden])', { timeout: 60000 })

// ---- 同一门槛重复生成，ObjectURL 不泄漏（旧 URL 被吊销）----
const oldHref = await page.locator('#download').getAttribute('href')
await page.click('#run')
await page.waitForSelector('#download:not([hidden])', { timeout: 60000 })
const newHref = await page.locator('#download').getAttribute('href')
await check('重新生成后下载地址更新（旧 ObjectURL 已吊销）', () => {
  assert.notEqual(oldHref, newHref)
})
const oldFetchStatus = await page.evaluate(async url => {
  const res = await fetch(url)
  return res.status
}, oldHref).catch(() => 'revoked')
await check('旧 ObjectURL 已不可访问', () => {
  assert.equal(oldFetchStatus, 'revoked')
})

await browser.close()
if (failures.length) {
  console.error(failures.length + ' 项失败')
  process.exit(1)
}
console.log('\n边界测试全部通过')
