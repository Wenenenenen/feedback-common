/* 染缸色阶校样
 *
 * 每个色阶的项目身份是「色号」本身（1..n 的带内序号）：筛选、排序、展开、
 * 回原位都只改变它出现的位置，绝不重排编号，也不会把某阶的检验标记挂到邻项。
 *
 * 色带用固定行高的虚拟滚动实现：无论 3200 阶还是筛选后的数百行，页面里同时
 * 只挂载可视窗口上下缓冲内的行（高 600px 的视口里最多 43 行，低于 48 行上限）。
 *
 * 用户新增的检验标记与选中色号写入 localStorage（按规模分键），刷新后仍在；
 * 样本自带的检验标记来自 dist/data/swatches.json，只属于该色号自己。
 */
'use strict';

const MAX_SCALE = 3200;
const VIEW_HEIGHT = 600; // #view 的固定高度
const ROW_HEIGHT = 32; // 每行高度，与 style 中 .swatch 一致
const BUFFER_ROWS = 12; // 视口上方/下方各多挂载几行作缓冲
const VISIBLE_ROWS = Math.ceil(VIEW_HEIGHT / ROW_HEIGHT); // 19
const WINDOW_MAX = Math.min(48, VISIBLE_ROWS + BUFFER_ROWS * 2); // 43

const $ = (sel) => document.querySelector(sel);
const view = $('#view');
const spacer = $('#spacer');
const itemInput = $('#item');
const valueBox = $('#value');
const filterBox = $('#filter');
const sortBox = $('#sort');
const statusBox = $('#status');

const params = new URLSearchParams(location.search);
const n = Math.min(
  MAX_SCALE,
  Math.max(1, Math.trunc(Number(params.get('size'))) || MAX_SCALE),
);

const clampColor = (v) => Math.min(n, Math.max(1, Math.trunc(Number(v)) || 1));
const report = (text) => { statusBox.textContent = String(text); };
const colorHue = (color) => (color * 13) % 360;

/* ---------------- 状态 ---------------- */

const items = new Map(); // 色号 -> { color, vat, slot, seedMarks }
let userMarks = new Map(); // 色号 -> [用户新增的标记文字]
let selected = 1; // 当前选中的色号（项目身份，不是列表下标）
let onlyMarked = false; // 是否「只看已标」
let filterText = ''; // 缸号 / 标记关键词筛选
let sortKey = 'color';
let visibleItems = []; // 当前筛选+排序后的项目（存放对象，不是下标）
let lastFirst = -1;
let lastCount = -1;

const STORE_KEY = 'dye-bath-swatch:' + n;

/* ---------------- 持久化（刷新后标记仍在） ---------------- */

function loadSaved() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (saved && saved.marks && typeof saved.marks === 'object') {
      const map = new Map();
      for (const [color, labels] of Object.entries(saved.marks)) {
        const c = Number(color);
        if (Number.isInteger(c) && Array.isArray(labels)) {
          const clean = labels.map((x) => String(x)).filter((x) => x.length > 0);
          if (clean.length) map.set(c, clean);
        }
      }
      userMarks = map;
    }
    if (saved && Number.isInteger(saved.selected)) selected = clampColor(saved.selected);
  } catch {
    /* localStorage 不可用时照常工作，只是不持久化 */
  }
}

function saveState() {
  try {
    const marks = {};
    for (const [color, labels] of userMarks) {
      if (color >= 1 && color <= n && labels.length) marks[color] = labels;
    }
    localStorage.setItem(STORE_KEY, JSON.stringify({ marks, selected }));
  } catch {
    /* 忽略存储失败 */
  }
}

/* ---------------- 数据与标记归属 ---------------- */

async function loadSwatches() {
  const res = await fetch('data/swatches.json', { cache: 'no-store' });
  if (!res.ok) throw Error('无法读取色阶样本');
  const raw = await res.json();
  const perVat = Number(raw && raw.perVat) || 8;
  for (const rec of raw.swatches) {
    const color = Number(rec.color);
    if (!Number.isInteger(color) || color < 1 || color > MAX_SCALE) continue;
    items.set(color, {
      color,
      vat: Number.isInteger(Number(rec.vat)) ? Number(rec.vat) : Math.ceil(color / perVat),
      slot: Number.isInteger(Number(rec.slot)) ? Number(rec.slot) : ((color - 1) % perVat) + 1,
      seedMarks: Array.isArray(rec.marks) ? rec.marks.map(String) : [],
    });
  }
  return perVat;
}

