// 挂毯纹样配片桌
//
// 业务模型：
//   - 规模 n（地址参数 size，1..144，缺省 144）。编号 1..n 是稳定身份，
//     永远对应网格中同一个槽位；母纹按 (编号-1) % 4 + 1 循环分配，共四种。
//   - 每片拼片有自己的 turn（0/90/180/270）与 removed（是否已取下）状态，
//     互不共享；取下只把该槽位渲染成「保留原编号的空位」，不删除槽位、
//     不 splice 数组，因此后续编号的位置不会向前挪。
//   - 状态按规模分键写入 localStorage，刷新后恢复同样的铺排、空位与朝向。
//
// 网络不变量：
//   - 四种母纹各只有一个稳定 URL：data/m1.svg .. data/m4.svg（不带任何查询串）。
//     144 个 <img> 共用这四个 URL，空缓存首次铺排时母纹响应正文合计仅四份。
//   - 转动/取下只更新既有槽位节点的 dataset 与 transform / 空位类名，
//     不重建 <img>、不改 src、不发 fetch，因此不会新增母纹正文传输。

const MAX = 144;
const MOTIF_COUNT = 4;
const STORE_KEY_PREFIX = 'tapestry-motif-sheet:v1:size=';

// 与 build.mjs 生成的 SVG 配色保持一致，用于图例色点。
const MOTIFS = [
  { key: 'm1', name: '母纹一', dot: 'hsl(85,50%,38%)' },
  { key: 'm2', name: '母纹二', dot: 'hsl(170,50%,38%)' },
  { key: 'm3', name: '母纹三', dot: 'hsl(255,50%,38%)' },
  { key: 'm4', name: '母纹四', dot: 'hsl(340,50%,38%)' },
];

const $ = (selector) => document.querySelector(selector);
const view = $('#view');
const itemInput = $('#item');
const valueInput = $('#value');
const statusEl = $('#status');
const scaleEl = $('#scale');
const legendEl = $('#legend');
const summaryEl = $('#summary');

const params = new URLSearchParams(location.search);
// 与初始版本相同的规模解析：缺省/非法/0 都落到 MAX，超出则截断。
const n = Math.min(MAX, Math.max(1, Math.trunc(Number(params.get('size')) || MAX)));
itemInput.max = String(n);
scaleEl.textContent = '当前规模 ' + n + ' · 固定编号 1–' + n;

performance.setResourceTimingBufferSize(5000);

const report = (text) => { statusEl.textContent = String(text); };

const el = (tag, className, text, parent) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  if (parent) parent.append(node);
  return node;
};

// ---- 状态：每个稳定编号一条槽位记录 ----
function freshSlots() {
  return Array.from({ length: n }, (_, j) => ({
    id: j + 1,
    motif: (j % MOTIF_COUNT) + 1,
    turn: 0,
    removed: false,
  }));
}

const storageKey = STORE_KEY_PREFIX + n;

function loadSlots() {
  const slots = freshSlots();
  let saved = null;
  try {
    const raw = localStorage.getItem(storageKey);
    if (raw) saved = JSON.parse(raw);
  } catch (err) {
    console.warn('读取本机铺排状态失败，按全新铺排开始：', err);
  }
  if (saved && typeof saved === 'object') {
    const turns = saved.turns && typeof saved.turns === 'object' ? saved.turns : {};
    const removed = Array.isArray(saved.removed) ? saved.removed : [];
    for (const s of slots) {
      const t = Math.trunc(Number(turns[s.id]));
      if (Number.isFinite(t)) s.turn = ((t % 360) + 360) % 360;
      if (removed.includes(s.id)) s.removed = true;
    }
  }
  return slots;
}

const slots = loadSlots();

