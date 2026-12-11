import { chromium } from '/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright/index.mjs'

// 特殊字符：HTML 注入字符串必须被转义；中文/制表符在纯文本中原样保留
const BASE = process.env.BASE
let fail = 0
const ok = (name, cond, extra = '') => { console.log((cond ? 'PASS ' : 'FAIL ') + name, extra); if (!cond) fail++ }

const browser = await chromium.launch()
const context = await browser.newContext()
await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE })
await context.addInitScript(() => {
  window.__readClipboard = async () => {
    for (let attempt = 0; attempt < 12; attempt++) {
      try {
        const items = await navigator.clipboard.read()
        const item = items[0]
        if (!item || item.types.length === 0) { await new Promise(r => setTimeout(r, 80)); continue }
        const out = { types: [...item.types] }
        for (const t of item.types) out[t] = await (await item.getType(t)).text()
        return out
      } catch { await new Promise(r => setTimeout(r, 80)) }
    }
    throw new Error('clipboard read failed')
  }
})
const page = await context.newPage()
await page.goto(BASE + '/?small')
await page.waitForSelector('#mix')

const evil = '<img src=x onerror=alert(1)>'
await page.locator('td[data-r="0"][data-c="0"] input').fill(evil)
await page.locator('td[data-r="0"][data-c="1"] input').fill('白料')
await page.locator('td[data-r="0"][data-c="0"]').click()
await page.locator('td[data-r="0"][data-c="1"]').click()
await page.locator('#copy').click()
const clip = await page.evaluate(() => window.__readClipboard())

ok('纯文本原样保留尖括号', clip['text/plain'] === evil + '\t白料', clip['text/plain'])
ok('HTML 转义尖括号', clip['text/html'].includes('&lt;img src=x onerror=alert(1)&gt;'), clip['text/html'])
ok('HTML 不含可执行标签', !clip['text/html'].includes('<img'), clip['text/html'])
ok('HTML 中文未转义', clip['text/html'].includes('白料'), clip['text/html'])

// 把 text/html 放进 contenteditable，确认不产生 img 子节点
const parsed = await page.evaluate(html => {
  const div = document.createElement('div')
  div.contentEditable = 'true'
  div.innerHTML = html
  return { imgs: div.querySelectorAll('img').length, tds: div.querySelectorAll('td').length, text: div.textContent }
}, clip['text/html'])
ok('粘贴后无 img 节点', parsed.imgs === 0)
ok('粘贴后 2 格', parsed.tds === 2)
ok('粘贴文本完整', parsed.text.includes(evil) && parsed.text.includes('白料'))

await browser.close()
process.exit(fail ? 1 : 0)