/* 某色号自己的检验标记：样本自带的 + 用户新增的，按色号归属，互不串项。 */
function marksOf(color) {
  const it = items.get(color);
  const seed = it ? it.seedMarks : [];
  const user = userMarks.get(color) || [];
  return [...new Set([...seed, ...user])];
}

function hasMarks(color) {
  return marksOf(color).length > 0;
}

/* ---------------- 筛选 / 排序 ---------------- */

function buildVisible() {
  const needle = filterText.trim().toLowerCase();
  const list = [];
  for (const it of items.values()) {
    if (it.color > n) continue;
    if (onlyMarked && !hasMarks(it.color)) continue;
    if (needle) {
      const vatLabel = ('缸号 ' + it.vat).toLowerCase();
      const hitVat = vatLabel === needle || String(it.vat) === needle;
      const hitMark = marksOf(it.color).some((m) => m.toLowerCase().includes(needle));
      if (!hitVat && !hitMark) continue;
    }
    list.push(it);
  }
  const byColor = (a, b) => a.color - b.color;
  if (sortKey === 'color-desc') list.sort((a, b) => b.color - a.color);
  else if (sortKey === 'vat-desc') list.sort((a, b) => (b.vat - a.vat) || (a.color - b.color));
  else if (sortKey === 'marks') list.sort((a, b) => (marksOf(b.color).length - marksOf(a.color).length) || byColor(a, b));
  else list.sort(byColor);
  visibleItems = list;
}

/* ---------------- 虚拟滚动渲染 ---------------- */

function makeRow(it, top) {
  const el = document.createElement('div');
  el.className = 'swatch' + (it.color === selected ? ' selected' : '');
  el.dataset.color = String(it.color);
  el.dataset.vat = String(it.vat);
  el.dataset.slot = String(it.slot);
  el.style.top = top + 'px';
  el.style.borderLeftColor = 'hsl(' + colorHue(it.color) + ' 55% 50%)';
  el.tabIndex = 0;
  el.setAttribute('role', 'button');

  const meta = document.createElement('span');
  meta.className = 'meta';
  meta.textContent = '色号 ' + it.color + ' · 缸号 ' + it.vat + ' · 位置 ' + it.slot;
  el.append(meta);

  const marks = marksOf(it.color);
  if (marks.length) {
    const chip = document.createElement('span');
    chip.className = 'mark';
    chip.textContent = marks.join(' · ');
    el.append(chip);
  }

  if (onlyMarked) {
    const rewind = document.createElement('button');
    rewind.type = 'button';
    rewind.className = 'rewind';
    rewind.dataset.color = String(it.color);
    rewind.textContent = '回原位';
    el.append(rewind);
  }
  return el;
}

/* 只按 scrollTop 决定窗口；同一窗口内滚动不重建 DOM。 */
function paintWindow(force) {
  const total = visibleItems.length;
  const top = Math.max(0, view.scrollTop);
  let first = Math.max(0, Math.floor(top / ROW_HEIGHT) - BUFFER_ROWS);
  if (first > total) first = Math.max(0, total - 1);
  const count = Math.min(WINDOW_MAX, Math.max(0, total - first));

  if (!force && first === lastFirst && count === lastCount) return;
  lastFirst = first;
  lastCount = count;

  spacer.replaceChildren();
  if (!total) {
    const empty = document.createElement('div');
    empty.id = 'empty';
    empty.textContent = onlyMarked ? '还没有已标色阶，先在长带里标记几阶。' : '没有可显示的色阶。';
    spacer.append(empty);
    return;
  }
  const frag = document.createDocumentFragment();
  for (let i = first; i < first + count; i += 1) {
    frag.append(makeRow(visibleItems[i], i * ROW_HEIGHT));
  }
  spacer.append(frag);
}

function renderAll() {
  buildVisible();
  spacer.style.height = visibleItems.length * ROW_HEIGHT + 'px';
  paintWindow(true);
}

function markSelectedRow() {
  for (const row of spacer.querySelectorAll('.swatch')) {
    row.classList.toggle('selected', Number(row.dataset.color) === selected);
  }
}

function scrollToColor(color) {
  const idx = visibleItems.findIndex((it) => it.color === color);
  if (idx < 0) return;
  const centered = idx * ROW_HEIGHT - Math.floor(VIEW_HEIGHT / 2) + ROW_HEIGHT / 2;
  view.scrollTop = Math.max(0, centered);
  paintWindow();
}

/* ---------------- 交互 ---------------- */

