/* 窑温带状记录仪
 * 一卷 64 段，每段 256 个原始采样；采样为小端 Int16，每段恰好 512 字节。
 * 只按段区间 Range 读取需要的那一段；本次会话读过的段留在内存缓存中，
 * 切回同一段不再发起采样正文请求。参照段一旦固定即保持，直到主动更换。
 */
'use strict';

const MAX_SEGMENTS = 64;
const SAMPLES_PER_SEG = 256;
const SEG_BYTES = SAMPLES_PER_SEG * 2; // 256 个小端 16 位采样 = 512 字节
const ROLL_URL = 'data/roll.bin';

const $ = (sel, root = document) => root.querySelector(sel);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// 与起始工程一致的规模解析：?size= 取 1..64；缺省或非法时为满额 64。
const params = new URLSearchParams(location.search);
const n = Math.min(
  MAX_SEGMENTS,
  Math.max(1, Math.trunc(Number(params.get('size'))) || MAX_SEGMENTS)
);

const view = $('#view');
const itemInput = $('#item');
const pointInput = $('#value');
const statusBox = $('#status');
const refChip = $('#ref-chip');
const refChipText = $('#ref-chip-text');

itemInput.max = String(n);
$('#item-max').textContent = String(n);
$('#scale').textContent = `当前规模 ${n} 段 · 每段 ${SAMPLES_PER_SEG} 采样 · 单段 ${SEG_BYTES} 字节`;
performance.setResourceTimingBufferSize(5000);

// 会话内状态：段号 -> 解码后的 256 个 Int16 采样；refId 为固定参照（null=未固定）。
const segmentCache = new Map();
const state = { refId: null, lastCompare: null };
let activeDiffChart = null; // 当前比较页的温差图交互句柄

const report = (text) => { statusBox.textContent = String(text); };

const selectedId = () =>
  Math.min(n, Math.max(1, Math.trunc(Number(itemInput.value)) || 1));

const peakOf = (samples) => {
  let peak = -Infinity;
  for (let i = 0; i < samples.length; i += 1) if (samples[i] > peak) peak = samples[i];
  return peak;
};

/* 按段号读取：首次只请求该段的 512 字节区间；之后命中内存缓存，零采样正文。 */
async function loadSegment(id) {
  const cached = segmentCache.get(id);
  if (cached) return { samples: cached, fromCache: true };

  const start = (id - 1) * SEG_BYTES;
  const end = start + SEG_BYTES - 1;
  const res = await fetch(ROLL_URL, {
    headers: { Range: `bytes=${start}-${end}` },
    cache: 'no-store',
  });
  if (!res.ok && res.status !== 206) {
    throw new Error(`第 ${id} 段读取失败（HTTP ${res.status}）`);
  }
  const buffer = await res.arrayBuffer();

  let samples;
  if (buffer.byteLength === SEG_BYTES) {
    // 标准路径：206 单区间，正文恰好 512 字节，从偏移 0 解码。
    samples = new Int16Array(buffer, 0, SAMPLES_PER_SEG);
  } else {
    // 兼容无视 Range 的静态服务：正文为整卷时仍按段偏移解码。
    if (buffer.byteLength < id * SEG_BYTES) {
      throw new Error(`第 ${id} 段采样正文不完整（${buffer.byteLength} 字节）`);
    }
    samples = new Int16Array(buffer, start, SAMPLES_PER_SEG);
  }
  const copy = new Int16Array(SAMPLES_PER_SEG);
  copy.set(samples);
  segmentCache.set(id, copy);
  return { samples: copy, fromCache: false };
}

/* ---------------- SVG 图表（纯内联，无外部依赖） ---------------- */

function geom(W, H, pad) {
  return { W, H, L: pad.l, R: pad.r, T: pad.t, B: pad.b, iw: W - pad.l - pad.r, ih: H - pad.t - pad.b };
}
const xAt = (g, i) => g.L + (i * g.iw) / (SAMPLES_PER_SEG - 1);
const yAt = (g, v, lo, hi) => g.T + ((hi - v) / (hi - lo || 1)) * g.ih;
const linePath = (pts) => pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(' ');

