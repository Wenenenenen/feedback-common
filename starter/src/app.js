const by = id => document.getElementById(id)

const MAX_FILES = 8
const MAX_ACTIVE = 2

const rows = []
const queue = []
let active = 0

function newId() {
  let id
  do {
    id = (crypto.randomUUID?.() ?? (Math.random().toString(16) + Date.now().toString(16))).slice(0, 8)
  } while (rows.some(row => row.id === id))
  return id
}

function render(notice) {
  by('rows').replaceChildren(...rows.map(row => {
    const section = document.createElement('section')
    section.dataset.state = row.state
    section.dataset.id = row.id

    const text = document.createTextNode(
      row.id + ' · ' + row.file.name + ' · ' + row.file.size + ' 字节 · ' + row.state + ' '
    )

    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.textContent = '撤销 ' + row.id
    cancel.setAttribute('aria-label', '撤销 ' + row.id)
    cancel.onclick = () => cancelRow(row)

    section.append(text, cancel)
    return section
  }))

  const signed = rows.filter(row => row.state === '已签收').length
  by('state').textContent = '签收 ' + signed + ' 项'

  if (notice !== undefined) by('notice').textContent = notice
  else if (rows.length === 0) by('notice').textContent = '未选择取样文件'
  else if (rows.length >= MAX_FILES) by('notice').textContent = '本页已有 ' + MAX_FILES + ' 件，达到上限'
  else by('notice').textContent = '已载入 ' + rows.length + ' / ' + MAX_FILES + ' 件'
}

function pump() {
  while (active < MAX_ACTIVE && queue.length > 0) {
    const row = queue.shift()
    row.queued = false
    if (row.state !== '待送验' && row.state !== '待重试') continue
    active += 1
    void send(row)
  }
}

function enqueue(row) {
  if (row.queued) return
  if (row.state !== '待送验' && row.state !== '待重试') return
  row.queued = true
  queue.push(row)
  pump()
}

function cancelRow(row) {
  if (row.state === '已签收' || row.state === '已撤销') return

  const index = queue.indexOf(row)
  if (index !== -1) queue.splice(index, 1)
  row.queued = false

  // Invalidate any attempt that is still on the wire: its slot stays taken
  // until the response settles, and a reply that arrives afterwards is ignored.
  row.attempt += 1
  row.state = '已撤销'

  render()
  pump()
}

async function send(row) {
  const attempt = row.attempt + 1
  row.attempt = attempt
  row.state = '送验中'

  let ok = false
  render()

  try {
    const res = await fetch(
      '/receive?id=' + encodeURIComponent(row.id) + '&fault=' + (row.fault ? 1 : 0),
      {method: 'POST', body: row.file}
    )
    ok = res.ok
  } catch {
    ok = false
  } finally {
    active -= 1

    if (row.attempt === attempt && row.state === '送验中') {
      row.state = ok ? '已签收' : '待重试'
    }

    render()
    pump()
  }
}

by('files').onchange = () => {
  const picked = Array.from(by('files').files)
  const room = Math.max(0, MAX_FILES - rows.length)
  const accepted = picked.slice(0, room)

  for (const file of accepted) {
    rows.push({
      id: newId(),
      file,
      state: '待送验',
      fault: rows.length === 0,
      queued: false,
      attempt: 0
    })
  }

  const skipped = picked.length - accepted.length
  by('files').value = ''
  render(skipped > 0 ? '同一页最多 ' + MAX_FILES + ' 件文件，已忽略超出上限的 ' + skipped + ' 件' : undefined)
}

by('send').onclick = () => {
  for (const row of rows) {
    if (row.state === '待送验') enqueue(row)
  }
}

by('retry').onclick = () => {
  for (const row of rows) {
    if (row.state === '待重试') enqueue(row)
  }
}

render()
