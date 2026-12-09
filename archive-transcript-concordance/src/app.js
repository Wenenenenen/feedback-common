/*
 * 口述史馆 · 双词对读
 *
 * 三条不变量：
 * 1. 每卷正文在整个页面生命周期内最多请求一次：volumeCache 以卷号为键复用同一个
 *    Promise，左右两栏、多次切换查询都从同一份已传输正文扫描，/data/*.json 请求总数 ≤ 卷数(24)。
 * 2. 每条命中都携带完整身份 { slot, term, volume, paraIndex, paraNo, text }；
 *    卡片点击与「打开命中原段」只使用该命中对象本身定位，绝不按段号或卷号反查全局列表，
 *    因此同段号跨卷、同卷命中两词、两栏同词、重合命中都能回到唯一正确原段。
 * 3. 每次查询递增 generation；过期查询的异步结果一律不渲染、不改写当前栏位与状态，
 *    切换查询条件时不会串用旧查询或另一卷的正文。
 */
const MAX_VOLUMES = 24;

const $ = (sel) => document.querySelector(sel);

const scaleBox = $('#scale');
const valueBox = $('#value');
const itemBox = $('#item');
const statusBox = $('#status');
const reqMeter = $('#req-meter');
const termBadges = [$('#term-left'), $('#term-right')];
const countBadges = [$('#count-left'), $('#count-right')];
const lists = [$('#list-left'), $('#list-right')];
const empties = [$('#empty-left'), $('#empty-right')];
const detailPlaceholder = $('#detail-placeholder');
const detailCard = $('#detail-card');
const detailMeta = $('#detail-meta');
const detailText = $('#detail-text');
const detailNote = $('#detail-note');

const params = new URLSearchParams(location.search);
const n = Math.min(MAX_VOLUMES, Math.max(1, Math.trunc(Number(params.get('size'))) || MAX_VOLUMES));
itemBox.max = String(n);
scaleBox.textContent = `当前规模 ${n} 卷（全站 ${MAX_VOLUMES} 卷）`;

/* ---------------- 每卷只传输一次的正文缓存 ---------------- */

/** @type {Map<number, Promise<string[]>>} 卷号 -> 正文段落数组的共享 Promise */
const volumeCache = new Map();
let dataRequestCount = 0;

function updateReqMeter() {
  reqMeter.textContent = `访谈正文请求 ${dataRequestCount} 份 · 已缓存 ${volumeCache.size}/${n} 卷 · 每卷正文在本页最多传输一次`;
}

/** 读取某卷正文；同一卷的所有调用复用同一次网络请求。 */
function loadVolume(volume) {
  const cached = volumeCache.get(volume);
  if (cached) return cached;
  dataRequestCount += 1;
  const promise = fetch(`data/${encodeURIComponent(String(volume))}.json`, { cache: 'no-store' })
    .then((res) => {
      if (!res.ok) throw new Error(`无法读取第 ${volume} 卷（HTTP ${res.status}）`);
      return res.json();
    })
    .then((lines) => {
      if (!Array.isArray(lines)) throw new Error(`第 ${volume} 卷正文格式不正确`);
      return lines;
    })
    .catch((err) => {
      // 失败不缓存毒 Promise：移除条目并回退计数，允许后续重试。
      volumeCache.delete(volume);
      dataRequestCount -= 1;
      updateReqMeter();
      throw err;
    });
  // 先入缓存再刷新计量条，使「已缓存 x/n」与实际 Map 大小一致。
  volumeCache.set(volume, promise);
  updateReqMeter();
  return promise;
}

/* ---------------- 检索词解析与命中模型 ---------------- */

/** 解析输入框中的两个检索槽位；兼容中英文逗号，去除空白，空槽位为 ''。 */
function readTerms() {
  const parts = valueBox.value.split(/[,，]/).map((t) => t.trim());
  return [parts[0] ?? '', parts[1] ?? ''];
}

const slotName = (slot) => (slot === 0 ? '左栏' : '右栏');

/**
 * 在已缓存的各卷正文中扫描两个词，一次扫描同时产出两栏结果。
 * 返回的每条 hit 都是自包含的：词条、卷号、段号、摘要（原段全文）始终同体。
 */