function sparkline(samples, color) {
  const W = 640, H = 150;
  const g = geom(W, H, { l: 10, r: 10, t: 14, b: 18 });
  let lo = Infinity, hi = -Infinity;
  for (const v of samples) { if (v < lo) lo = v; if (v > hi) hi = v; }
  if (hi === lo) { hi += 1; lo -= 1; }
  const pts = Array.from(samples, (v, i) => [xAt(g, i), yAt(g, v, lo, hi)]);
  const zeroY = lo < 0 && hi > 0 ? yAt(g, 0, lo, hi) : null;
  const peak = peakOf(samples);
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="该段 256 个采样的折线，峰值 ${peak}">
    <title>256 个原始采样折线 · 峰值 ${peak}</title>
    ${zeroY === null ? '' : `<line x1="${g.L}" x2="${g.W - g.R}" y1="${zeroY.toFixed(1)}" y2="${zeroY.toFixed(1)}" stroke="#9aa7a0" stroke-width="1" stroke-dasharray="4 4"/>`}
    <path d="${linePath(pts)}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
    <circle cx="${pts[pts.length - 1][0].toFixed(1)}" cy="${pts[pts.length - 1][1].toFixed(1)}" r="3.2" fill="${color}"/>
  </svg>`;
}

function diffChartMarkup(diffs) {
  const W = 920, H = 250;
  const g = geom(W, H, { l: 66, r: 18, t: 16, b: 30 });
  let lo = Math.min(...diffs), hi = Math.max(...diffs);
  const padV = hi === lo ? 1 : Math.max(1, (hi - lo) * 0.06);
  lo -= padV; hi += padV;
  if (lo > 0) lo = 0;
  if (hi < 0) hi = 0;
  const y0 = yAt(g, 0, lo, hi);
  const pts = Array.from(diffs, (d, i) => [xAt(g, i), yAt(g, d, lo, hi)]);
  const line = linePath(pts);
  const area = `${line} L${xAt(g, SAMPLES_PER_SEG - 1).toFixed(1)} ${y0.toFixed(1)} L${xAt(g, 0).toFixed(1)} ${y0.toFixed(1)} Z`;
  const yTicks = [
    { v: hi, label: String(Math.round(hi)) },
    { v: 0, label: '0' },
    { v: lo, label: String(Math.round(lo)) },
  ];
  const xTicks = [0, 64, 128, 192, 255];
  const grid = yTicks.map((t) => {
    const y = yAt(g, t.v, lo, hi);
    const isZero = t.v === 0;
    return `<line x1="${g.L}" x2="${g.W - g.R}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}"
        stroke="${isZero ? '#9aa7a0' : '#e7ece9'}" stroke-width="${isZero ? 1.5 : 1}"/>
      <text x="${g.L - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="#66756e" font-family="system-ui,sans-serif">${t.label}</text>`;
  }).join('');
  const xLabels = xTicks.map((i) =>
    `<text x="${xAt(g, i).toFixed(1)}" y="${H - 8}" text-anchor="middle" font-size="11" fill="#66756e" font-family="system-ui,sans-serif">${i}</text>`
  ).join('');
  return {
    markup: `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="256 个逐点温差折线">
      <title>逐点温差（当前段减参照段）</title>
      ${grid}${xLabels}
      <path d="${area}" fill="rgba(23,63,52,0.08)"/>
      <path d="${line}" fill="none" stroke="#173f34" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
      <line data-xh x1="0" x2="0" y1="${g.T}" y2="${g.H - g.B}" stroke="#173f34" stroke-width="1" stroke-dasharray="3 3" opacity="0.65" style="display:none"/>
      <circle data-xhdot r="4.5" fill="#173f34" stroke="#ffffff" stroke-width="2" style="display:none"/>
      <rect data-diff-hit x="${g.L}" y="${g.T}" width="${g.iw}" height="${g.ih}" fill="transparent" style="cursor:crosshair"/>
    </svg>`,
    geom: g, lo, hi, W, H,
  };
}

/* ---------------- 视图渲染 ---------------- */

