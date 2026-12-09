// 地图字版避让校样
//
// 设计要点（对应题面与验收口径）：
// 1. 360 个字框尺寸固定（60x28），位置只用模型坐标 pos[j]（与 CSS left/top 同源），
//    挪动时直接更新坐标与内联样式，不再对整版调用 getBoundingClientRect ——
//    一次挪动的浏览器几何读取为 0，远低于 12 次上限。
// 2. 重叠判定使用严格不等号：两轴重叠长度都 > 0 才算正面积重叠；
//    刚好贴边（某一轴重叠长度 === 0）可以通过，不标红。
// 3. 维护全量“重叠对”集合。挪动地名 k 时只删除/重算与 k 有关的对，
//    其余字框之间的重叠关系原样保留；红框集合由全部重叠对派生，
//    因此一次挪动后，第三框、远端既有重叠的标记不会丢失。
// 4. 每一对正面积重叠的双方都会被标记（内联底色 + collision 类 + data-collision）。

const MAX_N = 360;
const BOX_W = 60; // 与 src/index.html 生成字框时的 width 一致（border-box，无边框无内边距）
const BOX_H = 28; // 与 height 一致
const PITCH_X = 64; // 初始网格横向间距（字框宽 60，留 4px 间隙）
const PITCH_Y = 32; // 初始网格纵向间距（字框高 28，留 4px 间隙）
const COLOR_COLLISION = '#dd9595';
const COLOR_CLEAR = '#dbe8d0';

const $ = (selector) => document.querySelector(selector);
const view = $('#view');
const itemInput = $('#item');
const valueInput = $('#value');

const params = new URLSearchParams(location.search);
const n = Math.min(MAX_N, Math.max(1, Math.trunc(Number(params.get('size')) || MAX_N)));

// 地名编号输入框：1..n，非法值回落到 1（与旧版行为一致）。
const currentId = () =>
  Math.max(1, Math.min(n, Math.trunc(Number(itemInput.value)) || 1));

const report = (text) => {
  $('#status').textContent = String(text);
};

/** @type {HTMLSpanElement[]} 下标 j 对应“地名 j+1” */
let labels = [];
/** @type {{x:number,y:number}[]} 每个字框当前左上角的布局坐标（px） */
let pos = [];
/**
 * 当前所有正面积重叠对，键为 `${a}-${b}` 且 a < b（均为 0-based 下标）。
 * 这是唯一的重叠关系事实源；标记集合始终由它派生。
 * @type {Set<string>}
 */
let overlapPairs = new Set();

const pairKey = (a, b) => (a < b ? `${a}-${b}` : `${b}-${a}`);

// 初始排好的网格：每行 12 个，与旧版公式完全相同，保证起始画面不变。
const initialPosition = (j) => {
  const i = j + 1;
  return { x: ((i - 1) % 12) * PITCH_X, y: Math.floor((i - 1) / 12) * PITCH_Y };
};

// 固定尺寸字框的矩形（模型坐标；相对几何与 getBoundingClientRect 的差值完全一致）。
const boxRect = (j) => ({ x: pos[j].x, y: pos[j].y, w: BOX_W, h: BOX_H });

/**
 * 两个固定尺寸字框是否存在【正面积】重叠。
 * 任一方向只是相切（重叠长度为 0）都返回 false —— 贴边放行。
 */
function hasPositiveOverlap(a, b) {
  const ra = boxRect(a);
  const rb = boxRect(b);
  const overlapX = Math.min(ra.x + ra.w, rb.x + rb.w) - Math.max(ra.x, rb.x);
  const overlapY = Math.min(ra.y + ra.h, rb.y + rb.h) - Math.max(ra.y, rb.y);
  return overlapX > 0 && overlapY > 0;
}

// 全量重算所有重叠对（用于首次排出与“检查重叠”按钮，也是自愈路径）。
function recomputeAllPairs() {
  const next = new Set();
  for (let a = 0; a < n; a++) {
    for (let b = a + 1; b < n; b++) {
      if (hasPositiveOverlap(a, b)) next.add(pairKey(a, b));
    }
  }
  overlapPairs = next;
}

/**
 * 增量更新：字框 k 被挪动后，只丢弃旧集合中与 k 有关的对，
 * 再用新坐标核对 k 与其余所有字框；不涉及 k 的对保持不动，
 * 于是其他重叠关系（含第三框、远端的既有重叠）全部保持准确。
 */
function recomputePairsFor(moved) {
  for (const key of overlapPairs) {
    const [a, b] = key.split('-').map(Number);
    if (a === moved || b === moved) overlapPairs.delete(key);
  }
  for (let j = 0; j < n; j++) {
    if (j === moved) continue;
    if (hasPositiveOverlap(moved, j)) overlapPairs.add(pairKey(moved, j));
  }
}

