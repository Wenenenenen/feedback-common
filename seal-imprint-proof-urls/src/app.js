// 藏印拓片取样台
//
// 两个需要同时保证的不变量：
// 1. 每个 blob: 临时图片地址只在被“主预览窗(main)”或“钉选栏(pin)”引用时存活；
//    持有者全部释放后立即 URL.revokeObjectURL，连续换片 36 轮也不会累积旧地址。
//    稳定状态下存活地址至多 2 个（当前拓片 + 钉选拓片）；清掉钉选后至多 1 个。
//    钉的就是当前这幅时两个表面共用同一个地址，数量还会合并为 1。
// 2. 钉选栏保存独立快照 { no, url }：印号与图案在钉住的那一刻固定下来，
//    不再跟随主窗的轮次序号变化；b3 反复打开的始终是同一幅钉选拓片；
//    改钉另一幅时替换快照并释放旧钉选地址。

const MAX_SCALE = 36;
const $ = (selector) => document.querySelector(selector);

const view = $('#view');
const itemInput = $('#item');
const statusEl = $('#status');
const scaleEl = $('#scale');
const pinBar = $('#pinBar');
const pinNo = $('#pinNo');
const pinPreview = $('#pinPreview');
const pinEmpty = $('#pinEmpty');
const unpinButton = $('#unpin');

const params = new URLSearchParams(location.search);
const scale = Math.min(
  MAX_SCALE,
  Math.max(1, Math.trunc(Number(params.get('size')) || MAX_SCALE)),
);
itemInput.max = String(scale);
scaleEl.textContent = '当前规模 ' + scale;
performance.setResourceTimingBufferSize(5000);

/* ---------- 临时图片地址的持有登记 ---------- */
// proofs: url -> { no, holders: Set<'main' | 'pin'> }
const proofs = new Map();

function imprintSvg(no) {
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96">' +
    '<rect width="96" height="96" rx="8" fill="#9e3630"/>' +
    '<path d="M10 ' + (15 + (no % 60)) + 'h76M48 12v72" stroke="white" stroke-width="5"/>' +
    '<text x="8" y="88" fill="white">' + no + '</text>' +
    '</svg>'
  );
}

function createProofUrl(no) {
  const url = URL.createObjectURL(new Blob([imprintSvg(no)], { type: 'image/svg+xml' }));
  proofs.set(url, { no, holders: new Set() });
  return url;
}

function retainProof(url, holder) {
  const record = proofs.get(url);
  if (record) record.holders.add(holder);
}

function releaseProof(url, holder) {
  const record = proofs.get(url);
  if (!record) return;
  record.holders.delete(holder);
  if (record.holders.size === 0) {
    proofs.delete(url);
    URL.revokeObjectURL(url);
  }
}

/* ---------- 业务状态：主窗与钉选栏各自独立 ---------- */
let mainEntry = null; // { no, url } 主预览窗当前展示的拓片
let pinnedEntry = null; // { no, url } | null 钉选栏独立保留的拓片快照
let roundSeq = 0; // 连续换片的轮次序号；全新页面首次跑 36 轮对应印号 1..36

const report = (text) => {
  statusEl.textContent = String(text);
};

function renderMainImage(entry) {
  view.replaceChildren(); // 移除上一幅 <img>（其地址的释放由持有登记负责）
  const img = document.createElement('img');
  img.width = 160;
  img.dataset.no = String(entry.no);
  img.alt = '印号 ' + entry.no + ' 的藏印拓片';
  img.src = entry.url;
  view.append(img);
  return img.decode();
}

async function presentMain(entry) {
  await renderMainImage(entry);
  report('印号 ' + entry.no);
}

function renderPinBar() {
  pinBar.dataset.pinned = pinnedEntry ? 'true' : 'false';
  if (!pinnedEntry) {
    pinNo.textContent = '尚未钉选';
    pinNo.dataset.no = '';
    pinPreview.replaceChildren(pinEmpty);
    return;
  }
  pinNo.textContent = '印号 ' + pinnedEntry.no;
  pinNo.dataset.no = String(pinnedEntry.no);
  pinPreview.replaceChildren();
  const img = document.createElement('img');
  img.id = 'pinImg';
  img.dataset.testid = 'pin-img';
  img.dataset.no = String(pinnedEntry.no);
  img.alt = '钉选的印号 ' + pinnedEntry.no + ' 拓片图案';
  img.title = '点击在主窗打开钉住的拓片';
  img.src = pinnedEntry.url;
  pinPreview.append(img);
}

