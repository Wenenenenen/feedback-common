// 缩微胶卷接触印样
// 印样数据（data/sheet.bin）= 64 格 × [方向码 1 字节 + 划痕起始列 1 字节] + 64 格 × 16×16 缩图（256 字节）。
// 原格（data/<格号>.bin）= 64×64 灰度字节，只有选中某格时才单独调取这一幅。

const MAX = 64;
const THUMB = 16;
const SIDE = 64;
const HEAD = MAX * 2;          // 128 字节：每格 2 字节（方向码 + 划痕起始列）
const TB = THUMB * THUMB;      // 每格缩图 256 字节

const DIRS = [
  { key: '直立', short: '直立', glyph: '↑', corner: '左上', cx: 0, cy: 0 },
  { key: '顺时针 90°', short: '转 90°', glyph: '→', corner: '右上', cx: 1, cy: 0 },
  { key: '倒置', short: '倒置', glyph: '↓', corner: '右下', cx: 1, cy: 1 },
  { key: '逆时针 90°', short: '转 -90°', glyph: '←', corner: '左下', cx: 0, cy: 1 },
];

const $ = (s) => document.querySelector(s);
const view = $('#view');
const item = $('#item');
const params = new URLSearchParams(location.search);
const n = Math.min(MAX, Math.max(1, Math.trunc(Number(params.get('size')) || MAX)));
item.max = n;
$('#scale').textContent = '当前规模 ' + n;

const report = (t) => { $('#status').textContent = String(t); };
const clear = () => view.replaceChildren();

const el = (tag, cls, text, parent = view) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  if (parent) parent.append(e);
  return e;
};

// ---- 数据读取与缓存：同一份数据只调取一次 ----
let sheetBytes = null;
const frameCache = new Map();

async function loadSheet() {
  if (sheetBytes) return sheetBytes;
  const r = await fetch('data/sheet.bin', { cache: 'no-store' });
  if (!r.ok) throw Error('无法读取接触印样数据');
  const b = new Uint8Array(await r.arrayBuffer());
  if (b.length < HEAD + MAX * TB) throw Error('接触印样数据不完整');
  sheetBytes = b;
  return b;
}

async function loadFrame(i) {
  if (frameCache.has(i)) return frameCache.get(i);
  const r = await fetch('data/' + i + '.bin', { cache: 'no-store' });
  if (!r.ok) throw Error('无法读取原格 ' + i);
  const b = new Uint8Array(await r.arrayBuffer());
  if (b.length !== SIDE * SIDE) throw Error('原格 ' + i + ' 数据不完整');
  frameCache.set(i, b);
  return b;
}

// 印样里记的每格方向与划痕起始列（0 起）。
const meta = (i) => {
  const dirIdx = sheetBytes[(i - 1) * 2] & 3;
  return { dirIdx, scratchStart: sheetBytes[(i - 1) * 2 + 1] };
};

const thumbData = (i) => sheetBytes.subarray(HEAD + (i - 1) * TB, HEAD + i * TB);

// ---- 画 16×16 缩图：只用印样数据，不额外请求原格 ----
function drawThumb(i, canvas) {
  canvas.width = canvas.height = THUMB;
  const g = canvas.getContext('2d');
  const img = g.createImageData(THUMB, THUMB);
  const src = thumbData(i);
  for (let k = 0; k < TB; k++) {
    const v = src[k];
    img.data[k * 4] = v;
    img.data[k * 4 + 1] = v;
    img.data[k * 4 + 2] = v;
    img.data[k * 4 + 3] = 255;
  }
  g.putImageData(img, 0, 0);
}

// 原格页面上的缩图用离屏画布生成 data URL（页面里只保留原格这一块 canvas）。
const dataUrlCache = new Map();
function thumbUrl(i) {
  if (!dataUrlCache.has(i)) {
    const c = document.createElement('canvas');
    drawThumb(i, c);
    dataUrlCache.set(i, c.toDataURL());
  }
  return dataUrlCache.get(i);
}

