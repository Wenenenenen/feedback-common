import { chromium } from '/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright/index.mjs'

const BASE = process.env.BASE || 'http://localhost:4188'
let pass = 0, fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS', name) }
  else { fail++; console.log('FAIL', name, extra) }
}
const eq = (name, got, want) => ok(name, got === want, `\n  got:  ${JSON.stringify(got)}\n  want: ${JSON.stringify(want)}`)

const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1100, height: 700 } })
await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE })
// 页面侧统一读取：一次 read 内立即读完所有类型；Chromium 在剪贴板被重写后
// 旧 ClipboardItem.getType 会抛 InvalidStateError，故整体重试
await context.addInitScript(() => {
  window.__readClipboard = async () => {
    let lastErr
    for (let attempt = 0; attempt < 12; attempt++) {
      try {
        const items = await navigator.clipboard.read()
        const item = items[0]
        // headless Chromium 首次写入后可能短暂返回空 ClipboardItem，视为未就绪并重试
        if (!item || item.types.length === 0) { lastErr = new Error('empty clipboard item'); await new Promise(r => setTimeout(r, 80)); continue }
        const out = { types: [...item.types] }
        for (const t of item.types) out[t] = await (await item.getType(t)).text()
        out.htmlBytes = new Blob([out['text/html'] ?? ''], { type: 'text/html' }).size
        return out
      } catch (e) {
        lastErr = e
        await new Promise(r => setTimeout(r, 80))
      }
    }
    throw lastErr
  }
})
const page = await context.newPage()
page.on('pageerror', e => { fail++; console.log('FAIL pageerror:', e.message) })

async function readClipboard() {
  return await page.evaluate(() => window.__readClipboard())
}

async function clickCell(r, c) {
  await page.locator(`td[data-r="${r}"][data-c="${c}"]`).click()
}

async function copy() {
  await page.locator('#copy').click()
}

async function setValue(r, c, v) {
  await page.locator(`td[data-r="${r}"][data-c="${c}"] input`).fill(String(v))
}

// ---------- 40 行整表页面 ----------
await page.goto(BASE + '/')
await page.waitForSelector('#mix')
eq('40 行数据行', await page.locator('#mix tr').count(), 41)
eq('每行 6 种颜色', await page.locator('#mix tr:nth-child(2) td').count(), 6)

// 编辑一些值：0、9999、空白、普通值
await setValue(1, 1, '0')
await setValue(1, 2, '9999')
await setValue(2, 1, '')          // 空白格
await setValue(2, 2, '123')

// 场景 A：正向选角 (1,1)->(2,2)
await clickCell(1, 1)
await clickCell(2, 2)
await copy()
const forward = await readClipboard()

// 场景 B：反向选角 (2,2)->(1,1)
await clickCell(2, 2)
await clickCell(1, 1)
await copy()
const reverse = await readClipboard()

eq('两种选角顺序纯文本一致', reverse['text/plain'], forward['text/plain'])
eq('两种选角顺序 HTML 一致', reverse['text/html'], forward['text/html'])

// 期望矩阵：从上到下、从左到右；空白保留自己的位置
const expectedText = '0\t9999\n\t123'
eq('纯文本：制表符分列、换行分行、空白占位', forward['text/plain'], expectedText)

// HTML 只含所选 2x2，且可成表
const htmlInfo = await page.evaluate(html => {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  return {
    tables: doc.querySelectorAll('table').length,
    rows: doc.querySelectorAll('tr').length,
    cells: doc.querySelectorAll('td').length,
    cellTexts: [...doc.querySelectorAll('td')].map(td => td.textContent),
    hasHeader: doc.querySelectorAll('th').length,
  }
}, forward['text/html'])
eq('HTML 含 1 个表', htmlInfo.tables, 1)
eq('HTML 恰好 2 行', htmlInfo.rows, 2)
eq('HTML 恰好 4 格', htmlInfo.cells, 4)
eq('HTML 格值顺序正确', JSON.stringify(htmlInfo.cellTexts), JSON.stringify(['0', '9999', '', '123']))
eq('HTML 不含表头', htmlInfo.hasHeader, 0)
ok('HTML 不含选区外的行（仅 2 个 tr）', !htmlInfo.rows || htmlInfo.rows === 2)
ok('2x2 带格式正文 ≤ 512 字节', forward.htmlBytes <= 512, `实际 ${forward.htmlBytes} 字节`)
console.log('  (HTML 正文实际字节数:', forward.htmlBytes, ')')

// 实际粘贴：纯文本目标（合成 paste 事件，headless 下 execCommand 不可用）
const plainPaste = await page.evaluate(async expected => {
  const dt = new DataTransfer()
  const clip = await window.__readClipboard()
  for (const t of clip.types) dt.setData(t, clip[t])
  const ta = document.createElement('textarea')
  document.body.appendChild(ta)
  ta.focus()
  ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
  // textarea 对粘贴事件默认不自动插入，直接取 text/plain 模拟纯文本目标行为
  return dt.getData('text/plain')
}, expectedText)
eq('纯文本目标粘贴得到制表符文本', plainPaste, expectedText)