/* ---------- 三个主操作 + 清钉选 ---------- */

// b1：连续更换拓片。每一轮都为新印号生成地址，新图解码成功后释放上一幅的主窗持有。
async function runRounds() {
  const rounds = Math.max(1, Math.min(scale, Math.trunc(Number(itemInput.value)) || 1));
  for (let i = 0; i < rounds; i += 1) {
    roundSeq += 1;
    const no = roundSeq;
    const url = createProofUrl(no);
    const previous = mainEntry;
    mainEntry = { no, url };
    retainProof(url, 'main');
    await presentMain(mainEntry);
    // 上一幅若同时被钉选栏持有（钉的就是它），release 只摘掉 main 持有，地址保留。
    if (previous && previous.url !== url) {
      releaseProof(previous.url, 'main');
    }
  }
}

// b2：钉住当前拓片。固定的是当前这幅的印号与地址快照，之后主窗怎么换都不影响它。
function pinCurrent() {
  if (!mainEntry) return;
  if (pinnedEntry && pinnedEntry.url === mainEntry.url && pinnedEntry.no === mainEntry.no) {
    report('钉选 ' + pinnedEntry.no);
    return;
  }
  const previousPin = pinnedEntry;
  pinnedEntry = { no: mainEntry.no, url: mainEntry.url };
  retainProof(pinnedEntry.url, 'pin');
  renderPinBar(); // 先换掉钉选栏里的旧图，再释放旧钉选地址
  if (previousPin && previousPin.url !== pinnedEntry.url) {
    releaseProof(previousPin.url, 'pin');
  }
  report('钉选 ' + pinnedEntry.no);
}

// b3：打开钉住的拓片。始终使用钉选快照自带的印号与地址，重复点击结果一致。
async function openPinned() {
  if (!pinnedEntry) return;
  const previous = mainEntry;
  mainEntry = { no: pinnedEntry.no, url: pinnedEntry.url };
  retainProof(pinnedEntry.url, 'main');
  await presentMain(mainEntry);
  if (previous && previous.url !== pinnedEntry.url) {
    releaseProof(previous.url, 'main');
  }
}

// 清掉钉选：撤销钉选持有；若主窗此刻正显示同一幅，地址仍由主窗持有而不会被误撤。
// 重复点击幂等（与脚手架中始终可用的“清掉钉选”按钮行为一致）。
function clearPin() {
  if (pinnedEntry) {
    const url = pinnedEntry.url;
    pinnedEntry = null;
    renderPinBar(); // 先移除钉选缩略图
    releaseProof(url, 'pin');
  }
  report('已清钉选');
}

/* ---------- 启动与接线（沿用脚手架的 data-ready 协议） ---------- */

async function boot() {
  const url = createProofUrl(1);
  mainEntry = { no: 1, url };
  retainProof(url, 'main');
  await presentMain(mainEntry);
  renderPinBar();
}

function bindAction(buttonId, action) {
  $(buttonId).addEventListener('click', async () => {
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

window.addEventListener('DOMContentLoaded', async () => {
  try {
    await boot();
    bindAction('#b1', runRounds);
    bindAction('#b2', pinCurrent);
    bindAction('#b3', openPinned);
    unpinButton.addEventListener('click', clearPin);
    // 点击钉选栏中的图案等价于 b3：打开钉住的那一幅
    pinBar.addEventListener('click', (event) => {
      if (event.target.closest('#pinImg')) void openPinned();
    });
    document.body.dataset.ready = 'yes';
  } catch (error) {
    report(error && error.message ? error.message : String(error));
    document.body.dataset.ready = 'error';
    console.error(error);
  }
});

// 只读自查接口（不参与业务），便于自动化核对状态与存活地址数。
window.__sealApp = {
  get main() {
    return mainEntry ? { no: mainEntry.no, url: mainEntry.url } : null;
  },
  get pin() {
    return pinnedEntry ? { no: pinnedEntry.no, url: pinnedEntry.url } : null;
  },
  activeUrlCount: () => proofs.size,
};