// ---- 从原格密度数据本身取方向角标与划痕列 ----
function analyzeFrame(bytes) {
  const colMean = new Float64Array(SIDE);
  for (let x = 0; x < SIDE; x++) {
    let s = 0;
    for (let y = 0; y < SIDE; y++) s += bytes[y * SIDE + x];
    colMean[x] = s / SIDE;
  }
  let dark = 0;
  for (let x = 1; x < SIDE; x++) if (colMean[x] < colMean[dark]) dark = x;
  let a = dark;
  while (a > 0 && colMean[a - 1] < 80) a--;
  let b = dark;
  while (b < SIDE - 1 && colMean[b + 1] < 80) b++;

  const cornerMean = (cx, cy) => {
    // cx/cy 为 0/1，角标贴四角放置（8×8 亮块）
    const x0 = cx * (SIDE - 8), y0 = cy * (SIDE - 8);
    let s = 0;
    for (let y = y0; y < y0 + 8; y++)
      for (let x = x0; x < x0 + 8; x++) s += bytes[y * SIDE + x];
    return s / 64;
  };
  let dirIdx = 0, best = -1;
  DIRS.forEach((d, k) => {
    const m = cornerMean(d.cx, d.cy);
    if (m > best) { best = m; dirIdx = k; }
  });

  return { scratchStart: a, scratchEnd: b, dirIdx };
}

// ---- 叠在缩图 / 原格上的划痕与方向标记 ----
function scratchBar(start) {
  const bar = el('span', 'scratch-mark');
  bar.style.left = (start / SIDE) * 100 + '%';
  return bar;
}
function dirMark(dirIdx) {
  return el('span', 'dir-mark dir-' + dirIdx, DIRS[dirIdx].glyph);
}
function frameWrap(parent) {
  const wrap = el('div', 'frame-wrap', undefined, parent);
  return wrap;
}

// ---- 接触印样 ----
let selected = 1;
let renderToken = 0;

async function showSheet(statusText) {
  clear();
  report('正在调出接触印样 …');
  const token = ++renderToken;
  selected = Math.min(n, Math.max(1, selected));
  await loadSheet();
  if (token !== renderToken) return;
  const grid = el('div', '', undefined, view);
  grid.id = 'sheet';
  for (let i = 1; i <= n; i++) {
    const m = meta(i);
    const cell = el('div', 'cell' + (i === selected ? ' is-selected' : ''), undefined, grid);
    cell.setAttribute('role', 'button');
    cell.tabIndex = 0;
    cell.setAttribute('aria-pressed', i === selected ? 'true' : 'false');
    cell.setAttribute('aria-label',
      '第 ' + i + ' 格，方向 ' + DIRS[m.dirIdx].key + '，划痕第 ' + (m.scratchStart + 1) + ' 列起');
    cell.dataset.frame = String(i);
    cell.dataset.dir = String(m.dirIdx);
    cell.dataset.scratch = String(m.scratchStart);

    const wrap = frameWrap(cell);
    const c = el('canvas', '', undefined, wrap);
    c.title = '格 ' + i;
    drawThumb(i, c);
    wrap.append(scratchBar(m.scratchStart));
    wrap.append(dirMark(m.dirIdx));
    wrap.append(el('span', 'frame-no', String(i)));

    const metaRow = el('span', 'cell-meta', undefined, cell);
    const metaMain = el('span', 'meta-main', undefined, metaRow);
    const dirLine = el('b', 'meta-dir', DIRS[m.dirIdx].glyph + ' ' + DIRS[m.dirIdx].short);
    const scratchLine = el('span', 'meta-scratch',
      '划痕 第 ' + (m.scratchStart + 1) + '–' + (m.scratchStart + 4) + ' 列');
    metaMain.append(dirLine, scratchLine);
    metaRow.title = '第 ' + i + ' 格 · 方向 ' + DIRS[m.dirIdx].key +
      ' · 划痕第 ' + (m.scratchStart + 1) + '–' + (m.scratchStart + 4) + ' 列';
    if (i === selected) metaRow.append(el('span', 'sel-chip', '已选'));

    const choose = () => selectAndOpen(i);
    cell.addEventListener('click', choose);
    cell.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose(); }
    });
  }

  const key = el('div', 'sheet-key', undefined, view);
  const k1 = el('span', '', undefined, key);
  el('i', 'key-swatch', undefined, k1);
  k1.append('已选格（回到印样仍保留）');
  const k2 = el('span', '', undefined, key);
  el('i', 'key-line', undefined, k2);
  k2.append('划痕位置（缩图与原格同一列）');
  const k3 = el('span', '', undefined, key);
  el('i', 'key-dir', '↑ → ↓ ←', k3);
  k3.append('方向');

  item.value = String(selected);
  report(statusText || ('接触印样 · ' + n + ' 格全部可选 · 当前选中第 ' + selected + ' 格'));
}