// 实际粘贴：富文本目标，应成表且只含所选格
// 合成事件 isTrusted=false 不会触发浏览器默认插入，用监听读取 text/html 模拟编辑器粘贴处理
const richPaste = await page.evaluate(async () => {
  const div = document.createElement('div')
  div.contentEditable = 'true'
  document.body.appendChild(div)
  div.focus()
  div.addEventListener('paste', e => {
    e.preventDefault()
    div.innerHTML = e.clipboardData.getData('text/html')
  }, { once: true })
  const dt = new DataTransfer()
  const clip = await window.__readClipboard()
  for (const t of clip.types) dt.setData(t, clip[t])
  div.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
  await new Promise(r => setTimeout(r, 50))
  return {
    tables: div.querySelectorAll('table').length,
    rows: div.querySelectorAll('tr').length,
    cells: div.querySelectorAll('td').length,
    texts: [...div.querySelectorAll('td')].map(td => td.textContent),
  }
})
eq('富文本目标粘贴成表', richPaste.tables, 1)
eq('富文本表 2 行', richPaste.rows, 2)
eq('富文本表 4 格', richPaste.cells, 4)
eq('富文本表格值正确', JSON.stringify(richPaste.texts), JSON.stringify(['0', '9999', '', '123']))

// 反向选角的高亮矩形与正向一致
const highlighted = await page.evaluate(() =>
  [...document.querySelectorAll('#mix td')].filter(d => d.style.background).map(d => d.dataset.r + ',' + d.dataset.c)
)
const expectedCells = []
for (let r = 1; r <= 2; r++) for (let c = 1; c <= 2; c++) expectedCells.push(r + ',' + c)
eq('反向选角高亮同一矩形', JSON.stringify(highlighted.sort()), JSON.stringify(expectedCells.sort()))

// 滚到屏外选另一角：首角在顶部，滚动到底部选末行
await clickCell(0, 0)
await page.evaluate(() => document.querySelector('#mix').parentElement.scrollTo(0, 99999))
// isVisible() 对滚出容器的元素仍为 true，用矩形相交判断是否真的在视口内
const offscreenInView = await page.evaluate(() => {
  const td = document.querySelector('td[data-r="0"][data-c="0"]')
  const box = td.getBoundingClientRect()
  const wrap = td.closest('div').getBoundingClientRect()
  return box.bottom > wrap.top && box.top < wrap.bottom
})
ok('首角已滚出视口', !offscreenInView)
await clickCell(39, 5) // Playwright 点击时会自动滚入，模拟人工滚动后点选
await copy()
const big = await readClipboard()
const bigLines = big['text/plain'].split('\n')
eq('跨屏选区 40 行', bigLines.length, 40)
eq('跨屏选区每行 6 列', bigLines[0].split('\t').length, 6)
eq('跨屏选区左上角取首角格值', bigLines[0].split('\t')[0], '10')
const bigHtml = await page.evaluate(html => {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  return { rows: doc.querySelectorAll('tr').length, cells: doc.querySelectorAll('td').length }
}, big['text/html'])
eq('跨屏 HTML 40 行', bigHtml.rows, 40)
eq('跨屏 HTML 240 格', bigHtml.cells, 240)

// 单列、单行退化矩形
await clickCell(5, 2)
await clickCell(2, 2) // 反向
await copy()
const col = await readClipboard()
eq('单列选区 4 行', col['text/plain'].split('\n').length, 4)
ok('单列选区无制表符', !col['text/plain'].includes('\t'))
ok('单列 HTML 每行 1 格', await page.evaluate(html =>
  new DOMParser().parseFromString(html, 'text/html').querySelectorAll('tr:first-child td').length === 1, col['text/html']))

// ---------- ?small 6 行页面 ----------
await page.goto(BASE + '/?small')
await page.waitForSelector('#mix')
eq('small 模式 6 行', await page.locator('#mix tr').count(), 7)
await clickCell(0, 5)
await clickCell(0, 0) // 同行反向
await copy()
const row = await readClipboard()
eq('单行选区无换行、6 列制表符', row['text/plain'].includes('\n'), false)
eq('单行选区 6 列', row['text/plain'].split('\t').length, 6)

// 未选两角时复制不应报错/不应写剪贴板（按钮直接 return）
await page.goto(BASE + '/?small')
await clickCell(0, 0)
const before = await readClipboard().catch(() => null)
await page.locator('#copy').click()
const after = await readClipboard().catch(() => null)
ok('只选一个角时复制为 no-op', JSON.stringify(before) === JSON.stringify(after))

await browser.close()
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
