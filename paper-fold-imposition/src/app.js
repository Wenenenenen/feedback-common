/*
 * 装订折手拼版台
 *
 * 采用「一张印张 = 折一次 = 4 页」的折手拼版（n 张印张共 4n 页，套叠成册）：
 *
 *   第 i 张（i = 1 为最外层）：
 *     高页 p = 4n - 2i + 2      低页 q = 2i - 1
 *     正面 = [p, q]             背面 = [q + 1, p - 1] = [2i, 4n - 2i + 1]
 *
 * 例如 n = 36：第 1 张 正面 [144, 1]、背面 [2, 143]；第 36 张 正面 [74, 71]、背面 [72, 73]。
 * 四页恰好覆盖 1..4n 且各出现一次。
 *
 * 三条不变量：
 * 1. 页码归属只由 (n, i) 决定，与翻面方向无关 —— 切换长短边不改变这张纸含哪四页。
 * 2. 书脊侧（装订边）只有一个真源 spineOfFace()：
 *      正面恒在左；
 *      长边翻面时背面与正面同向，书脊仍在左；
 *      短边翻面时整张纸转了 180°，背面书脊换到右。
 *    正面、背面、索引、切换动作都读这一个函数，两面永远同步，不会再出现
 *    「背面装订边和正面方向对不上」。
 * 3. 翻面方向只决定背面排布：长边翻面背面按 [q+1, p−1] 排，短边翻面镜像成 [p−1, q+1]；
 *    再切一次必然回到原样。四个页码与书脊侧在两次切换后完全复原。
 *
 * 当前选择的印张保存在 state.sheet，任何重绘、切换方向、展开折手都不会丢。
 *
 * 完整正反面打印框永远只有 2 个 iframe（当前印张的正、背各一）；
 * 其余印张只以文字索引列出（页码 + 书脊侧），规模再大也不增加打印框，内存恒定。
 */

const MAX = 36;
const $ = (sel) => document.querySelector(sel);

const el = {
  view: $('#view'),
  item: $('#item'),
  value: $('#value'),
  scale: $('#scale'),
  status: $('#status'),
  direction: $('#direction'),
  frameCount: $('#frameCount'),
  currentTitle: $('#currentTitle'),
  frontFrame: $('#frontFrame'),
  backFrame: $('#backFrame'),
  frontLabel: $('#frontLabel'),
  backLabel: $('#backLabel'),
  frameNote: $('#frameNote'),
};

const params = new URLSearchParams(location.search);

const state = {
  n: clampInt(params.get('size'), 1, MAX, MAX),
  sheet: 1,
  dir: '长边',
};

function clampInt(raw, lo, hi, fallback) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return fallback;
  const x = Math.trunc(Number(raw));
  return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : fallback;
}

/* ---------------- 排版计算 ---------------- */

/** 第 i 张印张固定的四个页码（与翻面方向无关）。 */
function pagesOf(i) {
  const high = 4 * state.n - 2 * i + 2;
  const low = 2 * i - 1;
  return { high, low, front: [high, low], back: [low + 1, high - 1] };
}

/** 书脊侧的唯一真源：只由「哪一面 + 翻面方向」决定。 */
function spineOfFace(face, dir = state.dir) {
  if (face === 'front') return '左';
  return dir === '长边' ? '左' : '右';
}

/**
 * 当前翻面方向下第 i 张印张的实际排布。
 * 页码集合不变；短边翻面把背面整体镜像，书脊侧随之换到右。
 */
function layoutOf(i) {
  const { front, back } = pagesOf(i);
  const isLong = state.dir === '长边';
  return {
    front: front.slice(),
    back: isLong ? back.slice() : [back[1], back[0]],
    frontSpine: spineOfFace('front'),
    backSpine: spineOfFace('back'),
  };
}

/* ---------------- 打印框（只为当前印张渲染，共 2 个） ---------------- */

function pageCell(page) {
  return `<div class="pg"><b>${page}</b><small>${page % 2 === 1 ? '奇数页' : '偶数页'}</small></div>`;
}