function renderWelcome() {
  activeDiffChart = null;
  view.innerHTML = `
  <article class="welcome">
    <h2>卷页已打开，采样正文按需读取</h2>
    <p class="hint" style="margin-top:0">这卷合成记录仪共有 <b>64 段</b>，每段 <b>256 个原始采样</b>（小端 Int16）。
      整卷 <span class="num">${MAX_SEGMENTS * SEG_BYTES}</span> 字节；定位任意一段只需读取它自己的
      <b>${SEG_BYTES} 字节</b>区间，不会再把开头到卷尾整卷传一遍。</p>
    <div class="steps">
      <div class="step"><b>① 点卷尾 / 读取当前段</b><span>把段号设为末段 ${n} 并读取，页面显示该段段号与峰值；空缓存下至此只收到 512 字节采样正文。</span></div>
      <div class="step"><b>② 固定参照段</b><span>选一段后点「固定参照段」，蓝色参照卡长期保留；之后切换、读取或比较都不会换掉它。</span></div>
      <div class="step"><b>③ 比较两段</b><span>再选另一段点「比较两段」，并排显示两段段号、峰值与全部 256 个逐点温差；同段对自身也照常并排。</span></div>
    </div>
    <p class="fact">提示：本次会话读过的段会留在内存缓存里，切回同一段不再请求采样正文；更换规模请用地址参数 <code>?size=2</code> 或 <code>?size=64</code> 重新打开页面。</p>
  </article>`;
}

function renderNoReference() {
  activeDiffChart = null;
  view.innerHTML = `
  <article class="notice">
    <h2>还没有固定参照段</h2>
    <p>请先在上方「记录段编号」中选择一段，点击 <b>「固定参照段」</b>；然后再选择要比较的段，点击 <b>「比较两段」</b>。</p>
    <p>参照段固定后会一直保留，直到你选另一段再次点击「固定参照段」主动更换——包括把同一个段号重新固定一次。</p>
  </article>`;
}

function renderRead(id, samples, { fromCache, pinned }) {
  activeDiffChart = null;
  const peak = peakOf(samples);
  const isRef = state.refId === id;
  const color = isRef ? '#257de0' : '#f47230';
  const start = (id - 1) * SEG_BYTES;
  const end = id * SEG_BYTES - 1;
  view.innerHTML = `
  <article class="read-card" data-view="read" data-seg-id="${id}">
    <div class="read-head">
      <span class="tag ${isRef ? 'ref' : 'current'}">${isRef ? '参照段' : '当前段'}</span>
      ${pinned ? '<span class="tag pinned">✓ 已固定为参照</span>' : ''}
      <h2>第 <span class="seg-num" data-seg-number>${id}</span> 段</h2>
    </div>
    <div class="stat-row">
      <div class="stat"><span class="stat-label">峰值（256 采样最大值）</span><strong data-peak>${peak}</strong></div>
      <div class="stat"><span class="stat-label">原始采样</span><strong class="small">256 × Int16LE</strong></div>
      <div class="stat"><span class="stat-label">卷内字节区间</span><strong class="small num">${start}–${end}</strong></div>
      <div class="stat"><span class="stat-label">本次采样正文</span><strong class="small num">${fromCache ? '0 字节（内存缓存）' : `${SEG_BYTES} 字节（Range 206）`}</strong></div>
    </div>
    <div class="chart-wrap">
      ${sparkline(samples, color)}
      <div class="chart-caption">纵轴为该段原始小端 16 位采样值；虚线为 0 值。</div>
    </div>
    <p class="hint">${isRef
      ? `第 ${id} 段已作为参照保留。换一个段号后点「比较两段」即可看到并排对比与逐点温差；想更换参照时，选新段号再点「固定参照段」。`
      : `这是当前选中的第 ${id} 段。点「固定参照段」可把它留作参照；或改选段号后直接点「比较两段」与已固定参照对比。`}</p>
  </article>`;
}

