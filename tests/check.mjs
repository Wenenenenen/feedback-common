import pw from '/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright/index.js'
const { chromium } = pw

const URL = process.env.URL || 'http://localhost:4173/'
let pass = 0, fail = 0
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('PASS', name) }
  else { fail++; console.log('FAIL', name, extra) }
}
const eq = (x, y) => x === y

const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })

// 插桩：统计网页代码对两栏 scrollTop 的写入次数（测试自身的写入在测量窗前清零）
await page.addInitScript(() => {
  const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')
  window.__writes = { original: 0, translation: 0 }
  Object.defineProperty(Element.prototype, 'scrollTop', {
    get: desc.get,
    set(v) {
      if (this.id === 'original' || this.id === 'translation') window.__writes[this.id]++
      desc.set.call(this, v)
    },
    configurable: true,
  })
})
page.on('pageerror', e => console.log('PAGEERROR:', e.message))

await page.goto(URL)
const a = page.locator('#original'), b = page.locator('#translation')
const box = async loc => (await loc.boundingBox())
const wheel = async (loc, dy, ticks = 1) => {
  const r = await box(loc)
  await page.mouse.move(r.x + r.width / 2, r.y + r.height / 2)
  for (let i = 0; i < ticks; i++) await page.mouse.wheel(0, dy)
}
const settle = (ms = 320) => page.waitForTimeout(ms)
const leading = loc => loc.evaluate(el => {
  const top = el.getBoundingClientRect().top
  return Number([...el.children].find(r => r.getBoundingClientRect().bottom > top)?.dataset.line)
})
const lines = loc => loc.evaluate(el => [...el.children].map(r => Number(r.dataset.line)))
const writes = () => page.evaluate(() => ({ ...window.__writes }))
const resetWrites = () => page.evaluate(() => { window.__writes.original = 0; window.__writes.translation = 0 })
const stateText = () => page.locator('#state').textContent()
// 测试侧把某栏定位到指定段（不计入网页写入统计）
const anchor = (loc, n) => loc.evaluate((el, n) => {
  const r = [...el.children].find(x => Number(x.dataset.line) === n)
  el.scrollTop = r.offsetTop - el.firstElementChild.offsetTop
}, n)
const topOf = (loc, n) => loc.evaluate((el, n) => {
  const r = [...el.children].find(x => Number(x.dataset.line) === n)
  return r.offsetTop - el.firstElementChild.offsetTop
}, n)
// 测试侧定位某栏到指定段，并等待应用的防抖联动定时器（120ms）彻底结束
const scrollAndSettle = async (loc, n) => {
  await anchor(loc, n)
  await settle()
}

// 修订稿2 的真实缺号：零基索引 i%6===0 -> 段 1,7,13,19,25,31,37,43
const MISSING = [1, 7, 13, 19, 25, 31, 37, 43]
const FULL = Array.from({ length: 48 }, (_, i) => i + 1)
const REV2 = FULL.filter(n => !MISSING.includes(n))

// ---- 1. 初始状态 ----
check('初始：两栏都在第 1 段', eq(await leading(a), 1) && eq(await leading(b), 1), await stateText())
check('初始：修订稿1 译稿 48 段齐全', (await lines(b)).length === 48)

// ---- 2. 联动滚动：停稳后对栏写 1 次、手动栏回写 0 次 ----
await resetWrites()
await wheel(a, 420, 4)
await settle()
const la = await leading(a), lb = await leading(b), w2 = await writes()
check('原稿下滚后露出段号 > 1', la > 1, `leading=${la}`)
check('联动：译稿顶部段号 == 原稿段号', eq(lb, la), `${lb} vs ${la}`)
check('停稳后向译稿仅写 1 次滚动位置', eq(w2.translation, 1), JSON.stringify(w2))
check('向手动操作的原稿回写 0 次', eq(w2.original, 0), JSON.stringify(w2))

// ---- 3. 快速连续滚动：整串停稳后对栏仍只写 1 次（先回顶保证确实会移动）----
await a.evaluate(el => { el.scrollTop = 0 })
await b.evaluate(el => { el.scrollTop = 0 })
await settle()
await resetWrites()
const bTopDuring = await b.evaluate(el => el.scrollTop)
for (let i = 0; i < 10; i++) await wheel(a, 150, 1)
// 滚动尚未停稳（120ms 防抖未到）：对栏一次都不应被写
await page.waitForTimeout(40)
check('滚动过程中（未停稳）不提前写对栏', eq(await b.evaluate(el => el.scrollTop), bTopDuring))
check('滚动过程中对栏写入计数为 0', eq((await writes()).translation, 0), JSON.stringify(await writes()))
await settle()
const la3 = await leading(a), lb3 = await leading(b), w3 = await writes()
check('连滚后段号仍对齐', eq(la3, lb3), `${la3} vs ${lb3}`)
check('一次独立滚动对栏最多写 1 次', eq(w3.translation, 1), JSON.stringify(w3))
check('手动栏回写仍为 0', eq(w3.original, 0), JSON.stringify(w3))