async function scanTerms(terms, generation) {
  const columns = [
    { slot: 0, term: terms[0] ?? '', hits: [] },
    { slot: 1, term: terms[1] ?? '', hits: [] },
  ];

  await Promise.all(
    Array.from({ length: n }, (_, k) => k + 1).map(async (volume) => {
      const lines = await loadVolume(volume);
      // 等待期间若已发起更新的查询，本次结果作废（不 push、不渲染）。
      if (generation !== searchGeneration) return;
      lines.forEach((text, paraIndex) => {
        columns.forEach((col) => {
          if (!col.term || typeof text !== 'string' || !text.includes(col.term)) return;
          col.hits.push({
            id: `hit-s${col.slot}-v${volume}-p${paraIndex}`,
            slot: col.slot,
            term: col.term,
            volume,
            paraIndex, // 0-based，用于稳定键
            paraNo: paraIndex + 1, // 页面上的段号（1-based）
            text, // 命中摘要即该原段全文，点击定位时直接使用，绝不二次猜测
          });
        });
      });
    }),
  );

  if (generation !== searchGeneration) return null;
  // 稳定排序：卷号升序、段号升序；同位置两栏各自独立，不互相影响。
  columns.forEach((col) => {
    col.hits.sort((a, b) => a.volume - b.volume || a.paraIndex - b.paraIndex);
  });
  return columns;
}

/* ---------------- DOM 工具 ---------------- */

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 把文本按指定词切分并高亮；所有文本均通过 textNode / createElement 注入，用户词不进 innerHTML。 */
function appendHighlighted(parent, text, term, markClass = '') {
  if (!term) {
    parent.appendChild(document.createTextNode(text));
    return;
  }
  let cursor = 0;
  let at = text.indexOf(term);
  while (at !== -1) {
    if (at > cursor) parent.appendChild(document.createTextNode(text.slice(cursor, at)));
    const mark = document.createElement('mark');
    if (markClass) mark.className = markClass;
    mark.textContent = term;
    parent.appendChild(mark);
    cursor = at + term.length;
    at = text.indexOf(term, cursor);
  }
  if (cursor < text.length) parent.appendChild(document.createTextNode(text.slice(cursor)));
}

/** 详情区高亮当前两个槽位的词；长词优先，避免嵌套切分。 */
function appendHighlightedAllTerms(parent, text, terms) {
  const defs = terms
    .map((term, slot) => ({ term, slot }))
    .filter((d) => d.term)
    .sort((a, b) => b.term.length - a.term.length);
  if (defs.length === 0) {
    parent.appendChild(document.createTextNode(text));
    return;
  }
  const combined = new RegExp(defs.map((d) => escapeRegExp(d.term)).join('|'), 'g');
  let cursor = 0;
  let m;
  while ((m = combined.exec(text)) !== null) {
    if (m.index > cursor) parent.appendChild(document.createTextNode(text.slice(cursor, m.index)));
    const matched = m[0];
    const def = defs.find((d) => d.term === matched);
    const mark = document.createElement('mark');
    // 与卡片一致：本栏词用本栏色；若命中的是另一栏的词，用对方颜色提示重合。
    mark.className = `mark-term slot-${def ? def.slot : 0}`;
    if (def && def.slot === 1) mark.classList.add('mark-other');
    mark.textContent = matched;
    parent.appendChild(mark);
    cursor = m.index + matched.length;
    if (combined.lastIndex === m.index) combined.lastIndex += 1; // 防空匹配死循环
  }
  if (cursor < text.length) parent.appendChild(document.createTextNode(text.slice(cursor)));
}

function setStatus(text) {
  statusBox.textContent = String(text);
}

function currentVolumeChoice() {
  const v = Math.trunc(Number(itemBox.value));
  if (!Number.isFinite(v) || v < 1) return 1;
  return Math.min(n, v);
}

/* ---------------- 渲染与定位 ---------------- */

/** 当前已渲染的两栏结果（供 b3 与重合判定使用）。 */
let currentColumns = null;
let selectedHitId = null;
let searchGeneration = 0;

function overlapInfo(columns) {
  /** key `${volume}:${paraIndex}` -> 命中的槽位集合 */
  const map = new Map();
  columns.forEach((col) => {
    col.hits.forEach((h) => {
      const key = `${h.volume}:${h.paraIndex}`;
      if (!map.has(key)) map.set(key, new Set());
      map.get(key).add(h.slot);
    });
  });
  return map;
}

