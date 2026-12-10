const ROWS = 40, COLS = 60;
const ROW_H = 32, COL_W = 108, HEAD_H = 32, HEAD_W = 108;

const view = document.querySelector('#view');
const result = document.querySelector('#count');
const labels = new Map();          // "r,c" -> latest label; absent means default
const mountedRows = new Map();     // rIndex -> { el, cells: Map(cIndex -> { wrap, input }) }

const keyOf = (r, c) => r + ',' + c;
const defaultLabel = (r, c) => 'T' + (r + 1) + '-' + (c + 1);
const valueFor = (r, c) => {
  const key = keyOf(r + 1, c + 1);
  return labels.has(key) ? labels.get(key) : defaultLabel(r, c);
};

const canvas = document.createElement('div');
canvas.className = 'canvas';
canvas.style.position = 'relative';
canvas.style.width = HEAD_W + COLS * COL_W + 'px';
canvas.style.height = HEAD_H + ROWS * ROW_H + 'px';
view.append(canvas);

/* Sticky column header: stays on screen while scrolling both ways. */
const head = document.createElement('header');
head.className = 'row';
head.style.position = 'sticky';
head.style.top = '0';
head.style.height = HEAD_H + 'px';

const corner = document.createElement('span');
corner.className = 'cell axis';
corner.textContent = '排／列';
head.append(corner);
for (let c = 0; c < COLS; c++) {
  const col = document.createElement('span');
  col.className = 'cell';
  col.dataset.column = String(c + 1);
  col.textContent = String(c + 1);
  head.append(col);
}
canvas.append(head);

function createRow(r) {
  const el = document.createElement('div');
  el.className = 'row';
  el.dataset.row = String(r + 1);
  el.style.position = 'absolute';
  el.style.left = '0';
  el.style.top = HEAD_H + r * ROW_H + 'px';
  el.style.width = HEAD_W + COLS * COL_W + 'px';

  const axis = document.createElement('span');
  axis.className = 'cell axis';
  axis.textContent = String(r + 1);
  el.append(axis);

  canvas.append(el);
  const cells = new Map();
  mountedRows.set(r, { el, cells });
  return { el, cells };
}

function createCell(rec, r, c) {
  const wrap = document.createElement('div');
  wrap.className = 'grid-cell';
  wrap.style.left = HEAD_W + c * COL_W + 'px';

  const input = document.createElement('input');
  input.dataset.cell = keyOf(r + 1, c + 1);
  input.setAttribute('aria-label', '端子 ' + keyOf(r + 1, c + 1));
  input.value = valueFor(r, c);
  input.addEventListener('input', () => {
    labels.set(input.dataset.cell, input.value);
  });

  wrap.append(input);
  rec.el.append(wrap);
  rec.cells.set(c, { wrap, input });
}

/* Window of cells whose boxes intersect the visible scrollport. */
function windowRanges() {
  const left = view.scrollLeft, top = view.scrollTop;
  const width = view.clientWidth, height = view.clientHeight;

  const firstCol = Math.max(0, Math.floor((left - HEAD_W - COL_W) / COL_W) + 1);
  const lastCol = Math.min(COLS - 1, Math.ceil((left + width - HEAD_W) / COL_W) - 1);
  const firstRow = Math.max(0, Math.floor((top - HEAD_H - ROW_H) / ROW_H) + 1);
  const lastRow = Math.min(ROWS - 1, Math.ceil((top + height - HEAD_H) / ROW_H) - 1);

  return {
    firstCol: Math.min(firstCol, lastCol),
    lastCol: Math.max(firstCol, lastCol),
    firstRow: Math.min(firstRow, lastRow),
    lastRow: Math.max(firstRow, lastRow),
  };
}

function sync() {
  const { firstCol, lastCol, firstRow, lastRow } = windowRanges();

  // Remove out-of-window boxes first so the mounted count never stacks up.
  for (const [r, rec] of mountedRows) {
    if (r < firstRow || r > lastRow) {
      rec.el.remove();
      mountedRows.delete(r);
      continue;
    }
    for (const [c, cell] of rec.cells) {
      if (c < firstCol || c > lastCol) {
        cell.wrap.remove();
        rec.cells.delete(c);
      }
    }
  }

  for (let r = firstRow; r <= lastRow; r++) {
    const rec = mountedRows.get(r) || createRow(r);
    for (let c = firstCol; c <= lastCol; c++) {
      if (!rec.cells.has(c)) createCell(rec, r, c);

      const cell = rec.cells.get(c);
      const value = valueFor(r, c);
      if (cell.input.value !== value) cell.input.value = value;
    }
  }
}

function parseAddress(text) {
  const m = /^\s*(\d{1,3})\s*[,，]\s*(\d{1,3})\s*$/.exec(text ?? '');
  if (!m) return null;
  const r = Number(m[1]), c = Number(m[2]);
  if (r < 1 || r > ROWS || c < 1 || c > COLS) return null;
  return { r, c };
}

function goToCell(r, c) {
  const cellLeft = HEAD_W + (c - 1) * COL_W;
  const cellTop = HEAD_H + (r - 1) * ROW_H;
  const targetLeft = cellLeft - (view.clientWidth - COL_W) / 2;
  const targetTop = cellTop - (view.clientHeight - ROW_H) / 2;

  view.scrollLeft = Math.max(0, Math.min(targetLeft, canvas.clientWidth - view.clientWidth));
  view.scrollTop = Math.max(0, Math.min(targetTop, canvas.clientHeight - view.clientHeight));
  sync();

  const input = mountedRows.get(r - 1)?.cells.get(c - 1)?.input;
  if (input) input.focus({ preventScroll: true });
  return Boolean(input);
}

function locate() {
  const addr = parseAddress(document.querySelector('#from').value);
  if (!addr) {
    result.textContent = '没有这个端子';
    return;
  }
  if (!goToCell(addr.r, addr.c)) {
    result.textContent = '没有这个端子';
    return;
  }
  result.textContent = '正在核对 ' + addr.r + ',' + addr.c;
}

function applyRect() {
  const a = parseAddress(document.querySelector('#from').value);
  const b = parseAddress(document.querySelector('#to').value);
  if (!a || !b) {
    result.textContent = '没有这个端子';
    return;
  }

  const r1 = Math.min(a.r, b.r), r2 = Math.max(a.r, b.r);
  const c1 = Math.min(a.c, b.c), c2 = Math.max(a.c, b.c);
  const mark = document.querySelector('#mark').value;

  let count = 0;
  for (let r = r1; r <= r2; r++) {
    for (let c = c1; c <= c2; c++) {
      labels.set(keyOf(r, c), mark);
      count++;
    }
  }

  sync();
  result.textContent = '已填 ' + count + ' 格';
}

document.querySelector('#go').addEventListener('click', locate);
document.querySelector('#apply').addEventListener('click', applyRect);
document.querySelector('#from').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') locate();
});

view.addEventListener('scroll', sync, { passive: true });
if (typeof ResizeObserver === 'function') {
  new ResizeObserver(sync).observe(view);
}

sync();
