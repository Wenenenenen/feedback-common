// 主线程：只负责输入校验、消息收发与 DOM 更新。
// 数据装载、筛选、排序、CSV 生成全部在 Worker 中完成，避免长任务阻塞交互。

const $ = id => document.getElementById(id)

const runBtn = $('run')
const cancelBtn = $('cancel')
const noteBtn = $('note')
const limitInput = $('limit')
const stateEl = $('state')
const noteEl = $('noted')
const downloadEl = $('download')

const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' })

let reqSeq = 0 // 生成代际，单调递增
let activeReqId = 0 // 当前未完成的一代；0 表示空闲
let currentUrl = null // 当前下载入口对应的 ObjectURL
let noteCount = 0

function setDownload(blob, limit, count) {
  if (currentUrl) URL.revokeObjectURL(currentUrl)
  currentUrl = URL.createObjectURL(blob)
  downloadEl.href = currentUrl
  downloadEl.textContent = '下载清单（' + limit + ' 公斤 · ' + count + ' 行）'
  downloadEl.hidden = false
}function clearDownload() {
  downloadEl.hidden = true
  downloadEl.removeAttribute('href')
  if (currentUrl) {
    URL.revokeObjectURL(currentUrl)
    currentUrl = null
  }
}

function readLimit() {
  if (limitInput.value === '' || !Number.isInteger(Number(limitInput.value))) return null
  const value = Number(limitInput.value)
  return value >= 0 && value <= 100 ? value : null
}

worker.onmessage = event => {
  const msg = event.data
  if (msg.type === 'ready') {
    stateEl.textContent = '待生成（已装载 ' + msg.total.toLocaleString('zh-CN') + ' 件物资）'
    runBtn.disabled = false
    return
  }
  // 只接受当前一代的消息；已取消或被新一代取代的结果一律丢弃，下载入口不会重新出现
  if (msg.reqId !== activeReqId) return

  if (msg.type === 'result') {
    activeReqId = 0
    setDownload(msg.blob, msg.limit, msg.count)
    stateEl.textContent = msg.limit + ' 公斤以内 · ' + msg.count + ' 行'
  } else if (msg.type === 'canceled') {
    activeReqId = 0
    stateEl.textContent = '已取消'
  }
}

worker.onerror = () => {
  activeReqId = 0
  runBtn.disabled = false
  stateEl.textContent = '生成失败，请重试'
}

runBtn.disabled = true // Worker 完成数据装载前不可生成
worker.postMessage({ type: 'init', small: location.search === '?small' })

runBtn.onclick = () => {
  const limit = readLimit()
  if (limit === null) {
    clearDownload()
    stateEl.textContent = '门槛须为 0 到 100 的整数公斤'
    return
  }
  // 取代上一代（无论它是否仍在运行），旧一代返回时会被代际检查丢弃
  if (activeReqId) worker.postMessage({ type: 'cancel', reqId: activeReqId })
  activeReqId = ++reqSeq
  clearDownload()
  stateEl.textContent = '正在生成（' + limit + ' 公斤）…'
  worker.postMessage({ type: 'generate', reqId: activeReqId, limit })
}

cancelBtn.onclick = () => {
  if (!activeReqId) return // 空闲时取消是无操作
  const reqId = activeReqId
  activeReqId = 0 // 进行中的一代立即失效，其结果/取消回报到达时按代际丢弃
  worker.postMessage({ type: 'cancel', reqId })
  clearDownload()
  stateEl.textContent = '已取消'
}

// 生成期间随时可记录交班时刻，不依赖 Worker 状态
noteBtn.onclick = () => {
  noteCount += 1
  noteEl.textContent = '交班记号 ' + noteCount
}

// 验证钩子：把下载 Blob 送回 Worker 解析，结论对象经此回传。
// 真实用户不触发；保证自动化校验不在主线程解码大文本。
window.__inspectCsv = (blob, limit) =>
  new Promise(resolve => {
    const token = Math.random().toString(36).slice(2)
    const onMsg = event => {
      if (event.data.type === 'inspected' && event.data.token === token) {
        worker.removeEventListener('message', onMsg)
        resolve(event.data)
      }
    }
    worker.addEventListener('message', onMsg)
    worker.postMessage({ type: 'inspect', token, blob, limit })
  })
