import { chromium } from 'playwright'

const base = 'http://localhost:4173/'
const browser = await chromium.launch()
const page = await browser.newPage()
const fails = []
const ok = (name, cond, extra = '') => {
  console.log((cond ? 'PASS' : 'FAIL') + ' - ' + name + (extra ? ' :: ' + extra : ''))
  if (!cond) fails.push(name)
}

const labels = () => page.$$eval('#boards article', els =>
  els.map(e => e.shadowRoot.querySelector('strong').textContent))
// 按板号（01-16）定位，视图筛选后 DOM 位置会变，不能用固定 nth-child
const cardColor = num => page.evaluate(n => {
  const el = [...document.querySelectorAll('#boards article')]
    .find(e => e.shadowRoot.querySelector('strong').textContent === '烧成 ' + n)
  return getComputedStyle(el.shadowRoot.querySelector('.card')).borderColor
}, String(num).padStart(2, '0'))
const inputValue = num => page.evaluate(n => {
  const el = [...document.querySelectorAll('#boards article')]
    .find(e => e.shadowRoot.querySelector('strong').textContent === '烧成 ' + n)
  return el.shadowRoot.querySelector('input').value
}, String(num).padStart(2, '0'))
const setNote = (num, text) => page.evaluate(([n, t]) => {
  const el = [...document.querySelectorAll('#boards article')]
    .find(e => e.shadowRoot.querySelector('strong').textContent === '烧成 ' + n)
  const i = el.shadowRoot.querySelector('input')
  i.value = t
  i.dispatchEvent(new Event('input'))
}, [String(num).padStart(2, '0'), text])

// 同一时刻持有的板面基础排版样式表：收集各 shadow root adoptedStyleSheets 的对象身份
const sheetProbe = () => page.evaluate(() => {
  const hosts = [...document.querySelectorAll('#boards article')]
  const refs = hosts.map(h => h.shadowRoot.adoptedStyleSheets[0])
  const distinct = new Set(refs)
  const styleTags = hosts.filter(h => h.shadowRoot.querySelector('style')).length
  return {
    hosts: hosts.length,
    adoptedPerHost: hosts.map(h => h.shadowRoot.adoptedStyleSheets.length),
    distinctSheets: distinct.size,
    allSame: refs.every(s => s === refs[0]),
    styleTagsInShadow: styleTags,
  }
})

await page.goto(base)

// 1. 初始 16 张板
ok('初始渲染 16 张板', (await labels()).length === 16, (await labels()).join(','))

// 2. 共享同一份样式表，shadow 内无 <style> 副本
let probe = await sheetProbe()
ok('所有 shadow root 各挂 1 张 adoptedStyleSheet',
  probe.adoptedPerHost.every(n => n === 1), JSON.stringify(probe.adoptedPerHost))
ok('基础排版样式表全局只有 1 份对象', probe.distinctSheets === 1 && probe.allSame,
  'distinct=' + probe.distinctSheets)
ok('shadow 内没有注入 <style> 副本', probe.styleTagsInShadow === 0)

// 3. 特批橙边只作用于 04 板
await page.click('#audit')
const ORANGE = 'rgb(187, 86, 31)'
const colorsAll = await page.$$eval('#boards article', els =>
  els.map(e => ({ label: e.shadowRoot.querySelector('strong').textContent,
    color: getComputedStyle(e.shadowRoot.querySelector('.card')).borderColor })))
const orangeBoards = colorsAll.filter(c => c.color === ORANGE).map(c => c.label)
ok('开启特批后只有 04 板是橙边', JSON.stringify(orangeBoards) === JSON.stringify(['烧成 04']),
  orangeBoards.join(','))
ok('其余 15 张板保持默认边框', colorsAll.filter(c => c.color !== ORANGE).length === 15)