function selectColor(color) {
  selected = clampColor(color);
  itemInput.value = String(selected);
  markSelectedRow();
  saveState();
  return selected;
}

function currentColor() {
  return clampColor(itemInput.value);
}

function toggleOnlyMarked() {
  onlyMarked = !onlyMarked;
  $('#b3').setAttribute('aria-pressed', String(onlyMarked));
  $('#b3').textContent = onlyMarked ? '显示全部色阶' : '只看已标';
  view.scrollTop = 0;
  renderAll();
  report(onlyMarked ? '只看已标 · ' + visibleItems.length + ' 阶' : '显示色带 · ' + visibleItems.length + ' 阶');
}

function markCurrent() {
  const color = currentColor();
  const labels = valueBox.value
    .split(/[,，;；\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (!labels.length) {
    // 输入值为空：再次点按即取消该色号的用户标记（样本自带标记不受影响）。
    if (userMarks.has(color)) {
      userMarks.delete(color);
      saveState();
      selectColor(color);
      if (onlyMarked || filterText.trim()) renderAll();
      else returnToBand();
      report('已取消标记 色号 ' + color);
      return;
    }
    labels.push('已标');
  }

  const merged = new Set(userMarks.get(color) || []);
  for (const label of labels) merged.add(label);
  userMarks.set(color, [...merged]);
  saveState();
  selectColor(color);
  // 待标记时若正看着筛选结果，标记后该阶可能被筛掉；回到长带原位以便看到它。
  if (onlyMarked || filterText.trim()) returnToBand();
  else renderAll();
  report('已标 色号 ' + color + '：' + marksOf(color).join('、'));
}

function returnToBand() {
  onlyMarked = false;
  $('#b3').setAttribute('aria-pressed', 'false');
  $('#b3').textContent = '只看已标';
  filterText = '';
  filterBox.value = '';
  renderAll();
  scrollToColor(selected);
  report('已回到长带原位 色号 ' + selected);
}

/* ---------------- 启动 ---------------- */

async function boot() {
  itemInput.max = String(n);
  loadSaved();
  await loadSwatches();
  selected = clampColor(selected);
  itemInput.value = String(selected);
  if (!items.has(selected)) selected = 1;
  $('#scale').textContent = '当前规模 ' + n + ' 色阶 · 每缸 8 阶 · 行高 ' + ROW_HEIGHT + 'px';
  renderAll();
  report('选择色阶');
}

function bind() {
  itemInput.addEventListener('change', () => {
    const c = currentColor();
    itemInput.value = String(c);
    selectColor(c);
  });
  valueBox.addEventListener('input', () => {
    $('#value-hint').hidden = valueBox.value.length === 0;
  });
  filterBox.addEventListener('input', () => {
    filterText = filterBox.value;
    view.scrollTop = 0;
    renderAll();
    report('显示色带 · ' + visibleItems.length + ' 阶');
  });
  sortBox.addEventListener('change', () => {
    sortKey = sortBox.value;
    view.scrollTop = 0;
    renderAll();
    report('显示色带 · ' + visibleItems.length + ' 阶');
  });

  view.addEventListener('scroll', () => paintWindow(false), { passive: true });

  spacer.addEventListener('click', (ev) => {
    const rewind = ev.target.closest('.rewind');
    if (rewind) {
      selectColor(Number(rewind.dataset.color));
      returnToBand();
      return;
    }
    const row = ev.target.closest('.swatch');
    if (row) selectColor(Number(row.dataset.color));
  });

  spacer.addEventListener('keydown', (ev) => {
    const row = ev.target.closest('.swatch');
    if (!row) return;
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      selectColor(Number(row.dataset.color));
    }
  });

  const actions = [
    () => { renderAll(); scrollToColor(selected); report('显示色带 · ' + visibleItems.length + ' 阶'); },
    markCurrent,
    toggleOnlyMarked,
    returnToBand,
  ];
  for (let i = 0; i < actions.length; i += 1) {
    const button = $('#b' + (i + 1));
    if (!button) continue;
    button.addEventListener('click', async () => {
      document.body.dataset.ready = 'busy';
      try {
        await actions[i]();
        document.body.dataset.ready = 'yes';
      } catch (err) {
        report(err.message);
        document.body.dataset.ready = 'error';
        console.error(err);
      }
    });
  }
}

window.addEventListener('DOMContentLoaded', async () => {
  try {
    bind();
    await boot();
    document.body.dataset.ready = 'yes';
  } catch (err) {
    report(err.message);
    document.body.dataset.ready = 'error';
    console.error(err);
  }
});