function renderCompare(refId, refSamples, curId, curSamples) {
  const diffs = Array.from({ length: SAMPLES_PER_SEG }, (_, i) => curSamples[i] - refSamples[i]);
  const refPeak = peakOf(refSamples);
  const curPeak = peakOf(curSamples);
  const dMax = Math.max(...diffs);
  const dMin = Math.min(...diffs);
  const zeroCount = diffs.reduce((acc, d) => acc + (d === 0 ? 1 : 0), 0);
  const sameNumber = refId === curId;
  state.lastCompare = { refId, curId, refPeak, curPeak, diffs };

  setRefChip(refId, refPeak);

  const chart = diffChartMarkup(diffs);
  const rowsHtml = diffs.map((d, i) => {
    const sign = d > 0 ? 'pos' : d < 0 ? 'neg' : 'zero';
    return `<tr data-i="${i}">
      <td class="idx">${i}</td>
      <td class="num c-ref">${refSamples[i]}</td>
      <td class="num c-cur">${curSamples[i]}</td>
      <td class="num c-diff" data-diff-i="${i}" data-diff="${d}" data-sign="${sign}">${d}</td>
    </tr>`;
  }).join('');

  const payload = {
    kind: 'kiln-compare',
    scale: n,
    direction: 'current-minus-reference',
    refId, curId, refPeak, curPeak,
    samplesPerSegment: SAMPLES_PER_SEG,
    diffs,
  };

  view.innerHTML = `
  <article class="compare-view" data-view="compare" data-ref-id="${refId}" data-cur-id="${curId}">
    <div class="compare-head">
      <h2>两段比较</h2>
      <span class="tag ref">参照 第 ${refId} 段</span>
      <span style="color:var(--ink-soft)">×</span>
      <span class="tag current">当前 第 ${curId} 段</span>
    </div>
    ${sameNumber ? `<div class="same-banner">两个段号相同：第 ${curId} 段与它自身比较，两张卡片仍并排展示，256 个逐点温差全部为 0。</div>` : ''}

    <div class="pair-grid">
      <article class="seg-card ref-card" data-role="reference" data-seg-id="${refId}">
        <div class="card-head">
          <span class="tag ref">参照段 · 已固定</span>
          <h3>段号 <b data-seg-number="${refId}">${refId}</b></h3>
        </div>
        <div class="peak-line"><span class="peak-label">峰值</span><strong data-peak="${refPeak}">${refPeak}</strong></div>
        <div class="chart-wrap">${sparkline(refSamples, '#257de0')}</div>
        <div class="card-meta">
          <span class="chip">256 采样 · Int16LE</span>
          <span class="chip num">区间 ${(refId - 1) * SEG_BYTES}–${refId * SEG_BYTES - 1}</span>
          <span class="chip hit">已在会话缓存</span>
        </div>
      </article>

      <article class="seg-card cur-card" data-role="current" data-seg-id="${curId}">
        <div class="card-head">
          <span class="tag current">当前段 · 新选</span>
          <h3>段号 <b data-seg-number="${curId}">${curId}</b></h3>
        </div>
        <div class="peak-line"><span class="peak-label">峰值</span><strong data-peak="${curPeak}">${curPeak}</strong></div>
        <div class="chart-wrap">${sparkline(curSamples, '#f47230')}</div>
        <div class="card-meta">
          <span class="chip">256 采样 · Int16LE</span>
          <span class="chip num">区间 ${(curId - 1) * SEG_BYTES}–${curId * SEG_BYTES - 1}</span>
          <span class="chip hit">已在会话缓存</span>
        </div>
      </article>
    </div>

    <div class="legend">
      <span><i style="background:#257de0"></i>参照段第 ${refId} 段（固定）</span>
      <span><i style="background:#f47230"></i>当前段第 ${curId} 段</span>
      <span><i style="background:#173f34"></i>逐点温差 Δ = 当前 − 参照</span>
    </div>

    <div class="diff-panel">
      <h3>逐点温差（共 ${SAMPLES_PER_SEG} 点，Δ = 当前段采样 − 参照段采样）</h3>
      <div class="diff-summary">
        <div class="stat"><span class="stat-label">最大 Δ</span><strong class="num">${dMax > 0 ? '+' : ''}${dMax}</strong></div>
        <div class="stat"><span class="stat-label">最小 Δ</span><strong class="num">${dMin}</strong></div>
        <div class="stat"><span class="stat-label">零差点数</span><strong class="num">${zeroCount} / ${SAMPLES_PER_SEG}</strong></div>
        <div class="stat"><span class="stat-label">温差合计</span><strong class="num">${diffs.reduce((a, b) => a + b, 0)}</strong></div>
      </div>
      <div class="chart-wrap diff-chart-wrap" id="diff-chart-wrap">
        ${chart.markup}
        <div class="diff-tooltip" id="diff-tip"></div>
      </div>
      <p class="chart-caption">把鼠标移到折线上可逐点查看；也可在顶部「点序定位」输入 0–255 的点号，表格会定位到对应行。</p>
      <div class="table-wrap">
        <table class="diff-table" id="diff-table">
          <thead><tr>
            <th scope="col">点序 i</th>
            <th scope="col">参照第 ${refId} 段</th>
            <th scope="col">当前第 ${curId} 段</th>
            <th scope="col">温差 Δ</th>
          </tr></thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
      <p class="table-foot">每个温差均由原始小端 16 位采样逐点相减得到；正号表示当前段该点温度高于参照段。</p>
    </div>
    <script type="application/json" id="compare-data">${JSON.stringify(payload)}</script>
  </article>`;

  wireDiffChart(diffs, refSamples, curSamples, chart);
}

