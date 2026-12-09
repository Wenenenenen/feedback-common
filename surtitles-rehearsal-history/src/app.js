// 字幕走台定位台
//
// 状态分离：
//   current —— 当前走字位置，排练走字时逐帧变化；
//   anchor  —— 返场点，只能由“按条号定点”显式设置，走字、浏览器后退/前进都不会改动它。
//
// 浏览记录模型：
//   1. 排练走字的每一帧只是临时位置，用 history.replaceState 在同一个历史项内更新，
//      完整走过 120 条也不增加浏览记录项；
//   2. 手动“定为返场点”用 history.pushState 保留一条导航边界，一次后退即回到定点前的页面；
//   3. “回到返场点”只把当前视图与当前历史项同步回定点地址，不再新增历史项；
//   4. 定点地址形如 /?size=120#60（也兼容 #point=60），交给另一台设备打开时，
//      页面直接落到该条台词，并把它作为这台设备上的返场点。

const MAX_LINES = 120;
const FRAME_INTERVAL_MS = 12;

const PHASES = ['灯起', '候场', '转场', '落幕'];
const ROLES = ['领演', '场记', '灯控', '排练员'];
const CUE_LINES = [
  '灯光先压到三成，等锣点再起。',
  '这句台词尾音留半拍，别抢。',
  '第三幕的脚步踩在转场锣上。',
  '话筒晚两秒关，留住环境声。',
  '台口追光跟着人走，别照空。',
  '候场时把水放下，双手自然垂。',
  '这一段对白之间留一次呼吸。',
  '字幕比人声早半拍出来。',
  '落幕前最后一句要放慢。',
  '侧幕的道具提前摸到位置。',
  '转场幕布走匀速，不要猛拉。',
  '合唱进来时手势给清楚。',
  '这段独白看着观众席中段说。',
  '耳返音量减小一档，听现场。',
  '换景的脚步声和台词错开。',
  '结尾灯暗到全黑再停两秒。',
];

const $ = (selector) => document.querySelector(selector);
const view = $('#view');
const itemInput = $('#item');
const valueInput = $('#value');
const statusEl = $('#status');
const scaleEl = $('#scale');
const anchorInfo = $('#anchor-info');
const shareUrlInput = $('#share-url');
const shareOpenLink = $('#share-open');
const copyHint = $('#copy-hint');
const actionButtons = [...document.querySelectorAll('[data-action]')];

// size 只接受 1..120；缺省或非法时按满额 120 处理（与初始版本口径一致）。
const requestedSize = Number(new URLSearchParams(location.search).get('size')) || MAX_LINES;
const n = Math.min(MAX_LINES, Math.max(1, Math.trunc(requestedSize)));

