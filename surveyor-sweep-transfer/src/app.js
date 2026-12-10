// 测绘断面工作台
//
// 业务约束：
//   1. 32 道断面（每道 1024 个四字节高程值）在页面内一次性载入；
//      重算某一道时，只把这一道的 4096 字节原始高程交给 Web Worker（后台计算），
//      绝不再把整带 32 道（131072 字节）复制给后台。
//   2. 每道结果列出中位高程、最高点号，以及相对“钉选基准断面”的中位高差；
//      未钉选时高差显示 “—”。
//   3. 钉选基准只在当前带内有效：同一带连续重算保留基准；
//      点击“载入断面带”换带后清空基准、清空结果区，旧带点号不得混入新带。
//   4. 重算与换带并发时，用带次/请求代次丢弃在途旧响应，防止旧带结果写回新带。

const MAX_SECTIONS = 32;
const POINTS_PER_SECTION = 1024;

const $ = (selector) => document.querySelector(selector);
const view = $('#view');
const statusBox = $('#status');
const itemInput = $('#item');
const scaleBox = $('#scale');

const params = new URLSearchParams(location.search);
const sectionCount = Math.min(
  MAX_SECTIONS,
  Math.max(1, Math.trunc(Number(params.get('size'))) || MAX_SECTIONS),
);

// 合成样本口径与出题脚本一致：第 i 道第 j 个测点 = (i*7 + j*3 + 带号) % 97，j 从 1 开始。
const makeRows = (count, fn) => Array.from({ length: count }, (_, index) => fn(index + 1));

const selectedSection = () =>
  Math.max(1, Math.min(sectionCount, Math.trunc(Number(itemInput.value)) || 1));

const report = (text) => {
  statusBox.textContent = String(text);
};

// 中位数只可能是整数或 .5（合成值均为整数），统一去掉浮点尾差与多余的 .0。
const formatNumber = (value) => {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? '0' : String(rounded);
};

itemInput.max = String(sectionCount);
scaleBox.textContent = `当前规模 ${sectionCount}`;
performance.setResourceTimingBufferSize(5000);

// ---- 当前带状态 -----------------------------------------------------------
let bandVersion = 0; // 带号：每次“载入断面带” +1，同时决定合成数据版本
let band = []; // 当前带全部断面（只留在页面内存，不整体发送给后台）
const results = new Map(); // 断面号 -> { med, peak }，同带重算就地更新、旧道结果保留
let pin = null; // 钉选基准 { id, med }；换带置空，同带连续重算保持不变
let lastCalc = null; // 最近一次成功重算 { id, med, peak }，供“钉住当前断面”

// 代次令牌：换带或发起更新的重算后，在途旧响应一律丢弃。
let bandGeneration = 0;
let calcSerial = 0;

// ---- Web Worker（后台计算，每次只收一道） ---------------------------------
const worker = new Worker('data/worker.js');
let workerRequestId = 0;
const pendingRequests = new Map();

worker.addEventListener('message', (event) => {
  const message = event.data || {};
  const entry = pendingRequests.get(message.reqId);
  if (!entry) return;
  pendingRequests.delete(message.reqId);
  entry.resolve(message);
});
worker.addEventListener('error', (error) => {
  console.error('worker error', error);
  for (const entry of pendingRequests.values()) entry.reject(new Error('后台计算失败'));
  pendingRequests.clear();
});

function calculateSection(section) {
  const reqId = (workerRequestId += 1);
  // rows 中只放所选的一道：Float32Array(1024) 的 byteLength 恰为 4096。
  const payload = { reqId, rows: [section] };
  return new Promise((resolve, reject) => {
    pendingRequests.set(reqId, { resolve, reject });
    worker.postMessage(payload);
  });
}

// ---- 渲染 ------------------------------------------------------------------
function render() {
  view.replaceChildren();

  if (pin) {
    const banner = document.createElement('div');
    banner.className = 'pin-banner';
    banner.textContent = `基准断面 ${pin.id} · 基准中位 ${formatNumber(pin.med)}`;
    view.append(banner);
  } else {
    // 未钉选基准时，比较区始终给出明确占位（即使已有重算结果）。
    const placeholder = document.createElement('div');
    placeholder.className = 'placeholder';
    placeholder.textContent = '尚未钉选基准断面';
    view.append(placeholder);
  }

  for (const id of [...results.keys()].sort((a, b) => a - b)) {
    const result = results.get(id);
    const article = document.createElement('article');
    const diffText = pin ? formatNumber(result.med - pin.med) : '—';
    const baseTag = pin && pin.id === id ? '（基准）' : '';
    article.textContent =
      `断面 ${id} · 中位高程 ${formatNumber(result.med)} · ` +
      `最高点号 ${result.peak} · 相对钉选断面的中位高差 ${diffText}${baseTag}`;
    view.append(article);
  }
}

// ---- 动作 ------------------------------------------------------------------
function loadBand() {
  bandVersion += 1;
  bandGeneration += 1; // 使上一带在途计算失效
  calcSerial += 1; // 使上一次重算的代次失效

  band = makeRows(sectionCount, (sectionIndex) =>
    Float32Array.from(
      makeRows(POINTS_PER_SECTION, (pointIndex) =>
        (sectionIndex * 7 + pointIndex * 3 + bandVersion) % 97),
    ),
  );

  results.clear();
  pin = null; // 换带必须清空钉选基准
  lastCalc = null;

  render(); // 结果区同步清空，旧带文章/点号不再残留
  report(`带号 ${bandVersion}`);
}

async function recalcSelected() {
  const id = selectedSection();
  const generation = bandGeneration;
  const serial = (calcSerial += 1);
  const section = band[id - 1];
  if (!section) throw new Error(`带内没有断面 ${id} 的数据`);

  const message = await calculateSection(section);

  // 等待期间发生了换带或更新的重算：这是旧代次响应，丢弃，不得写回页面。
  if (generation !== bandGeneration || serial !== calcSerial) return;
  if (!message.ok) throw new Error(message.error || '后台计算失败');

  const result = { id, med: message.med, peak: message.peak };
  results.set(id, result); // 同号就地更新；其他道的结果保留
  lastCalc = result;
  render();
  report(`已重算断面 ${id}`);
}

function pinCurrent() {
  if (!lastCalc) {
    report('请先重算一道断面再钉选基准');
    return;
  }
  pin = { id: lastCalc.id, med: lastCalc.med };
  render();
  report(`钉选基准：断面 ${pin.id} · 中位 ${formatNumber(pin.med)}`);
}

const actions = [loadBand, recalcSelected, pinCurrent];

// ---- 启动与按钮绑定（data-ready 供真实浏览器验收等待） ----------------------
window.addEventListener('DOMContentLoaded', async () => {
  try {
    loadBand();
    for (let i = 0; i < actions.length; i += 1) {
      $(`#b${i + 1}`).addEventListener('click', async () => {
        document.body.dataset.ready = 'busy';
        try {
          await actions[i]();
          document.body.dataset.ready = 'yes';
        } catch (error) {
          report(error.message);
          document.body.dataset.ready = 'error';
          console.error(error);
        }
      });
    }
    document.body.dataset.ready = 'yes';
  } catch (error) {
    report(error.message);
    document.body.dataset.ready = 'error';
    console.error(error);
  }
});