// ---- 4. 反向：手动滚译稿带动原稿；卷尾不足时夹在最近可到位置 ----
await a.evaluate(el => { el.scrollTop = 0 })
await b.evaluate(el => { el.scrollTop = 0 })
await settle()
await resetWrites()
await wheel(b, 380, 3)
await settle()
const la4 = await leading(a), lb4 = await leading(b), w4 = await writes()
check('向原稿仅写 1 次', eq(w4.original, 1), JSON.stringify(w4))
check('向手动译稿回写 0 次', eq(w4.translation, 0), JSON.stringify(w4))
// 对齐规则：要么严格同号，要么原稿已到卷尾被夹紧（目标位超过最大可滚动距离）
const clampInfo = await a.evaluate(el => ({ max: el.scrollHeight - el.clientHeight, pos: el.scrollTop }))
const alignedOrClamped = la4 === lb4 || clampInfo.pos === clampInfo.max
check('译稿带动原稿：同号对齐，或卷尾夹紧', alignedOrClamped, `a=${la4} b=${lb4} ${JSON.stringify(clampInfo)}`)

// ---- 5. 切换到修订稿2（缺 8 段）：以原稿当前段号重新锚定，位置不跳 ----
const anchorBefore = await leading(a)
await page.locator('#alternate').click()
await settle()
check('修订稿2 译稿为 40 段（缺 8 段）', (await lines(b)).length === 40)
check('修订稿2 缺号为 1/7/13/.../43', eq((await lines(b)).join(','), REV2.join(',')))
const anchorAfter = await leading(b)
const expectAfter = MISSING.includes(anchorBefore)
  ? REV2.filter(n => n < anchorBefore).at(-1) // 缺号：最接近的较小号
  : anchorBefore
check('换稿锚定：译稿按原稿当前段号定位（缺号回退较小号）', eq(anchorAfter, expectAfter), `${anchorAfter} vs ${expectAfter}`)
check('状态条显示修订 2', (await stateText()).includes('修订 2'), await stateText())

// ---- 6. 缺号取最接近的较小号：锚定原稿到缺号 7 ----
await resetWrites()
await anchor(a, 7)
await resetWrites() // 清掉测试自身的写入
await settle()
const la6 = await leading(a), lb6 = await leading(b), w6 = await writes()
check('原稿顶部为缺号 7', eq(la6, 7), `got ${la6}`)
check('缺号取最接近较小号 6', eq(lb6, 6), `got ${lb6}`)
check('本次联动译稿仅写 1 次', eq(w6.translation, 1), JSON.stringify(w6))
check('原稿回写 0 次', eq(w6.original, 0), JSON.stringify(w6))
check('译稿第 6 段确实被置于视口顶部', eq(await b.evaluate(el => el.scrollTop), await topOf(b, 6)))

// ---- 7. 缺号且无较小号 -> 取首个较大号：移除译稿 1..6，锚原稿到缺号 7 ----
await b.evaluate(el => {
  ;[...el.children].filter(r => Number(r.dataset.line) <= 6).forEach(r => r.remove())
})
check('译稿现存最小段为 8', (await lines(b))[0] === 8, (await lines(b)).slice(0, 3).join(','))
await settle()          // 删行收缩高度会触发译稿自身滚动，先排空其联动定时器
await anchor(a, 7)      // 测试侧定位原稿到缺号 7
await resetWrites()     // 清掉测试自身的写入，只统计应用的联动写入
await settle()
const lb7 = await leading(b), w7 = await writes()
check('无较小号时取首个较大号 8', eq(lb7, 8), `got ${lb7}`)
check('该场景译稿仍只写 1 次', eq(w7.translation, 1), JSON.stringify(w7))
check('该场景原稿回写 0 次', eq(w7.original, 0), JSON.stringify(w7))

// 恢复译稿 DOM：切回修订1 再切到修订2
await page.locator('#alternate').click()
await page.locator('#alternate').click()
check('译稿重新渲染为修订2 的 40 段', (await lines(b)).length === 40)