function renderColumns(columns) {
  currentColumns = columns;
  selectedHitId = null;
  const overlap = overlapInfo(columns);

  columns.forEach((col) => {
    const badge = termBadges[col.slot];
    const count = countBadges[col.slot];
    const list = lists[col.slot];
    const empty = empties[col.slot];

    badge.textContent = col.term || '（空）';
    badge.setAttribute('data-term', col.term);
    count.textContent = col.term ? `${col.hits.length} 处` : '未设置词条';

    list.replaceChildren();
    if (!col.term) {
      empty.hidden = false;
      empty.textContent = `${slotName(col.slot)}未填写检索词：请在输入框中用逗号分隔两个词，例如「渡口,石阶」。`;
      return;
    }
    if (col.hits.length === 0) {
      empty.hidden = false;
      empty.textContent = `「${col.term}」在当前规模 ${n} 卷（每卷 8 段）中没有命中。`;
      return;
    }
    empty.hidden = true;

    for (const hit of col.hits) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'hit-card';
      card.id = hit.id;
      card.dataset.hitId = hit.id;
      card.dataset.slot = String(hit.slot);
      card.dataset.term = hit.term;
      card.dataset.volume = String(hit.volume);
      card.dataset.paragraph = String(hit.paraNo);
      card.dataset.paraIndex = String(hit.paraIndex);
      card.setAttribute(
        'aria-label',
        `${slotName(hit.slot)}词条「${hit.term}」，第 ${hit.volume} 卷第 ${hit.paraNo} 段，${hit.text}`,
      );

      const top = document.createElement('span');
      top.className = 'hc-top';
      const loc = document.createElement('span');
      loc.className = 'hc-loc';
      loc.textContent = `${hit.volume}卷 ${hit.paraNo}段`;
      const termChip = document.createElement('span');
      termChip.className = 'hc-term';
      termChip.textContent = `词条「${hit.term}」`;
      top.append(loc, termChip);

      const summary = document.createElement('span');
      summary.className = 'hc-summary';
      appendHighlighted(summary, hit.text, hit.term);

      const go = document.createElement('span');
      go.className = 'hc-go';
      const isOverlap = overlap.get(`${hit.volume}:${hit.paraIndex}`)?.size > 1;
      go.textContent = isOverlap ? '重合命中 · 定位这一原段 →' : '定位原段 →';

      card.append(top, summary, go);
      // 关键：监听器闭包直接持有这一条 hit 对象，不做任何全局反查。
      card.addEventListener('click', () => locateHit(hit));
      list.appendChild(card);
    }
  });

  // 新查询后复位详情区。
  detailCard.hidden = true;
  detailPlaceholder.hidden = false;
  detailNote.textContent = '';
  detailNote.classList.remove('overlap');
}

/** 打开某条命中对应的唯一原段；hit 本身就是身份与正文的权威来源。 */
function locateHit(hit) {
  selectedHitId = hit.id;
  document.querySelectorAll('.hit-card.selected').forEach((el) => el.classList.remove('selected'));
  const card = document.getElementById(hit.id);
  if (card) card.classList.add('selected');

  itemBox.value = String(hit.volume);

  detailPlaceholder.hidden = true;
  detailCard.hidden = false;
  detailMeta.replaceChildren();

  const slotTag = document.createElement('span');
  slotTag.className = `dm-slot slot-${hit.slot}`;
  slotTag.textContent = `${slotName(hit.slot)} · 词条「${hit.term}」`;

  const locTag = document.createElement('span');
  locTag.className = 'dm-loc';
  locTag.textContent = `第 ${hit.volume} 卷 · 第 ${hit.paraNo} 段（段号 ${hit.paraNo}）`;

  const keyTag = document.createElement('span');
  keyTag.className = 'dm-loc';
  keyTag.textContent = `定位键：卷${hit.volume} / 段${hit.paraNo}`;

  detailMeta.append(slotTag, locTag, keyTag);

  detailText.replaceChildren();
  appendHighlightedAllTerms(detailText, hit.text, readTerms());

  // 重合判定：同一 (卷, 段) 是否也出现在另一栏结果中（含两栏同词的情况）。
  let overlapNote = '';
  if (currentColumns) {
    const key = `${hit.volume}:${hit.paraIndex}`;
    const locations = [];
    currentColumns.forEach((col) => {
      const other = col.hits.find((h) => h.volume === hit.volume && h.paraIndex === hit.paraIndex);
      if (other) locations.push(`${slotName(col.slot)}「${col.term}」`);
    });
    if (locations.length > 1 || readTerms()[1 - hit.slot] === hit.term) {
      overlapNote = `重合命中：第 ${hit.volume} 卷第 ${hit.paraNo} 段同时对应 ${locations.join('、')}；两栏卡片打开的是同一原段「${hit.text}」。`;
    }
  }
  detailNote.textContent = overlapNote
    || `该摘要即第 ${hit.volume} 卷第 ${hit.paraNo} 段的原始正文，与卡片上的词条、卷号、段号一一对应。`;
  detailNote.classList.toggle('overlap', Boolean(overlapNote));

  setStatus(`已定位${slotName(hit.slot)}「${hit.term}」｜${hit.volume}卷 ${hit.paraNo}段：${hit.text}`);

  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === false) {
    detailCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}

