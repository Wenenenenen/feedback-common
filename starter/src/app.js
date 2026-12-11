const by = id => document.getElementById(id)
const a = by('original'), b = by('translation')
let revision = 1

function documentOf(side) {
  return Array.from({ length: 48 }, (_, i) => {
    if (side && revision === 2 && i % 6 === 0) return ''
    const words = side ? '此处采用分句譯释。' : '旧刻依行记。'
    return '<p data-line="' + (i + 1) + '" style="margin:0;padding:5px 8px;height:' + (side ? 36 + (i % 4) * 11 : 32 + (i % 3) * 5) + 'px;border-bottom:1px solid #b5c8c8">' + (i + 1) + ' · ' + words.repeat(side ? 2 + i % 4 : 2) + '</p>'
  }).join('')
}

// 视口顶部露出的段：底边尚在视口顶边之下的第一个子元素
function leading(pane) {
  const top = pane.getBoundingClientRect().top
  return Number([...pane.children].find(row => row.getBoundingClientRect().bottom > top)?.dataset.line)
}

// 目标栏缺号时：取最接近的较小号；没有较小号才取首个较大号
function matchRow(pane, line) {
  let fallback = null
  for (const row of pane.children) {
    const n = Number(row.dataset.line)
    if (n === line) return row
    if (n < line) fallback = row // 按段号升序，最后一个较小号即最接近的较小号
    else if (!fallback) return row // 一路偏大且未见过较小号：首个较大号
  }
  return fallback
}

function status() {
  by('state').textContent = '修订 ' + revision + ' · 原稿 ' + leading(a) + ' · 译稿 ' + leading(b)
}

a.innerHTML = documentOf(0)
b.innerHTML = documentOf(1)

// 一次独立滚动停稳（SETTLE_MS 内无新滚动事件）后，最多向另一栏写一次；
// guard 标记的是程序式滚动产生的事件，手动栏永远不会被回写。
const SETTLE_MS = 120
const GUARD_MS = 100
const guard = new Set()
let timers = new WeakMap()

function alignTo(from, to) {
  const row = matchRow(to, leading(from))
  if (!row) return
  const top = row.offsetTop - to.firstElementChild.offsetTop
  guard.add(to)
  to.scrollTop = top // 卷尾不足时浏览器自动夹到最大可滚动位置
  setTimeout(() => guard.delete(to), GUARD_MS)
}

function onScroll(from, to) {
  if (guard.has(from)) return // 本栏是被程序带动的，不联动、不回写
  if (!by('linked').checked) {
    status()
    return
  }
  clearTimeout(timers.get(from))
  timers.set(from, setTimeout(() => {
    alignTo(from, to)
    status()
  }, SETTLE_MS))
}

a.onscroll = () => onScroll(a, b)
b.onscroll = () => onScroll(b, a)

by('alternate').onclick = () => {
  revision = revision === 1 ? 2 : 1
  if (by('linked').checked) {
    // 联动开启：换稿不丢位置，仍以原稿当前段号为准重新锚定译稿
    const line = leading(a)
    b.innerHTML = documentOf(1)
    const row = matchRow(b, line)
    if (row) {
      const top = row.offsetTop - b.firstElementChild.offsetTop
      guard.add(b)
      b.scrollTop = top
      setTimeout(() => guard.delete(b), GUARD_MS)
    }
  } else {
    b.innerHTML = documentOf(1)
    b.scrollTop = 0 // 联动关闭：两栏各自翻阅，互不干涉
  }
  status()
}

status()
