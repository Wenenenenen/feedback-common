// 出库清单生成 Worker：数据装载、筛选、排序、CSV 拼接全部在工作线程完成，
// 主线程只接收最终 Blob，保证生成期间页面始终可交互。

// 用转义书写 U+FEFF，避免源文件被工具链处理时误剥 BOM 字符
const BOM = '﻿'
const HEADER = '箱号,重量,品名\r\n'
// i 为偶数（箱号为奇数）时用带双引号的品名，i 为奇数时用带逗号的品名
const NAME_QUOTED = '保温箱"长型"'
const NAME_COMMA = '牵引环,高山'
const CHUNK = 4000

const yieldToMacroTask = () => new Promise(resolve => setTimeout(resolve, 0))

let total = 0
let kgByIdx = null // Uint8Array，下标 i 对应箱号 i+1
const canceledReqIds = new Set()

function buildData(small) {
  total = small ? 1000 : 180000
  kgByIdx = new Uint8Array(total)
  for (let i = 0; i < total; i++) {
    kgByIdx[i] = (i * 29) % 101
  }
}

// RFC 4180：含逗号、双引号或换行的字段用双引号包裹，内部双引号翻倍
function escapeField(value) {
  const s = String(value)
  return /[",\r\n]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s
}

async function generate(reqId, limit) {
  // 1. 筛选：等于门槛也入单（<=）。分块扫描，每块之间让出事件循环以响应取消
  const ids = []
  for (let start = 0; start < total; start += CHUNK) {
    if (canceledReqIds.has(reqId)) return false
    const end = Math.min(start + CHUNK, total)
    for (let i = start; i < end; i++) {
      if (kgByIdx[i] <= limit) ids.push(i + 1)
    }
    await yieldToMacroTask()
  }
  if (canceledReqIds.has(reqId)) return false

  // 2. 按箱号升序（扫描本身已升序，显式排序保证语义）
  ids.sort((a, b) => a - b)

  // 3. 拼接 CSV，分块生成字符串，逐块检查取消
  const partCount = Math.ceil(ids.length / CHUNK)
  const parts = new Array(partCount)
  for (let c = 0; c < partCount; c++) {
    if (canceledReqIds.has(reqId)) return false
    const start = c * CHUNK
    const end = Math.min(start + CHUNK, ids.length)
    let out = ''
    for (let j = start; j < end; j++) {
      const id = ids[j]
      const i = id - 1
      const name = i % 2 ? NAME_COMMA : NAME_QUOTED
      out += id + ',' + kgByIdx[i] + ',' + escapeField(name) + '\r\n'
    }
    parts[c] = out
    await yieldToMacroTask()
  }
  if (canceledReqIds.has(reqId)) return false

  // BOM 让 Excel 正确识别 UTF-8；Blob 在 Worker 内构造，结构化克隆只传递句柄
  const blob = new Blob([BOM, HEADER, ...parts], {
    type: 'text/csv;charset=utf-8',
  })
  self.postMessage({ type: 'result', reqId, limit, count: ids.length, blob })
  return true
}

self.onmessage = async event => {
  const msg = event.data
  if (msg.type === 'init') {
    buildData(Boolean(msg.small))
    self.postMessage({ type: 'ready', total })
    return
  }
  if (msg.type === 'cancel') {
    canceledReqIds.add(msg.reqId)
    return
  }
  if (msg.type === 'generate') {
    const finished = await generate(msg.reqId, msg.limit)
    if (!finished) self.postMessage({ type: 'canceled', reqId: msg.reqId })
    canceledReqIds.delete(msg.reqId)
    return
  }
  if (msg.type === 'inspect') {
    // 自检：在工作线程内读回 Blob 并完整解析，主线程只收到小型结论对象，
    // 避免测试环境在主线程解码大文本而制造长任务。
    const buf = new Uint8Array(await msg.blob.arrayBuffer())
    const text = new TextDecoder('utf-8').decode(buf)
    const lines = text.split('\r\n')
    // 末尾 CRLF 会产生一个空串
    if (lines[lines.length - 1] === '') lines.pop()
    const header = lines.shift().split(',')
    const rows = lines.map(line => {
      // 本应用只有第三列可能被引号包裹，按 RFC 4180 还原
      const firstComma = line.indexOf(',')
      const secondComma = line.indexOf(',', firstComma + 1)
      const id = Number(line.slice(0, firstComma))
      const kg = Number(line.slice(firstComma + 1, secondComma))
      let name = line.slice(secondComma + 1)
      if (name.startsWith('"') && name.endsWith('"')) {
        name = name.slice(1, -1).replaceAll('""', '"')
      }
      return { id, kg, name }
    })
    let sorted = true
    let prev = 0
    for (const r of rows) {
      if (r.id <= prev) sorted = false
      prev = r.id
    }
    const nameOk = rows.every(
      r => r.name === ((r.id - 1) % 2 ? NAME_COMMA : NAME_QUOTED)
    )
    const weightOk = rows.every(r => r.kg <= msg.limit)
    const hasExact = rows.some(r => r.kg === msg.limit)
    self.postMessage({
      type: 'inspected',
      token: msg.token,
      header,
      count: rows.length,
      sorted,
      nameOk,
      weightOk,
      hasExact,
      bom: buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf,
      crlf: text.includes('\r\n'),
      maxKg: rows.reduce((m, r) => (r.kg > m ? r.kg : m), 0),
    })
  }
}