function setRefChip(id, peak) {
  refChip.classList.add('is-set');
  refChip.dataset.refId = String(id);
  refChipText.innerHTML = `第 <strong class="num">${id}</strong> 段 · 峰值 <strong class="num">${peak}</strong>
    （参照已固定，保留到你选另一段后再次点「固定参照段」主动更换）`;
}

/* 温差图悬停 / 点序定位与表格行联动 */
function wireDiffChart(diffs, refSamples, curSamples, chart) {
  const wrap = view.querySelector('#diff-chart-wrap');
  const svg = wrap.querySelector('svg');
  const hit = svg.querySelector('[data-diff-hit]');
  const tip = wrap.querySelector('#diff-tip');
  const cross = svg.querySelector('[data-xh]');
  const dot = svg.querySelector('[data-xhdot]');
  const { geom: g, lo, hi, W } = chart;

  const rowAt = (i) => view.querySelector(`#diff-table tbody tr[data-i="${i}"]`);
  const clearRowClass = (cls) => view.querySelectorAll(`#diff-table tr.${cls}`).forEach((r) => r.classList.remove(cls));

  function renderMarker(i) {
    const x = xAt(g, i);
    const y = yAt(g, diffs[i], lo, hi);
    cross.setAttribute('x1', x.toFixed(1));
    cross.setAttribute('x2', x.toFixed(1));
    cross.style.display = '';
    dot.setAttribute('cx', x.toFixed(1));
    dot.setAttribute('cy', y.toFixed(1));
    dot.style.display = '';
    const d = diffs[i];
    tip.innerHTML = `点 <b>${i}</b><br>参照 ${refSamples[i]} ｜ 当前 ${curSamples[i]}<br>Δ ${d > 0 ? '+' : ''}${d}`;
    tip.style.display = 'block';
    tip.style.left = `${clamp((x / W) * 100, 13, 87)}%`;
    tip.style.top = '6px';
    tip.style.transform = 'translateX(-50%)';
  }
  function hideMarker() {
    tip.style.display = 'none';
    cross.style.display = 'none';
    dot.style.display = 'none';
  }

  // 输入框定位的点是“钉住”的选择（row-hot，持久）；图表悬停只是临时预览（row-hover），
  // 两者互不清除，避免滚动带来的 mouseleave 把输入定位结果冲掉。
  let pinned = null;
  function hoverPoint(i) {
    clearRowClass('row-hover');
    const row = rowAt(i);
    if (row) row.classList.add('row-hover');
    renderMarker(i);
  }
  function leaveHover() {
    clearRowClass('row-hover');
    if (pinned !== null) renderMarker(pinned);
    else hideMarker();
  }
  function pinPoint(i, { scroll = false } = {}) {
    pinned = i;
    clearRowClass('row-hot');
    const row = rowAt(i);
    if (row) {
      row.classList.add('row-hot');
      if (scroll) row.scrollIntoView({ block: 'nearest' });
    }
    renderMarker(i);
  }

  const indexFromEvent = (ev) => {
    const rect = svg.getBoundingClientRect();
    const userX = ((ev.clientX - rect.left) / rect.width) * W;
    return clamp(Math.round(((userX - g.L) / g.iw) * (SAMPLES_PER_SEG - 1)), 0, SAMPLES_PER_SEG - 1);
  };

  hit.addEventListener('mousemove', (ev) => hoverPoint(indexFromEvent(ev)));
  hit.addEventListener('mouseleave', leaveHover);

  activeDiffChart = { show: (i, opts) => pinPoint(i, opts) };
}