// 由重叠对集合派生被标记的字框下标：每一对的双方都在集合中。
function collectMarked() {
  const marked = new Set();
  for (const key of overlapPairs) {
    const [a, b] = key.split('-').map(Number);
    marked.add(a);
    marked.add(b);
  }
  return marked;
}

// 把重叠对同步到画面：红底 + collision 类 + data-collision，仅在状态变化时写样式。
function syncMarks() {
  const marked = collectMarked();
  for (let j = 0; j < n; j++) {
    const on = marked.has(j);
    const el = labels[j];
    if (el.dataset.collision === String(on)) continue;
    el.dataset.collision = String(on);
    el.classList.toggle('collision', on);
    el.style.background = on ? COLOR_COLLISION : COLOR_CLEAR;
  }
}

// 排出（或重置）整版：重建 360 个固定尺寸字框，坐标回到标准网格，重叠关系全量核对。
function paint() {
  view.replaceChildren();
  view.style.position = 'relative';
  view.style.height = '420px';

  pos = Array.from({ length: n }, (_, j) => initialPosition(j));
  labels = pos.map((p, j) => {
    const el = document.createElement('span');
    el.textContent = `地名${j + 1}`;
    el.className = 'place';
    el.dataset.collision = 'false';
    // 尺寸固定、坐标来自模型；不读取任何浏览器几何。
    el.style.cssText =
      `position:absolute;width:${BOX_W}px;height:${BOX_H}px;` +
      `background:${COLOR_CLEAR};left:${p.x}px;top:${p.y}px`;
    view.append(el);
    return el;
  });

  recomputeAllPairs();
  syncMarks();
}

// 解析“横纵位移”输入：支持 "4,0"、"4，0"、"4 0" 等写法；缺省/非法分量按 0。
function parseDelta(raw) {
  const parts = String(raw == null ? '' : raw)
    .split(/[,，;；\s]+/)
    .filter((s) => s !== '')
    .map(Number);
  const dx = Number.isFinite(parts[0]) ? parts[0] : 0;
  const dy = Number.isFinite(parts[1]) ? parts[1] : 0;
  return { dx, dy };
}

// 按钮②：按输入的横纵位移挪动当前编号的地名，随后增量刷新重叠提示。
function moveCurrent() {
  const k = currentId() - 1;
  const { dx, dy } = parseDelta(valueInput.value);

  const p = pos[k];
  p.x += dx;
  p.y += dy;
  labels[k].style.left = `${p.x}px`;
  labels[k].style.top = `${p.y}px`;

  recomputePairsFor(k);
  syncMarks();
  report('已核对');
}

// 按钮③：用坐标模型对整版做一次全量重叠核对（不读取几何）。
function checkAll() {
  recomputeAllPairs();
  syncMarks();
  report('已核对');
}

// 只读检查钩子，便于页面内/自动化核对状态；不触发任何几何读取。
window.__mapPlate = Object.freeze({
  size: n,
  box: { width: BOX_W, height: BOX_H },
  position(id1Based) {
    const p = pos[Math.max(1, Math.min(n, id1Based)) - 1];
    return { x: p.x, y: p.y };
  },
  // 返回 1-based 编号对列表，每对都是正面积重叠。
  overlapPairs() {
    return [...overlapPairs].map((key) =>
      key.split('-').map(Number).map((j) => j + 1)
    );
  },
  // 返回所有被标记（参与至少一对正面积重叠）的 1-based 编号。
  markedIds() {
    return [...collectMarked()].map((j) => j + 1).sort((a, b) => a - b);
  },
  // 以编程方式按横纵位移挪动指定地名（与按钮②走同一套增量逻辑）。
  move(id1Based, dx, dy) {
    itemInput.value = String(id1Based);
    valueInput.value = `${dx},${dy}`;
    moveCurrent();
    return { pairs: this.overlapPairs(), marked: this.markedIds() };
  },
});

const actions = [paint, moveCurrent, checkAll];

window.addEventListener('DOMContentLoaded', () => {
  itemInput.max = n;
  $('#scale').textContent = `当前规模 ${n}`;
  performance.setResourceTimingBufferSize(5000);

  // 输入框内回车等价于点击“挪动当前地名”。
  const moveOnEnter = (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      $('#b2').click();
    }
  };
  valueInput.addEventListener('keydown', moveOnEnter);
  itemInput.addEventListener('keydown', moveOnEnter);

  try {
    paint();
    for (let i = 0; i < actions.length; i++) {
      $(`#b${i + 1}`).onclick = async () => {
        document.body.dataset.ready = 'busy';
        try {
          await actions[i]();
          document.body.dataset.ready = 'yes';
        } catch (err) {
          report(err.message);
          document.body.dataset.ready = 'error';
          console.error(err);
        }
      };
    }
    // 处理器全部挂好后再标记就绪，避免轮询 ready 的脚本抢在绑定前点击。
    document.body.dataset.ready = 'yes';
  } catch (err) {
    report(err.message);
    document.body.dataset.ready = 'error';
    console.error(err);
  }
});