// ---- 原格 ----
function drawOriginal(bytes, canvas) {
  canvas.width = canvas.height = SIDE;
  const g = canvas.getContext('2d');
  const img = g.createImageData(SIDE, SIDE);
  for (let k = 0; k < SIDE * SIDE; k++) {
    const v = bytes[k];
    img.data[k * 4] = v;
    img.data[k * 4 + 1] = v;
    img.data[k * 4 + 2] = v;
    img.data[k * 4 + 3] = 255;
  }
  g.putImageData(img, 0, 0);
}

async function showDetail(i, statusText) {
  const idx = Math.min(n, Math.max(1, Math.trunc(Number(i)) || 1));
  selected = idx;
  item.value = String(idx);
  clear();
  report('正在调取原格 ' + idx + ' …');
  const token = ++renderToken;
  await loadSheet();
  const bytes = await loadFrame(idx);
  if (token !== renderToken) return;

  const a = analyzeFrame(bytes);
  const m = meta(idx);
  const d = DIRS[a.dirIdx];

  clear();
  const panel = el('article', 'detail', undefined, view);
  const head = el('div', 'detail-head', undefined, panel);
  el('h2', '', '原格 ' + idx, head);
  el('span', 'tag sel', '印样高亮 · 第 ' + idx + ' 格', head);
  el('span', 'tag dir', '方向：' + d.key + '（' + d.corner + '角标）', head);
  el('span', 'tag scratch', '划痕：第 ' + (a.scratchStart + 1) + '–' + (a.scratchEnd + 1) + ' 列', head);

  const cmp = el('div', 'compare', undefined, panel);

  const tf = el('figure', 'thumb-fig', undefined, cmp);
  const tWrap = frameWrap(tf);
  const ti = el('img', 'thumb-img', undefined, tWrap);
  ti.src = thumbUrl(idx);
  ti.alt = '第 ' + idx + ' 格印样缩图';
  tWrap.append(scratchBar(a.scratchStart));
  tWrap.append(dirMark(a.dirIdx));
  el('figcaption', '', '印样缩图（第 ' + idx + ' 格）· 红条为划痕', tf);

  const of = el('figure', 'orig-fig', undefined, cmp);
  const oWrap = el('div', 'frame-wrap orig-wrap', undefined, of);
  const oc = el('canvas', '', undefined, oWrap);
  oc.title = '格 ' + idx;
  drawOriginal(bytes, oc);
  oWrap.append(scratchBar(a.scratchStart));
  oWrap.append(dirMark(a.dirIdx));
  el('figcaption', '', '原格 ' + idx + ' · 64×64 原始光密度（本次只调取这一幅）', of);

  const read = el('div', 'readout', undefined, panel);
  read.append('格号 ');
  read.append(el('b', '', String(idx), read));
  read.append(' · 方向 ');
  read.append(el('b', 'dir-val', a.dirIdx + ' ' + d.key + '（' + d.corner + '角标）', read));
  read.append(' · 划痕 ');
  read.append(el('b', 'scratch-val',
    '第 ' + (a.scratchStart + 1) + '–' + (a.scratchEnd + 1) + ' 列（左起 ' +
    ((a.scratchStart / SIDE) * 100).toFixed(1) + '%）', read));
  el('p', 'load-note', '缩图红条与原格红条同一列；点「回到接触印样」仍高亮第 ' + idx + ' 格。', panel);

  report(statusText || ('原格 ' + idx + ' · 方向 ' + d.key + ' · 划痕第 ' +
    (a.scratchStart + 1) + '–' + (a.scratchEnd + 1) + ' 列'));
}

async function selectAndOpen(i) {
  document.body.dataset.ready = 'busy';
  try {
    await showDetail(i);
    document.body.dataset.ready = 'yes';
  } catch (err) {
    report(err.message);
    document.body.dataset.ready = 'error';
    console.error(err);
  }
}

const actions = [
  () => showSheet(),
  () => showDetail(item.value, '检视当前原格'),
  () => showSheet('回到接触印样 · 高亮仍为第 ' + selected + ' 格'),
];

window.addEventListener('DOMContentLoaded', async () => {
  try {
    report('胶卷已装入');
    for (let i = 0; i < actions.length; i++) {
      $('#b' + (i + 1)).onclick = async () => {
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
    // 冷启动即调出全部印样：只读印样数据，不读任何原格。
    await showSheet('冷启动 · 已调出 ' + n + ' 格印样，任选一格查看原片');
    document.body.dataset.ready = 'yes';
  } catch (err) {
    report(err.message);
    document.body.dataset.ready = 'error';
    console.error(err);
  }
});