function persist() {
  const turns = {};
  const removed = [];
  for (const s of slots) {
    if (s.turn !== 0) turns[s.id] = s.turn;
    if (s.removed) removed.push(s.id);
  }
  try {
    localStorage.setItem(storageKey, JSON.stringify({ v: 1, turns, removed }));
  } catch (err) {
    // 隐私模式或存储已满时，本次会话内状态仍然有效。
    console.warn('保存铺排状态失败：', err);
  }
}

// ---- DOM：网格只构建一次，之后所有操作都是原地同步 ----
const grid = el('div', 'grid', undefined, view);
grid.id = 'grid';
const refs = new Map(); // id -> { card, img, turnLabel }
let selectedId = 1;

function buildLegend() {
  legendEl.replaceChildren();
  for (const m of MOTIFS) {
    const item = el('span', 'legend-item', undefined, legendEl);
    const dot = el('span', 'legend-dot', undefined, item);
    dot.style.background = m.dot;
    item.append(document.createTextNode(m.name + ' '));
    el('code', '', 'data/' + m.key + '.svg', item);
  }
}

function syncCard(s) {
  const ref = refs.get(s.id);
  if (!ref) return;
  const { card, img, turnLabel } = ref;
  card.dataset.turn = String(s.turn);
  card.dataset.empty = s.removed ? 'true' : 'false';
  card.classList.toggle('is-empty', s.removed);
  card.classList.toggle('empty', s.removed); // 兼容通用 .empty 钩子
  card.classList.toggle('is-selected', s.id === selectedId);
  img.style.transform = 'rotate(' + s.turn + 'deg)';
  turnLabel.textContent = s.turn + '°';
  card.setAttribute(
    'aria-label',
    '编号 ' + s.id + '，' + MOTIFS[s.motif - 1].name + '，朝向 ' + s.turn +
      ' 度' + (s.removed ? '，已取下，此编号保留为空位' : '')
  );
}

function selectSlot(id) {
  selectedId = id;
  for (const s of slots) {
    const ref = refs.get(s.id);
    if (ref) ref.card.classList.toggle('is-selected', s.id === id);
  }
}

function createCard(s) {
  const card = el('div', 'slot', undefined, grid);
  card.dataset.slotId = String(s.id);
  card.dataset.slot = String(s.id); // 通用稳定编号钩子
  card.dataset.id = String(s.id);
  card.dataset.motif = String(s.motif);
  card.dataset.turn = String(s.turn);
  card.dataset.empty = s.removed ? 'true' : 'false';
  card.setAttribute('role', 'group');

  el('span', 'slot-no num', String(s.id), card);

  const media = el('div', 'slot-media', undefined, card);
  const img = document.createElement('img');
  img.className = 'slot-img';
  img.width = 48;
  img.height = 48;
  img.alt = MOTIFS[s.motif - 1].name + '（编号 ' + s.id + '）';
  img.draggable = false;
  // 稳定 URL：同母纹的全部拼片引用同一地址，浏览器只取一份正文。
  img.src = 'data/' + MOTIFS[s.motif - 1].key + '.svg';
  media.append(img);

  const emptyBox = el('div', 'slot-empty', undefined, card);
  el('span', 'empty-tag', '空位', emptyBox);
  el('span', 'empty-no', 'No.' + s.id, emptyBox);

  const turnLabel = el('span', 'slot-turn', '0°', card);

  card.addEventListener('click', () => {
    itemInput.value = String(s.id);
    selectSlot(s.id);
  });

  refs.set(s.id, { card, img, turnLabel });
  syncCard(s);
  return card;
}

function refreshSummary() {
  const removedCount = slots.filter((s) => s.removed).length;
  const present = n - removedCount;
  summaryEl.innerHTML =
    '共 <b>' + n + '</b> 个固定编号 · 在位 <b>' + present + '</b> · 空位 <b>' +
    removedCount + '</b> · 母纹 <b>4</b> 种（冷启动母纹正文 <b>≤ 4</b> 份）';
}

