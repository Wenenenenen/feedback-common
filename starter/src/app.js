const by = id => document.getElementById(id)
const halls = {
  north: {name: '玄武厅', samples: 8},
  south: {name: '砂岩厅', samples: 4},
}
const names = Object.fromEntries(Object.entries(halls).map(([key, hall]) => [key, hall.name]))

const normalize = path => path.replace(/\/+$/, '')
let hall = normalize(location.pathname) === '/south' ? 'south' : 'north'
let expanded = false
let generation = 0

const image = src => new Promise((ok, fail) => {
  const item = new Image
  item.onload = () => ok(item)
  item.onerror = fail
  item.src = src
})

// 样本图按展厅缓存，展开过才请求；同一展厅的进行中请求只发一次。
const sampleCache = new Map()
const sampleRequests = new Map()
function loadSamples(key) {
  if (sampleCache.has(key)) return Promise.resolve(sampleCache.get(key))
  if (sampleRequests.has(key)) return sampleRequests.get(key)
  const wait = key === 'north' ? 260 : 50
  const request = Promise.allSettled(
    Array.from({length: halls[key].samples}, (_, i) => image('/' + key + '-' + i + '.png?wait=' + wait))
  ).then(results => {
    const photos = results.filter(result => result.status === 'fulfilled').map(result => result.value)
    sampleCache.set(key, photos)
    sampleRequests.delete(key)
    return photos
  }, error => {
    sampleRequests.delete(key)
    throw error
  })
  sampleRequests.set(key, request)
  return request
}

function render() {
  by('details').textContent = expanded ? '收起样本图' : '展开样本图'
  const strips = by('strips')
  const key = hall
  if (!expanded) {
    strips.replaceChildren()
    return
  }
  if (sampleCache.has(key)) {
    strips.replaceChildren(...sampleCache.get(key))
    return
  }
  strips.replaceChildren()
  loadSamples(key).then(() => {
    // 加载期间可能已收起样本区或换了展厅，只有仍属当前展厅且仍展开时才显示。
    if (hall === key && expanded) render()
  })
}

function open(next) {
  hall = next
  const gen = ++generation
  history.replaceState(null, '', '/' + next)
  by('state').textContent = names[next] + ' · 读取主图'
  by('hero').alt = names[next] + '主展图'
  by('hero').removeAttribute('src')

  // 主图先请求，不等待样本图；换厅后旧展厅的迟到响应按代号丢弃。
  const heroRequest = image('/' + next + '.png')
  render()
  heroRequest.then(hero => {
    if (gen !== generation) return
    by('hero').src = hero.src
    by('hero').alt = names[next] + '主展图'
    by('state').textContent = names[next] + ' · 主图可见'
  }, () => {
    if (gen !== generation) return
    by('state').textContent = names[next] + ' · 主图读取失败'
  })
}

for (const key of Object.keys(halls)) by(key).onclick = () => open(key)
by('details').onclick = () => { expanded = !expanded; render() }

open(hall)