function frameDoc(pair, faceLabel, spine, sheet, dir) {
  const edge = spine === '左' ? 'spine-left' : 'spine-right';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
    *{box-sizing:border-box}html,body{height:100%}body{margin:0;font-family:system-ui,"PingFang SC",sans-serif;background:#fbfaf6;color:#20382f;display:flex;flex-direction:column}
    .spread{flex:1;display:grid;grid-template-columns:1fr 1fr;min-height:0}
    .spread.spine-left{border-left:7px solid #c2553f}
    .spread.spine-right{border-right:7px solid #c2553f}
    .pg{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;padding:6px;border:1px solid #e4ded1;margin:4px;border-radius:4px}
    b{font-size:44px;line-height:1;font-variant-numeric:tabular-nums}
    small{color:#5b7068;font-size:11px}
    .cap{font-size:12px;text-align:center;padding:5px;background:#eef6f2;border-top:1px solid #cfdcd5;color:#173f34}
  </style></head><body>
    <div class="spread ${edge}">${pageCell(pair[0])}${pageCell(pair[1])}</div>
    <div class="cap">第 ${sheet} 张 · ${faceLabel} · 书脊在${spine} · ${dir}翻面 · 页码 ${pair.join(' ｜ ')}</div>
  </body></html>`;
}

function paintFrames() {
  const L = layoutOf(state.sheet);
  el.currentTitle.textContent = `第 ${state.sheet} 张 / 共 ${state.n} 张`;
  // 复用固定的两个 iframe，只换 srcdoc；任何时候都不新建打印框。
  el.frontFrame.srcdoc = frameDoc(L.front, '正面', L.frontSpine, state.sheet, state.dir);
  el.backFrame.srcdoc = frameDoc(L.back, '背面', L.backSpine, state.sheet, state.dir);
  el.frontLabel.textContent = `正面 · ${L.front.join(' ｜ ')} · 书脊${L.frontSpine}`;
  el.backLabel.textContent = `背面 · ${L.back.join(' ｜ ')} · 书脊${L.backSpine}`;
  el.frameNote.textContent =
    (state.dir === '长边'
      ? '长边翻面：背面与正面同向，两面书脊都在左。'
      : '短边翻面：纸转了 180°，背面镜像且书脊换到右。') +
    ' 正背四个页码始终不变，再切一次即复原。';
  el.frameCount.textContent = String(document.querySelectorAll('iframe').length);

  // 供浏览器核对。
  document.body.dataset.frontPages = L.front.join(',');
  document.body.dataset.backPages = L.back.join(',');
  document.body.dataset.frontSpine = L.frontSpine;
  document.body.dataset.backSpine = L.backSpine;
  document.body.dataset.direction = state.dir;
  document.body.dataset.sheet = String(state.sheet);
}

/* ---------------- 文字索引（其余印张） ---------------- */

function indexRow(i) {
  const L = layoutOf(i);
  const row = document.createElement('article');
  if (i === state.sheet) row.className = 'current';
  row.dataset.sheet = String(i);
  row.dataset.front = L.front.join(',');
  row.dataset.back = L.back.join(',');
  row.dataset.backSpine = L.backSpine;

  const no = document.createElement('span');
  no.className = 'no';
  no.textContent = `第 ${i} 张`;

  // 足以识别的索引：正背四个页码，以及背面书脊侧。
  const idx = document.createElement('span');
  idx.className = 'idx';
  idx.textContent =
    `正 ${L.front.join(' ｜ ')}（书脊${L.frontSpine}）　` +
    `背 ${L.back.join(' ｜ ')}（书脊${L.backSpine}）`;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = i === state.sheet ? '当前' : '查看';
  btn.setAttribute('aria-label', `查看第 ${i} 张`);
  btn.addEventListener('click', () => {
    selectSheet(i);
    render();
    el.view.querySelector('article.current')?.scrollIntoView({ block: 'nearest' });
    report(`印张 ${i}：正 ${L.front.join(' ｜ ')} 书脊${L.frontSpine} · ` +
      `背 ${L.back.join(' ｜ ')} 书脊${L.backSpine}。`);
  });

  row.append(no, idx, btn);
  return row;
}

function paintIndex() {
  const frag = document.createDocumentFragment();
  for (let i = 1; i <= state.n; i++) frag.append(indexRow(i));
  el.view.replaceChildren(frag);
}

/* ---------------- 选择与状态 ---------------- */

function report(text) {
  el.status.textContent = String(text);
}

/** 统一设置当前印张，并同步编号输入框（选择唯一真源在 state）。 */
function selectSheet(i) {
  state.sheet = clampInt(i, 1, state.n, state.sheet);
  el.item.value = String(state.sheet);
}

function render() {
  state.n = clampInt(state.n, 1, MAX, MAX);
  state.sheet = clampInt(state.sheet, 1, state.n, 1);
  el.item.max = String(state.n);
  el.item.value = String(state.sheet);
  el.value.value = String(state.n);
  el.direction.textContent = state.dir;
  el.scale.textContent = `当前规模：${state.n} 张印张（共 ${4 * state.n} 页）· 完整打印框至多 2 个，其余为文字索引`;
  paintFrames();
  paintIndex();
}

/** 动作开始前先把编号框里的值收进选择，避免用户已输入却被重绘覆盖。 */
function captureInput() {
  selectSheet(el.item.value);
}

const actions = [
  // 1 · 展开折手：列出全部印张索引，保持当前选择。
  () => {
    captureInput();
    render();
    report(`已展开 ${state.n} 张印张的折手索引；当前查看第 ${state.sheet} 张，方向 ${state.dir}。`);
  },
  // 2 · 翻查指定印张：读取编号、更新选择、滚动到该张。
  () => {
    captureInput();
    render();
    el.view.querySelector('article.current')?.scrollIntoView({ block: 'nearest' });
    const L = layoutOf(state.sheet);
    report(`印张 ${state.sheet}：正 ${L.front.join(' ｜ ')} 书脊${L.frontSpine} · ` +
      `背 ${L.back.join(' ｜ ')} 书脊${L.backSpine}（${state.dir}翻面）。`);
  },
  // 3 · 切换长短边翻面：只改方向，四页页码与当前选择都保留，两面同步重算。
  () => {
    captureInput();
    state.dir = state.dir === '长边' ? '短边' : '长边';
    render();
    const L = layoutOf(state.sheet);
    report(`已切换到${state.dir}翻面：第 ${state.sheet} 张 正 ${L.front.join(' ｜ ')} 书脊${L.frontSpine} · ` +
      `背 ${L.back.join(' ｜ ')} 书脊${L.backSpine}。`);
  },
];

/* ---------------- 绑定与启动 ---------------- */

function commitScaleFromInput() {
  state.n = clampInt(el.value.value, 1, MAX, state.n);
  state.sheet = clampInt(state.sheet, 1, state.n, 1);
  const url = new URL(location.href);
  url.searchParams.set('size', String(state.n));
  history.replaceState(null, '', url);
  render();
  report(`规模改为 ${state.n} 张印张（共 ${4 * state.n} 页），当前查看第 ${state.sheet} 张。`);
}

async function boot() {
  el.value.min = '1';
  el.value.max = String(MAX);
  el.item.min = '1';

  for (let k = 0; k < actions.length; k++) {
    $(`#b${k + 1}`).addEventListener('click', async () => {
      document.body.dataset.ready = 'busy';
      try {
        await actions[k]();
        document.body.dataset.ready = 'yes';
      } catch (err) {
        report(err && err.message ? err.message : String(err));
        document.body.dataset.ready = 'error';
        console.error(err);
      }
    });
  }

  el.item.addEventListener('change', () => {
    selectSheet(el.item.value);
    render();
  });
  el.value.addEventListener('change', commitScaleFromInput);

  render();

  // 便于浏览器端核对状态。
  window.__paperFold = {
    state,
    pagesOf,
    layoutOf,
    spineOfFace,
    selectSheet,
    render,
    setDirection(dir) {
      state.dir = dir === '短边' ? '短边' : '长边';
      render();
    },
  };
  document.body.dataset.ready = 'yes';
}

window.addEventListener('DOMContentLoaded', () => {
  boot().catch((err) => {
    report(err && err.message ? err.message : String(err));
    document.body.dataset.ready = 'error';
    console.error(err);
  });
});
