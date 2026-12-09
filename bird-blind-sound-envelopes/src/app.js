// 鸟鸣盲听波形册
// 数据分层：
//   data/envelopes.bin  48 段 × 32 个区间 uint16 绝对峰值（16 B 头 + 3072 B 正文 = 3088 B），
//                       展开波形册时一次性加载，足够绘制全部缩略图与大图。
//   data/<i>.bin        第 i 段原始 PCM（4096 个 int16 / 8000 Hz / 8192 B），
//                       仅在首次试听第 i 段时按需请求，并按段缓存解码后的 AudioBuffer。
// 状态归属：峰点标记以声段编号 i 为键分别保存（内存 Map + localStorage），
//           当前选中段、播放段都由编号显式驱动，杜绝跨段串位与音画错位。

const MAX = 48;
const BUCKETS = 32;          // 每段 32 个等长区间
const HEADER_SIZE = 16;      // envelopes.bin 头部长度
const SUMMARY_URL = 'data/envelopes.bin';
const audioURL = i => `data/${i}.bin`;
const STORE_KEY = 'bird-blind-envelopes:marks:v1';
const MARK_COLOR = '#d62828';

const $ = sel => document.querySelector(sel);
const params = new URLSearchParams(location.search);
const n = Math.min(MAX, Math.max(1, Math.trunc(Number(params.get('size'))) || MAX));

const item = $('#item');
const valueBox = $('#value');
const statusEl = $('#status');
const grid = $('#album-grid');
const detailCanvas = $('#detail-canvas');
const detailTitle = $('#detail-title');
const detailMark = $('#detail-mark');
const detailPeak = $('#detail-peak');
const detailPlay = $('#detail-play');
const nowPlaying = $('#now-playing');

item.max = String(n);
$('#scale').textContent = `当前规模 ${n} 段 · 每段 32 个峰值`;
performance.setResourceTimingBufferSize(5000);

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
// 当前声段编号永远以输入框为准，并钳制到本次规模范围内。
const currentId = () => clamp(Math.trunc(Number(item.value)) || 1, 1, n);
const report = text => { statusEl.textContent = String(text); };

/* ---------------- 按段保存的峰点标记 ---------------- */

const marks = new Map(); // i -> 区间序号 k（0..31）

function loadMarks() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return;
    const obj = JSON.parse(raw);
    for (const [key, k] of Object.entries(obj)) {
      const i = Number(key), interval = Number(k);
      if (Number.isInteger(i) && i >= 1 && i <= n &&
          Number.isInteger(interval) && interval >= 0 && interval < BUCKETS) {
        marks.set(i, interval);
      }
    }
  } catch {
    // localStorage 不可用时退回纯内存态，本次会话内仍按段保留。
  }
}
function persistMarks() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(Object.fromEntries(marks)));
  } catch { /* 忽略持久化失败 */ }
}
function setMark(i, k) {
  marks.set(i, k);
  persistMarks();
  document.body.dataset.markedSegments = String(marks.size);
}
loadMarks();
document.body.dataset.current = String(currentId());
document.body.dataset.markedSegments = String(marks.size);

/* ---------------- 紧凑波形摘要 ---------------- */

let summary = null;      // Uint16Array[48]，每项 32 个峰值
let summaryBytes = 0;

async function loadSummary() {
  if (summary) return summary;
  const response = await fetch(SUMMARY_URL, { cache: 'no-store' });
  if (!response.ok) throw new Error(`波形摘要读取失败（HTTP ${response.status}）`);
  const buffer = await response.arrayBuffer();
  summaryBytes = buffer.byteLength;
  if (buffer.byteLength < HEADER_SIZE + MAX * BUCKETS * 2) {
    throw new Error('波形摘要长度不足');
  }
  const view = new DataView(buffer);
  const magic = String.fromCharCode(...new Uint8Array(buffer, 0, 4));
  if (magic !== 'BEN1') throw new Error('波形摘要格式无法识别');
  const count = view.getUint16(6, true);
  const buckets = view.getUint16(8, true);
  if (count < n || buckets !== BUCKETS) throw new Error('波形摘要规模与页面 size 不符');
  summary = [];
  let offset = HEADER_SIZE;
  for (let i = 0; i < count; i++) {
    const row = new Uint16Array(BUCKETS);
    for (let k = 0; k < BUCKETS; k++) row[k] = view.getUint16(offset + k * 2, true);
    offset += BUCKETS * 2;
    summary.push(row);
  }
  return summary;
}

