const by = id => document.getElementById(id)

// 六片搪瓷样：颜色由片号唯一决定，亮度按片号单独记录。
const samples = [
  [.95, .38, .28],
  [.2, .7, .46],
  [.28, .52, .86],
  [.89, .68, .25],
  [.61, .25, .61],
  [.23, .66, .67],
]
const DEFAULT_LEVEL = 70
const MIN_LEVEL = 20
const MAX_LEVEL = 100

// 亮度与画布、上下文都无关：换主样、撤参照、重建上下文时都按片号取值。
const levels = new Map()
const levelOf = index => levels.has(index) ? levels.get(index) : DEFAULT_LEVEL
function setLevel(index, value) {
  const level = Math.min(MAX_LEVEL, Math.max(MIN_LEVEL, Math.round(Number(value))))
  levels.set(index, level)
  return level
}
const colorAt = (index, level = levelOf(index)) => samples[index].map(v => v * level / 100)
const rgbOf = (index, level) => 'rgb(' + colorAt(index, level).map(v => Math.round(v * 255)).join(',') + ')'

const mainSelect = by('main-sample')
const referenceSelect = by('reference')
const light = by('light')
const lightValue = by('light-value')
const state = by('state')

const labels = samples.map((_, index) => '片 ' + (index + 1))
const options = samples.map((_, index) => '<option value="' + index + '">' + labels[index] + '</option>').join('')
mainSelect.innerHTML = options
referenceSelect.innerHTML = '<option value="">无参照</option>' + options

// 整个页面只有左右两个作图位置，各申请一块画布、一个 WebGL 上下文；
// 登记册只用样式色块表示六片，不额外占用绘图资源。
const surfaces = {
  main: createSurface(by('main-canvas')),
  reference: createSurface(by('reference-canvas')),
}

function createSurface(canvas) {
  const gl = canvas.getContext('webgl', {preserveDrawingBuffer: true, antialias: false, alpha: false})
  if (gl) {
    // 浏览器回收上下文时允许恢复；恢复事件到达后按当前选择与亮度重画。
    canvas.addEventListener('webglcontextlost', event => event.preventDefault())
    canvas.addEventListener('webglcontextrestored', paint)
    return {canvas, gl}
  }
  return {canvas, gl: null, ctx2d: canvas.getContext('2d')}
}

function paintSurface(surface, index) {
  if (index === null) {
    if (surface.gl) {
      if (surface.gl.isContextLost()) return
      surface.gl.clearColor(.9, .93, .93, 1)
      surface.gl.clear(surface.gl.COLOR_BUFFER_BIT)
    } else if (surface.ctx2d) {
      surface.ctx2d.fillStyle = '#e6eded'
      surface.ctx2d.fillRect(0, 0, surface.canvas.width, surface.canvas.height)
    }
    return
  }
  const [r, g, b] = colorAt(index)
  if (surface.gl) {
    if (surface.gl.isContextLost()) return
    surface.gl.clearColor(r, g, b, 1)
    surface.gl.clear(surface.gl.COLOR_BUFFER_BIT)
  } else if (surface.ctx2d) {
    surface.ctx2d.fillStyle = rgbOf(index)
    surface.ctx2d.fillRect(0, 0, surface.canvas.width, surface.canvas.height)
  }
}

function selection() {
  const referenceValue = referenceSelect.value
  return {
    main: Number(mainSelect.value),
    reference: referenceValue === '' ? null : Number(referenceValue),
  }
}

function paint() {
  const {main, reference} = selection()
  paintSurface(surfaces.main, main)
  paintSurface(surfaces.reference, reference)
}

// 登记册按片号生成：编号、色块、亮度都读同一份记录。
const chips = samples.map((_, index) => {
  const chip = document.createElement('button')
  chip.type = 'button'
  chip.className = 'chip'
  chip.dataset.sample = String(index)
  const num = document.createElement('span')
  num.className = 'num'
  num.textContent = labels[index]
  const block = document.createElement('span')
  block.className = 'block'
  const level = document.createElement('span')
  level.className = 'level'
  chip.append(num, block, level)
  chip.addEventListener('click', () => {
    mainSelect.value = String(index)
    render()
  })
  by('roster').append(chip)
  return {chip, block, level, index}
})

function renderRoster({main, reference}) {
  for (const item of chips) {
    const {chip, block, level, index} = item
    const value = levelOf(index)
    block.style.background = rgbOf(index)
    level.textContent = String(value)
    chip.setAttribute('aria-label', labels[index] + '，亮度 ' + value + '，设为主样')
    chip.setAttribute('aria-current', String(index === main))
    chip.classList.toggle('is-reference', index === reference)
  }
}

function render() {
  const current = selection()
  const mainLevel = levelOf(current.main)

  paint()

  light.value = String(mainLevel)
  lightValue.textContent = String(mainLevel)
  by('main-label').textContent = labels[current.main]
  by('reference-label').textContent = current.reference === null ? '无参照' : labels[current.reference]
  state.textContent = '主样 ' + (current.main + 1)
    + ' · 参照 ' + (current.reference === null ? '无' : current.reference + 1)
    + ' · 主样亮度 ' + mainLevel
  renderRoster(current)
}

mainSelect.addEventListener('change', render)
referenceSelect.addEventListener('change', render)
const applyLight = () => {
  setLevel(Number(mainSelect.value), Number(light.value))
  render()
}
light.addEventListener('input', applyLight)
light.addEventListener('change', applyLight)
// 标签切回、页面重新显示时补画一次，画面与状态始终一致。
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) paint()
})

render()