/** b3：按卷号打开该卷在当前两栏结果中确定性的第一条命中（左栏优先，其次右栏，段号升序）。 */
function openByVolume() {
  if (!currentColumns) {
    setStatus('请先点击「查两个词」生成命中列表');
    return;
  }
  const volume = currentVolumeChoice();
  const chosen = currentColumns
    .flatMap((col) => col.hits)
    .filter((h) => h.volume === volume)
    .sort((a, b) => a.slot - b.slot || a.paraIndex - b.paraIndex)[0];
  if (!chosen) {
    setStatus(`第 ${volume} 卷在当前两个检索词下没有命中（卷号已按规模 ${n} 约束）`);
    return;
  }
  locateHit(chosen);
}

/* ---------------- 查询动作（带世代防护与就绪协议） ---------------- */

async function runSearch() {
  const generation = ++searchGeneration;
  const terms = readTerms();
  if (!terms[0] && !terms[1]) {
    searchGeneration = generation; // 保持最新世代
    renderColumns([
      { slot: 0, term: '', hits: [] },
      { slot: 1, term: '', hits: [] },
    ]);
    setStatus('请输入两个检索词，用逗号分隔');
    return;
  }
  const columns = await scanTerms(terms, generation);
  if (columns === null || generation !== searchGeneration) return; // 已被更新的查询取代
  renderColumns(columns);
  const [l, r] = columns;
  setStatus(
    `查询完成：左栏「${l.term || '空'}」${l.hits.length} 处 · 右栏「${r.term || '空'}」${r.hits.length} 处`
    + `（共 ${l.hits.length + r.hits.length} 处；正文请求累计 ${dataRequestCount} 份）`,
  );
}

async function swapTerms() {
  const raw = valueBox.value.split(/[,，]/);
  if (raw.length >= 2) {
    const [a, b, ...rest] = raw;
    valueBox.value = [b, a, ...rest].join(',');
  }
  await runSearch();
}

function bindAction(buttonId, action) {
  const btn = $(buttonId);
  btn.addEventListener('click', async () => {
    document.body.dataset.ready = 'busy';
    try {
      await action();
      document.body.dataset.ready = 'yes';
    } catch (err) {
      console.error(err);
      setStatus(err?.message || '操作失败');
      document.body.dataset.ready = 'error';
    }
  });
}

/* ---------------- 初始化 ---------------- */

function init() {
  performance.setResourceTimingBufferSize(5000);
  updateReqMeter();
  valueBox.value = '渡口,石阶';
  itemBox.value = '1';
  bindAction('#b1', runSearch);
  bindAction('#b2', swapTerms);
  bindAction('#b3', openByVolume);
  valueBox.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('#b1').click();
  });

  // 初始状态：输入框已有默认两词，栏头预览词条，列表区保留 HTML 中的操作提示；
  // 不自动发起查询（与既有交互协议一致：由用户/验证脚本点击 #b1）。
  termBadges[0].textContent = '渡口';
  termBadges[1].textContent = '石阶';
  termBadges[0].dataset.term = '渡口';
  termBadges[1].dataset.term = '石阶';
  countBadges[0].textContent = '待查询';
  countBadges[1].textContent = '待查询';
  setStatus('输入两个词（默认「渡口,石阶」），点击「查两个词」开始并排核对');
  document.body.dataset.ready = 'yes';

  // 暴露只读观测句柄，便于自动化核验缓存与对应关系。
  window.__atc = Object.freeze({
    n,
    get requestCount() { return dataRequestCount; },
    get cachedVolumes() { return [...volumeCache.keys()].sort((a, b) => a - b); },
    get columns() { return currentColumns; },
    get selected() { return selectedHitId; },
  });
}

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', init, { once: true });
} else {
  init();
}