// 铺开 / 重新同步：网格节点与图片只创建一次，重复点击不产生新的母纹请求。
async function lay() {
  if (refs.size === 0) {
    buildLegend();
    for (const s of slots) createCard(s);
  }
  for (const s of slots) syncCard(s);
  refreshSummary();
  // 等所有图片解码完成（实际只有四个母纹 URL），让 ready 信号与可见内容对齐。
  const images = Array.from(grid.querySelectorAll('img.slot-img'));
  await Promise.allSettled(images.map((img) => (typeof img.decode === 'function' ? img.decode() : Promise.resolve())));
  const removedCount = slots.filter((s) => s.removed).length;
  report('铺好 ' + n + ' 片拼片：在位 ' + (n - removedCount) + '、空位 ' + removedCount +
    '；编号 1–' + n + ' 位置固定，刷新后仍可核对');
}

function readId() {
  const parsed = Math.trunc(Number(itemInput.value));
  if (!Number.isFinite(parsed) || parsed < 1) return 1;
  return Math.min(n, parsed);
}

// 转动指定编号：只改这一片自己的转角。
async function rotateSelected() {
  const id = readId();
  const s = slots[id - 1];
  s.turn = (s.turn + 90) % 360;
  persist();
  selectSlot(id);
  syncCard(s);
  refreshSummary();
  valueInput.value = String(s.turn);
  report('编号 ' + id + '（' + MOTIFS[s.motif - 1].name + (s.removed ? '，空位记录朝向' : '') +
    '）独立转向 ' + s.turn + '°；同一母纹的其它拼片朝向不变');
}

// 取下指定编号：原位保留空号，不移动任何后续槽位。
async function removeSelected() {
  const id = readId();
  const s = slots[id - 1];
  const already = s.removed;
  s.removed = true;
  persist();
  selectSlot(id);
  syncCard(s);
  refreshSummary();
  report(already
    ? '编号 ' + id + ' 已是空位，原编号继续保留，后续拼片位置不变'
    : '编号 ' + id + ' 已取下：原网格位置保留为 ' + id + ' 号空位，后续拼片不前移');
}

// 铺回空位：把所有已取下的拼片放回各自原编号；只清空位标记，保留每片朝向。
async function restoreAll() {
  let restored = 0;
  for (const s of slots) {
    if (s.removed) {
      s.removed = false;
      restored += 1;
      syncCard(s);
    }
  }
  persist();
  refreshSummary();
  report(restored
    ? '已把 ' + restored + ' 片拼片铺回各自原编号，所有拼片的独立朝向保持不变'
    : '当前没有空位，1–' + n + ' 号拼片均在铺排中');
}

const actions = [lay, rotateSelected, removeSelected, restoreAll];

// 供自动化核对 / 调试使用的只读句柄（不依赖它也能完成全部操作）。
window.__tapestry = {
  size: n,
  storageKey,
  slots: () => slots.map((s) => ({ ...s })),
  counts: () => ({
    total: n,
    present: slots.filter((s) => !s.removed).length,
    empty: slots.filter((s) => s.removed).length,
  }),
  svgBodyEntries: () =>
    performance.getEntriesByType('resource')
      .filter((r) => r.name.includes('.svg') && r.encodedBodySize > 0)
      .map((r) => ({ name: r.name, encodedBodySize: r.encodedBodySize })),
};

window.addEventListener('DOMContentLoaded', async () => {
  for (let i = 0; i < actions.length; i += 1) {
    $('#b' + (i + 1)).addEventListener('click', async () => {
      document.body.dataset.ready = 'busy';
      try {
        await actions[i]();
        document.body.dataset.ready = 'yes';
      } catch (err) {
        report(err && err.message ? err.message : String(err));
        document.body.dataset.ready = 'error';
        console.error(err);
      }
    });
  }
  try {
    await lay();
    document.body.dataset.ready = 'yes';
  } catch (err) {
    report(err && err.message ? err.message : String(err));
    document.body.dataset.ready = 'error';
    console.error(err);
  }
});