// 4. 抽审视图：只显示 04/08/12/16，且 04 橙边保留
await page.click('#marked')
const narrowLabels = await labels()
ok('抽审视图只显示 04/08/12/16',
  JSON.stringify(narrowLabels) === JSON.stringify(['烧成 04', '烧成 08', '烧成 12', '烧成 16']),
  narrowLabels.join(','))
ok('抽审视图下 04 板仍是橙边', (await cardColor(4)) === ORANGE, await cardColor(4))
ok('抽审视图下 08 板不是橙边', (await cardColor(8)) !== ORANGE, await cardColor(8))
ok('状态行显示 4 张板', (await page.textContent('#state')).includes('4 张板'))

// 5. 抽审 + 夜班配色叠加后，特批仍只属于 04，配色作用于所有显示的板
await page.click('#dusk')
ok('夜班抽审下 04 板仍是橙边', (await cardColor(4)) === ORANGE)
const nightBg = await page.evaluate(() => {
  const el = [...document.querySelectorAll('#boards article')]
    .find(e => e.shadowRoot.querySelector('strong').textContent === '烧成 08')
  return getComputedStyle(el.shadowRoot.querySelector('.card')).backgroundColor
})
ok('夜班配色作用于所有板（纸面变深色）', nightBg === 'rgb(40, 62, 70)', nightBg)
const ink = await page.evaluate(() => {
  const el = [...document.querySelectorAll('#boards article')]
    .find(e => e.shadowRoot.querySelector('strong').textContent === '烧成 08')
  return getComputedStyle(el.shadowRoot.querySelector('.card')).color
})
ok('夜班文字色变浅', ink === 'rgb(255, 255, 255)', ink)

// 6. 日夜配色作用于全部 16 张板（先回到 全部板 + 日班）
await page.click('#all')
await page.click('#dusk')
ok('回到全部板视图', (await labels()).length === 16)
const dayBgs = await page.$$eval('#boards article', els =>
  [...new Set(els.map(e => getComputedStyle(e.shadowRoot.querySelector('.card')).backgroundColor))])
ok('日班下 16 张板纸面统一为白色', dayBgs.length === 1 && dayBgs.includes('rgb(255, 255, 255)'),
  dayBgs.join('|'))

// 7. 注记独立、筛选后保留、清空也记住
await setNote(3, '03 板温偏高')
await setNote(4, '04 特批放行')
await page.click('#marked') // 03 被筛掉，04 仍在
ok('抽审视图中 04 注记保留', (await inputValue(4)) === '04 特批放行', await inputValue(4))
await page.click('#all')
ok('筛掉再显示，03 注记原文保留', (await inputValue(3)) === '03 板温偏高', await inputValue(3))
ok('04 注记依旧保留', (await inputValue(4)) === '04 特批放行')
// 清空 03
await setNote(3, '')
await page.click('#marked'); await page.click('#all')
ok('清空注记后往返视图仍为空', (await inputValue(3)) === '', JSON.stringify(await inputValue(3)))

// 8. 压力往返：多轮配色 + 抽审切换后，样式表仍只有 1 份
for (let n = 0; n < 5; n++) {
  await page.click('#dusk'); await page.click('#marked')
  await page.click('#all'); await page.click('#dusk')
}
probe = await sheetProbe()
ok('10 轮切换后仍是 16 张板', probe.hosts === 16)
ok('10 轮切换后基础排版样式表仍只有 1 份对象', probe.distinctSheets === 1 && probe.allSame,
  'distinct=' + probe.distinctSheets)
ok('10 轮切换后 shadow 内仍无 <style> 副本', probe.styleTagsInShadow === 0)

// 9. 关闭特批后 04 恢复默认边框
await page.click('#audit')
ok('关闭特批后 04 板恢复默认边框', (await cardColor(4)) === 'rgb(117, 140, 139)', await cardColor(4))

await browser.close()
console.log(fails.length ? '\n' + fails.length + ' 项失败' : '\n全部通过')
process.exit(fails.length ? 1 : 0)