const clampLine = (value) => Math.max(1, Math.min(n, Math.trunc(Number(value)) || 1));
const typedLine = () => clampLine(itemInput.value);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 解析地址里的条号：兼容裸哈希 #60 与显式定点写法 #point=60 / #anchor=60。
function lineFromHash(hash = location.hash) {
  const raw = String(hash || '').replace(/^#/, '').trim();
  if (!raw) return null;
  const named = /^(?:point|anchor|dingdian|spot)\s*[=:]\s*(\d+)$/i.exec(raw);
  const digits = named ? named[1] : (/^\d+$/.test(raw) ? raw : null);
  return digits === null ? null : clampLine(digits);
}

const openingLine = lineFromHash() ?? 1;
let current = openingLine; // 当前走字位置
let anchor = openingLine; // 返场点（独立于 current，走字不修改）
let walkGeneration = 0;   // 走字轮次，用于让过期的走字循环停下来

function phaseOf(line) {
  return PHASES[line % PHASES.length];
}

function cueDetail(line) {
  return {
    role: ROLES[(line - 1) % ROLES.length],
    text: CUE_LINES[(line - 1) % CUE_LINES.length],
    beat: 1 + (line % 3),
  };
}

function report(text) {
  statusEl.textContent = String(text);
}

function anchorUrl(line = anchor) {
  return `${location.origin}${location.pathname}${location.search}#${line}`;
}

// 刷新返场点标识与定点地址框；只反映 anchor，绝不反映走字 current。
function renderAnchorChrome() {
  anchorInfo.textContent = `返场点：第 ${anchor} 条`;
  anchorInfo.dataset.line = String(anchor);
  shareUrlInput.value = anchorUrl(anchor);
  if (shareOpenLink) shareOpenLink.href = anchorUrl(anchor);
}

// 渲染某一条台词。保持初始版本的业务文案「K 幕词 · 阶段」与 #status「当前 K」。
function renderLine(line) {
  current = clampLine(line);
  view.replaceChildren();

  const article = document.createElement('article');
  article.dataset.line = String(current);

  const title = document.createElement('p');
  title.className = 'cue-title';
  title.textContent = `${current} 幕词 · ${phaseOf(current)}`;

  const detail = cueDetail(current);
  const meta = document.createElement('p');
  meta.className = 'cue-meta';
  meta.textContent = `第 ${current} / ${n} 条 · ${detail.role}：${detail.text}（第 ${detail.beat} 拍进）`;

  const mark = document.createElement('p');
  const atAnchor = current === anchor;
  mark.className = `cue-anchor-mark${atAnchor ? ' is-point' : ''}`;
  mark.textContent = atAnchor
    ? '◆ 本条就是返场点'
    : `返场点固定在第 ${anchor} 条，走字不会移动它`;

  article.append(title, meta, mark);
  view.append(article);

  report(`当前 ${current}`);
  renderAnchorChrome();
}

function setBusy(busy) {
  document.body.dataset.ready = busy ? 'busy' : document.body.dataset.ready === 'error' ? 'error' : 'yes';
  for (const btn of actionButtons) btn.disabled = busy;
}

// 动作 1：从第 1 条完整走到第 n 条。
// 每一帧都 replaceState 到同一个历史项，临时位置不进浏览记录；anchor 保持不变。
async function walkThrough() {
  const generation = ++walkGeneration;
  for (let line = 1; line <= n; line += 1) {
    if (generation !== walkGeneration) return; // 已有新一轮操作，旧循环退出
    renderLine(line);
    history.replaceState({ cue: line }, '', `#${line}`);
    await sleep(FRAME_INTERVAL_MS);
  }
  if (generation === walkGeneration) {
    renderLine(n); // 结束停在末条，状态文案保持「当前 n」
  }
}

// 动作 2：按编号把当前输入的条号定为返场点，并 push 一条导航边界。
function setAnchor() {
  const line = typedLine();
  anchor = line; // 唯一的显式定点入口之一（另一处是打开定点地址时的初始载入）
  renderLine(anchor);
  history.pushState({ cue: anchor, anchor: anchor }, '', `#${anchor}`);
  copyHint.textContent = `已把第 ${anchor} 条定为返场点；按一次浏览器后退可回到定点前的页面。`;
}

// 动作 3：回跳到返场点。同步当前历史项的地址，但不新增历史项。
function jumpToAnchor() {
  renderLine(anchor);
  history.replaceState({ cue: anchor, anchor: anchor }, '', `#${anchor}`);
  copyHint.textContent = `已回到返场点第 ${anchor} 条；定点地址仍是 ${anchorUrl(anchor)}`;
}

// 动作 4：复制定点地址。剪贴板 API 不可用时回退到选中地址框 + execCommand。
async function copyAnchorUrl() {
  const url = anchorUrl(anchor);
  shareUrlInput.value = url;
  let copied = false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(url);
      copied = true;
    }
  } catch {
    copied = false;
  }
  if (!copied) {
    shareUrlInput.focus();
    shareUrlInput.select();
    try {
      copied = document.execCommand('copy');
    } catch {
      copied = false;
    }
  }
  copyHint.textContent = copied
    ? `定点地址已复制：${url}（可在另一台设备直接打开）`
    : '自动复制不可用，请选中地址框中的定点地址手动复制。';
  report(copied ? `已复制定点地址：第 ${anchor} 条` : `定点地址已在地址框中：第 ${anchor} 条`);
}

// 浏览器后退/前进：只切换当前走字视图到目标历史项对应的条号，
// 不修改独立的返场点 anchor。
function syncFromHistory() {
  const stateLine = Number(history.state && history.state.cue);
  const line = Number.isFinite(stateLine) && stateLine > 0 ? stateLine : (lineFromHash() ?? 1);
  renderLine(clampLine(line));
}

function boot() {
  itemInput.max = String(n);
  itemInput.value = String(openingLine);
  scaleEl.textContent = `当前规模 ${n}`;
  valueInput.value = valueInput.value || '1';

  // 让初始历史项携带可渲染状态；replaceState 不增加浏览记录项。
  history.replaceState({ cue: current }, '', location.href);

  renderLine(current);
  renderAnchorChrome();

  window.addEventListener('popstate', syncFromHistory);
  window.addEventListener('hashchange', () => {
    const line = lineFromHash();
    if (line !== null && line !== current) renderLine(line);
  });

  // 在编号框里按回车等价于点击“定为返场点”。
  itemInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      $('#b2').click();
    }
  });

  const handlers = {
    b1: walkThrough,
    b2: setAnchor,
    b3: jumpToAnchor,
    b4: copyAnchorUrl,
  };
  for (const [id, handler] of Object.entries(handlers)) {
    $('#' + id).addEventListener('click', async () => {
      setBusy(true);
      try {
        await handler();
        document.body.dataset.ready = 'yes';
      } catch (err) {
        report(err && err.message ? err.message : String(err));
        document.body.dataset.ready = 'error';
        console.error(err);
      } finally {
        setBusy(false);
      }
    });
  }

  // 便于自动化验收只读核对内部状态（不影响任何行为）。
  window.__cueDesk = Object.freeze({
    n,
    get current() { return current; },
    get anchor() { return anchor; },
    url: () => anchorUrl(anchor),
  });

  document.body.dataset.ready = 'yes';
}

window.addEventListener('DOMContentLoaded', () => {
  try {
    boot();
  } catch (err) {
    report(err && err.message ? err.message : String(err));
    document.body.dataset.ready = 'error';
    console.error(err);
  }
});