function inspectPointFromInput() {
  if (!activeDiffChart) return;
  const raw = Number(pointInput.value);
  if (!Number.isFinite(raw)) return;
  const i = clamp(Math.trunc(raw), 0, SAMPLES_PER_SEG - 1);
  activeDiffChart.show(i, { scroll: true });
}

/* ---------------- 动作与就绪协议（沿用起始工程的 data-ready 约定） ---------------- */

async function readCurrent() {
  const id = selectedId();
  const { samples, fromCache } = await loadSegment(id);
  renderRead(id, samples, { fromCache, pinned: false });
  report(`已读取第 ${id} 段 · 峰值 ${peakOf(samples)} · 采样正文 ${fromCache ? '0 字节（切回缓存段）' : `${SEG_BYTES} 字节`}`);
}

async function readTail() {
  itemInput.value = String(n);
  await readCurrent();
}

async function pinReference() {
  const id = selectedId();
  const { samples, fromCache } = await loadSegment(id);
  state.refId = id; // 唯一会改变参照的入口：主动点击「固定参照段」
  setRefChip(id, peakOf(samples));
  renderRead(id, samples, { fromCache, pinned: true });
  report(`参照已固定为第 ${id} 段 · 峰值 ${peakOf(samples)}。改选别的段后点「比较两段」；参照在主动更换前一直保留`);
}

async function compareSegments() {
  const curId = selectedId();
  if (state.refId === null) {
    renderNoReference();
    report('尚未固定参照段：请先选一段并点「固定参照段」');
    return;
  }
  const refId = state.refId;
  const [refLoaded, curLoaded] = await Promise.all([loadSegment(refId), loadSegment(curId)]);
  renderCompare(refId, refLoaded.samples, curId, curLoaded.samples);
  report(`比较完成：参照第 ${refId} 段（峰值 ${peakOf(refLoaded.samples)}）对当前第 ${curId} 段（峰值 ${peakOf(curLoaded.samples)}），256 个逐点温差见下表`);
}

let busy = false;
async function runAction(fn) {
  if (busy) return;
  busy = true;
  document.body.dataset.ready = 'busy';
  document.querySelectorAll('.action-btn').forEach((b) => { b.disabled = true; });
  try {
    await fn();
    document.body.dataset.ready = 'yes';
  } catch (err) {
    console.error(err);
    report(err && err.message ? err.message : String(err));
    document.body.dataset.ready = 'error';
  } finally {
    busy = false;
    document.querySelectorAll('.action-btn').forEach((b) => { b.disabled = false; });
  }
}

window.addEventListener('DOMContentLoaded', () => {
  renderWelcome();
  report('选择记录段：可直接「点卷尾 · 末段」，或输入段号后读取');
  $('#b1').classList.add('action-btn');
  $('#b-tail').classList.add('action-btn');
  $('#b2').classList.add('action-btn');
  $('#b3').classList.add('action-btn');
  $('#b1').addEventListener('click', () => runAction(readCurrent));
  $('#b-tail').addEventListener('click', () => runAction(readTail));
  $('#b2').addEventListener('click', () => runAction(pinReference));
  $('#b3').addEventListener('click', () => runAction(compareSegments));
  itemInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); runAction(readCurrent); }
  });
  pointInput.addEventListener('input', inspectPointFromInput);

  // 供独立验收脚本或控制台读取的只读快照；业务界面以 DOM 与 #compare-data 为准。
  window.__kilnRecorder = {
    scale: n,
    selectedId,
    getRefId: () => state.refId,
    cachedSegmentIds: () => Array.from(segmentCache.keys()).sort((a, b) => a - b),
    snapshot: () => (state.lastCompare ? JSON.parse(JSON.stringify(state.lastCompare)) : null),
  };

  document.body.dataset.ready = 'yes';
});