// ---- 8. 卷尾不足：目标位置超过最大可滚动量时，夹在最近能到的位置 ----
// 先回到干净基线：两栏回顶并排空所有挂起定时器
await a.evaluate(el => { el.scrollTop = 0 })
await b.evaluate(el => { el.scrollTop = 0 })
await settle()

// 8a. 原稿(1776)比译稿(2144)矮：手动把译稿带到末段，原稿目标位超过自身 max，应被夹紧到底
await anchor(b, 48)
await resetWrites() // 清掉测试自身对译稿的写入，只统计应用延迟产生的联动写入
await settle()
const info8a = await a.evaluate(el => ({
  top: Number([...el.children].find(r => r.getBoundingClientRect().bottom > el.getBoundingClientRect().top)?.dataset.line),
  max: el.scrollHeight - el.clientHeight,
  pos: el.scrollTop,
}))
check('卷尾(矮栏=原稿)：停在最大可滚动位置，夹紧不越界', eq(info8a.pos, info8a.max), JSON.stringify(info8a))
check('卷尾：原稿末段 48 已被带进视口', await a.evaluate(el => {
  const r = [...el.children].find(x => Number(x.dataset.line) === 48).getBoundingClientRect()
  const p = el.getBoundingClientRect()
  return r.bottom > p.top && r.top < p.bottom
}))
check('卷尾联动：向原稿写 1 次、向手动译稿回写 0 次',
  eq((await writes()).original, 1) && eq((await writes()).translation, 0), JSON.stringify(await writes()))

// 8b. 反向：手动把原稿带到末段，译稿末段目标位超过译稿 max，同样夹到 max
await anchor(a, 48)
await resetWrites() // 清掉测试自身对原稿的写入，只统计应用的联动写入
await settle()
const info8b = await b.evaluate(el => ({
  top: Number([...el.children].find(r => r.getBoundingClientRect().bottom > el.getBoundingClientRect().top)?.dataset.line),
  max: el.scrollHeight - el.clientHeight,
  pos: el.scrollTop,
  want: (() => { const r = [...el.children].find(x => Number(x.dataset.line) === 48); return r.offsetTop - el.firstElementChild.offsetTop })(),
}))
check('译稿末段：目标位超过 max 时夹到 max（想要值被限制）',
  eq(info8b.pos, info8b.max) && info8b.want > info8b.max, JSON.stringify(info8b))
check('译稿末段 48 在视口内可见', await b.evaluate(el => {
  const r = [...el.children].find(x => Number(x.dataset.line) === 48).getBoundingClientRect()
  const p = el.getBoundingClientRect()
  return r.bottom > p.top && r.top < p.bottom
}))
// 注：8b 中原稿已在底部，定位末段不产生新滚动事件，应用不重复写入，符合"停稳后最多写一次"

// ---- 9. 关闭联动：两栏各自翻阅，互不带动 ----
await page.locator('#linked').uncheck()
const frozenA = await leading(a)
await resetWrites()
await wheel(b, 300, 2)
await settle()
const w9 = await writes()
check('关闭联动后滚译稿：原稿段号不变', eq(await leading(a), frozenA))
check('关闭联动后：对原稿 0 次写入', eq(w9.original, 0), JSON.stringify(w9))
const frozenB = await leading(b)
await resetWrites()
await wheel(a, 300, 2)
await settle()
const w9b = await writes()
check('关闭联动后滚原稿：译稿段号不变', eq(await leading(b), frozenB))
check('关闭联动后：对译稿 0 次写入', eq(w9b.translation, 0), JSON.stringify(w9b))

// ---- 10. 关闭联动时换修订稿：译稿回到自身顶部，原稿不受影响 ----
const beforeA10 = await leading(a)
await page.locator('#alternate').click() // -> 修订1
await settle()
check('关闭联动换稿：译稿回到顶部', eq(await leading(b), 1))
check('关闭联动换稿：原稿位置不受影响', eq(await leading(a), beforeA10))

// ---- 11. 重新开启联动：下一次滚动即按段号对齐，且不回写手动栏 ----
await page.locator('#linked').check()
await anchor(a, 20) // 把原稿放到中段，确保后续手势会真正移动
await settle()
await resetWrites()
await wheel(a, 260, 3)
await settle()
const la11 = await leading(a), lb11 = await leading(b), w11 = await writes()
check('重新开启后联动恢复：段号对齐', eq(la11, lb11), `${la11} vs ${lb11}`)
check('译稿仅被写 1 次', eq(w11.translation, 1), JSON.stringify(w11))
check('手动原稿回写 0 次', eq(w11.original, 0), JSON.stringify(w11))

console.log(`\n${pass} passed, ${fail} failed`)
await browser.close()
process.exit(fail ? 1 : 0)