/* ---------------- 波形与峰标绘制 ---------------- */

function drawBars(ctx, peaks, width, height, slot) {
  const mid = height / 2;
  const barWidth = slot * 0.72;
  ctx.fillStyle = '#527c68';
  for (let k = 0; k < BUCKETS; k++) {
    // 沿用原始几何：48px 高画布下峰值 24000 → 半高 24px。
    const halfHeight = (peaks[k] / 1000) * (height / 48);
    const x = k * slot + (slot - barWidth) / 2;
    ctx.fillRect(x, mid - halfHeight, barWidth, halfHeight * 2);
  }
}

function drawMarker(ctx, k, width, height, slot) {
  const x = k * slot + slot / 2;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.strokeStyle = 'rgba(255,255,255,0.9)';
  ctx.lineWidth = Math.max(3, slot * 0.18);
  ctx.beginPath(); ctx.moveTo(x, 1); ctx.lineTo(x, height - 1); ctx.stroke();
  ctx.strokeStyle = MARK_COLOR;
  ctx.lineWidth = Math.max(1.5, slot * 0.09);
  ctx.beginPath(); ctx.moveTo(x, 1); ctx.lineTo(x, height - 1); ctx.stroke();
  ctx.fillStyle = MARK_COLOR;
  const flag = Math.max(5, height * 0.09);
  ctx.beginPath();
  ctx.moveTo(x - slot * 0.24, 0);
  ctx.lineTo(x + slot * 0.24, 0);
  ctx.lineTo(x, flag);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function paintCanvas(canvas, i, large) {
  const width = large ? 640 : 128;
  const height = large ? 160 : 48;
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = '#fbfdfc';
  ctx.fillRect(0, 0, width, height);
  const slot = width / BUCKETS;
  const peaks = summary ? summary[i - 1] : null;
  if (peaks) {
    drawBars(ctx, peaks, width, height, slot);
    const k = marks.get(i); // 只画属于第 i 段自己的标记
    if (k != null) drawMarker(ctx, k, width, height, slot);
  } else {
    ctx.fillStyle = '#8aa398';
    ctx.font = `${large ? 16 : 8}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillText('待加载摘要', width / 2, height / 2 + (large ? 6 : 3));
  }
}

/* ---------------- 相册卡片与当前段详情 ---------------- */

const cards = new Map();

function buildAlbum() {
  grid.replaceChildren();
  cards.clear();
  for (let i = 1; i <= n; i++) {
    const card = document.createElement('article');
    card.className = 'card';
    card.dataset.i = String(i);

    const head = document.createElement('div');
    head.className = 'card-head';
    const title = document.createElement('span');
    title.textContent = `第 ${i} 段`;
    const badge = document.createElement('span');
    badge.className = 'badge mark-badge';
    head.append(title, badge);

    const canvas = document.createElement('canvas');
    canvas.className = 'thumb';
    canvas.width = 128;
    canvas.height = 48;
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', `第 ${i} 段 32 区间波形缩略图，点击选中`);
    canvas.title = `第 ${i} 段：点击在上方大图查看/标记`;
    canvas.addEventListener('click', () => selectSegment(i));

    const actions = document.createElement('div');
    actions.className = 'card-actions';
    const playButton = document.createElement('button');
    playButton.type = 'button';
    playButton.textContent = '试听';
    playButton.setAttribute('aria-label', `试听第 ${i} 段原声`);
    playButton.addEventListener('click', event => {
      event.stopPropagation();
      playSegment(i);
    });
    const intervalTag = document.createElement('span');
    intervalTag.className = 'card-k';
    actions.append(playButton, intervalTag);

    card.append(head, canvas, actions);
    card.addEventListener('click', () => selectSegment(i));
    grid.append(card);
    cards.set(i, { card, badge, canvas, intervalTag });
    paintCanvas(canvas, i, false);
    updateCardBadge(i);
  }
}

function updateCardBadge(i) {
  const ref = cards.get(i);
  if (!ref) return;
  const k = marks.get(i);
  ref.badge.textContent = k == null ? '未标记' : `峰点区间 ${k}`;
  ref.badge.classList.toggle('marked', k != null);
  ref.intervalTag.textContent = k == null ? '' : `k=${k}`;
  ref.card.classList.toggle('current', i === currentId());
  paintCanvas(ref.canvas, i, false);
}

function renderDetail() {
  const i = currentId();
  detailTitle.textContent = `第 ${i} 段${summary ? ` · 共 ${n} 段` : ''}`;
  const k = marks.get(i);
  detailMark.textContent = k == null ? '未标记峰点' : `峰点标记 · 区间 ${k}`;
  detailMark.classList.toggle('marked', k != null);
  detailPlay.textContent = `试听第 ${i} 段`;
  if (summary) {
    const peaks = summary[i - 1];
    const max = Math.max(...peaks);
    const strongest = peaks.indexOf(max);
    detailPeak.textContent = k == null
      ? `本段最强峰值 ${max}（区间 ${strongest}）`
      : `标记区间 ${k} 峰值 ${peaks[k]}；本段最强 ${max}（区间 ${strongest}）`;
  } else {
    detailPeak.textContent = '展开波形册后显示峰值读数';
  }
  paintCanvas(detailCanvas, i, true);
  for (const [cardIndex, ref] of cards) {
    ref.card.classList.toggle('current', cardIndex === i);
  }
  document.body.dataset.current = String(i);
}

function selectSegment(i) {
  const next = clamp(i, 1, n);
  item.value = String(next);
  renderDetail();
  updateCardBadge(next);
  const k = marks.get(next);
  report(`选中 第 ${next} 段` + (k == null ? ' · 尚未标记峰点' : ` · 峰点区间 ${k}`));
}

/* ---------------- 标记动作（输入框按钮 / 大图点选） ---------------- */

function markSegment(i, k, source) {
  setMark(i, k);
  updateCardBadge(i);
  renderDetail();
  const peak = summary ? summary[i - 1][k] : null;
  report(`${source === 'canvas' ? '已在波形上标记' : '已标记'} 第 ${i} 段 · 峰点区间 ${k}` +
    (peak == null ? '' : `（该区间峰值 ${peak}）`));
}

function markFromInput() {
  const i = currentId();
  const raw = valueBox.value.trim();
  if (!/^-?\d+$/.test(raw)) {
    throw new Error(`峰点区间必须是 0–${BUCKETS - 1} 的整数，收到「${raw || '空'}」`);
  }
  const k = Number(raw);
  if (!Number.isInteger(k) || k < 0 || k >= BUCKETS) {
    throw new Error(`峰点区间超出范围：需为 0–${BUCKETS - 1}，收到 ${k}`);
  }
  markSegment(i, k, 'button');
}

// 点击大图：把指针位置映射到 32 个区间之一（按内容盒尺寸换算，兼容 CSS 缩放与边框）。
detailCanvas.addEventListener('click', event => {
  const i = currentId();
  const rect = detailCanvas.getBoundingClientRect();
  const borderLeft = detailCanvas.clientLeft || 0;
  const xBitmap = (event.clientX - rect.left - borderLeft) * (detailCanvas.width / detailCanvas.clientWidth);
  const k = clamp(Math.floor(xBitmap / (detailCanvas.width / BUCKETS)), 0, BUCKETS - 1);
  markSegment(i, k, 'canvas');
});

/* ---------------- 按需原声播放（按段缓存，绝不整册预取） ---------------- */

const audioCache = new Map(); // i -> AudioBuffer
let audioContext = null;
let currentSource = null;
let playingId = null;

function ensureAudioContext() {
  if (!audioContext) {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    audioContext = new Ctor();
  }
  return audioContext;
}

async function fetchSegmentAudio(i) {
  if (audioCache.has(i)) return audioCache.get(i);
  const response = await fetch(audioURL(i), { cache: 'no-store' });
  if (!response.ok) throw new Error(`第 ${i} 段原声读取失败（HTTP ${response.status}）`);
  const pcm = new Int16Array(await response.arrayBuffer());
  const ctx = ensureAudioContext();
  const buffer = ctx.createBuffer(1, pcm.length, 8000);
  const channel = buffer.getChannelData(0);
  for (let j = 0; j < pcm.length; j++) channel[j] = pcm[j] / 32768;
  audioCache.set(i, buffer);
  return buffer;
}

function stopPlayback() {
  if (currentSource) {
    try {
      currentSource.onended = null;
      currentSource.stop();
    } catch { /* 已停止 */ }
    currentSource = null;
  }
  playingId = null;
  document.body.dataset.playing = '';
  nowPlaying.textContent = '已停止试听';
}

async function playSegment(i) {
  const target = clamp(i, 1, n);
  item.value = String(target);
  renderDetail();
  updateCardBadge(target);

  const ctx = ensureAudioContext();
  if (ctx.state === 'suspended') await ctx.resume();
  stopPlayback(); // 切段时先停旧源，避免两段声音叠加或“听到的是上一段”。

  const buffer = await fetchSegmentAudio(target);
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.connect(ctx.destination);
  currentSource = source;
  playingId = target;
  document.body.dataset.playing = String(target);
  nowPlaying.textContent =
    `正在试听 第 ${target} 段 · ${audioURL(target)} · ${buffer.length} 采样 / ${buffer.sampleRate} Hz`;
  source.onended = () => {
    if (currentSource === source) {
      currentSource = null;
      playingId = null;
      document.body.dataset.playing = '';
      nowPlaying.textContent = `第 ${target} 段播放结束`;
    }
  };
  source.start();

  const k = marks.get(target);
  report(`试听 第 ${target} 段 · ${audioURL(target)}` +
    (k == null ? ' · 本段尚未标记' : ` · 峰点区间 ${k}`));
}

/* ---------------- 展开波形册动作 ---------------- */

async function openAlbum() {
  await loadSummary();
  buildAlbum();
  renderDetail();
  report(`波形册已展开：显示 ${n} 段 × ${BUCKETS} 区间；摘要 ${summaryBytes} 字节` +
    `（48 段峰值正文 ${MAX * BUCKETS * 2} 字节）；原始音频未下载，试听时才按需请求`);
}

/* ---------------- 按钮与就绪协议（保留 body[data-ready] 供自动化观测） ---------------- */

function bindAction(id, action) {
  $(id).addEventListener('click', async () => {
    document.body.dataset.ready = 'busy';
    try {
      await action();
      document.body.dataset.ready = 'yes';
    } catch (error) {
      report(error && error.message ? error.message : String(error));
      document.body.dataset.ready = 'error';
      console.error(error);
    }
  });
}

window.addEventListener('DOMContentLoaded', () => {
  try {
    item.addEventListener('input', () => renderDetail());
    item.addEventListener('change', () => selectSegment(currentId()));
    valueBox.addEventListener('keydown', event => {
      if (event.key === 'Enter') $('#b3').click();
    });
    detailPlay.addEventListener('click', () => playSegment(currentId()));
    bindAction('#b1', openAlbum);
    bindAction('#b2', () => playSegment(currentId()));
    bindAction('#b3', markFromInput);
    bindAction('#b4', () => { stopPlayback(); report('已停止试听'); });
    renderDetail();
    report('每段含 32 个等长区间；先展开波形册浏览摘要，标记按段保存，试听按需加载原声');
    document.body.dataset.ready = 'yes';
  } catch (error) {
    report(error && error.message ? error.message : String(error));
    document.body.dataset.ready = 'error';
    console.error(error);
  }
});

// 供自动化/复核读取的只读观测钩子（不参与业务逻辑）。
window.__birdBook = {
  n,
  marks: () => Object.fromEntries(marks),
  current: currentId,
  hasSummary: () => summary != null,
  summaryBytes: () => summaryBytes,
  playing: () => playingId,
  audioSum: i => {
    const buffer = audioCache.get(i == null ? currentId() : i);
    if (!buffer) return null;
    const channel = buffer.getChannelData(0);
    let sum = 0;
    for (let j = 0; j < channel.length; j++) sum += Math.round(channel[j] * 32768);
    return sum;
  },
};
