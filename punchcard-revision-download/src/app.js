// 织机孔卡改版台
// 一致性模型：
//   versions[i] 是第 i+1 张卡当前选中的版次（唯一权威）；
//   cards[i] 是与 versions[i] 对应的孔卡正文，渲染、校验栏、状态文案都从这两份状态派生。
// 传输模型：
//   正文按「卡号 + 版次」粒度缓存（bodyCache），同一卡同一版次的正文在页面生命周期内
//   只请求一次；换版只可能拉取目标版次的一份正文，切回已看过的版次零请求。
//   所有按钮动作经同一条队列串行执行，过期/并发的异步结果不可能提交进状态，杜绝新旧版混用。
const max = 60;

const $ = (selector) => document.querySelector(selector);
const view = $('#view');
const itemInput = $('#item');
const statusEl = $('#status');
const totalEl = $('#totalHoles');
const countEl = $('#cardCount');
const mixEl = $('#versionMix');
const consistencyEl = $('#consistency');
const holeListEl = $('#cardHoles');

const params = new URLSearchParams(location.search);
const n = Math.min(max, Math.max(1, Math.trunc(Number(params.get('size')) || max)));

const rows = (count, fn) => Array.from({ length: count }, (_, j) => fn(j + 1));
const keyOf = (cardNo, version) => `${cardNo}v${version}`;
const countHoles = (card) => card.纹.reduce((sum, bit) => sum + (bit ? 1 : 0), 0);
const patternOf = (card) => card.纹.map((bit) => (bit ? '●' : '○')).join('');

// 每张卡当前版次：初始全部为 v1；cards[i] 为该版次已加载的正文（未加载时为 null）
const versions = rows(n, () => 1);
const cards = new Array(n).fill(null);
let changedIndex = -1; // 最近一次换版的卡（0 基），用于画面高亮

// 卡版正文缓存：key = 卡号v版次。合成样本中该 key 的正文不可变，命中即复用。
const bodyCache = new Map();
// 同一 key 的在途请求去重，避免并发动作重复传输同一份正文
const inflight = new Map();

function report(text) {
  statusEl.textContent = String(text);
}

// 只在缓存未命中时发起一次正文请求；返回的正文同时入缓存
async function fetchCardBody(cardNo, version) {
  const key = keyOf(cardNo, version);
  const cached = bodyCache.get(key);
  if (cached) return cached;
  const pending = inflight.get(key);
  if (pending) return pending;

  const request = (async () => {
    const response = await fetch(`data/${encodeURIComponent(key)}.json`);
    if (!response.ok) throw new Error(`无法读取 ${key}`);
    const body = await response.json();
    // 身份核对：正文必须确实属于请求的卡号与版次，防止错版数据进入状态
    if (body.卡 !== cardNo || body.版 !== version || !Array.isArray(body.纹)) {
      throw new Error(`版次数据不匹配：${key}`);
    }
    bodyCache.set(key, body);
    return body;
  })().finally(() => {
    inflight.delete(key);
  });

  inflight.set(key, request);
  return request;
}

// 确保第 index 张卡（0 基）当前版次正文就位，并提交到唯一状态槽位
async function ensureCard(index) {
  const version = versions[index];
  const body = await fetchCardBody(index + 1, version);
  cards[index] = body;
  return body;
}

function totalHoles() {
  return cards.reduce((sum, card) => sum + (card ? countHoles(card) : 0), 0);
}

// 汇总校验：逐卡核对「卡号 / 版次选择 / 正文身份」，孔数一律由孔纹重新计算
function collectAudit() {
  const perCard = [];
  const mismatches = [];
  let loaded = 0;
  let v1Count = 0;

  for (let i = 0; i < n; i += 1) {
    const card = cards[i];
    const version = versions[i];
    if (version === 1) v1Count += 1;
    if (!card) {
      perCard.push({ index: i, cardNo: i + 1, version, holes: null, card: null });
      continue;
    }
    loaded += 1;
    if (card.卡 !== i + 1 || card.版 !== version) mismatches.push(i + 1);
    perCard.push({ index: i, cardNo: i + 1, version: card.版, holes: countHoles(card), card });
  }

  return {
    loaded,
    complete: loaded === n,
    total: perCard.reduce((sum, c) => sum + (c.holes ?? 0), 0),
    v1Count,
    v2Count: n - v1Count,
    mismatches,
    perCard,
  };
}

function makeRow(auditCard) {
  const { index, cardNo, version, holes, card } = auditCard;
  const row = document.createElement('p');
  row.className = 'card-row' + (index === changedIndex ? ' updated' : '');
  row.dataset.card = String(cardNo);
  row.dataset.version = String(version);
  if (holes !== null) row.dataset.holes = String(holes);

  const lead = document.createElement('span');
  lead.className = 'card-lead';
  lead.textContent = `卡 ${cardNo} · `;

  const pattern = document.createElement('span');
  pattern.className = 'holes';
  pattern.textContent = card ? patternOf(card) : '……';

  const separator = document.createElement('span');
  separator.className = 'row-sep';
  separator.textContent = ' · ';

  const badge = document.createElement('span');
  badge.className = 'rev-badge' + (version === 2 ? ' v2' : '');
  badge.textContent = `版 ${version}`;

  const count = document.createElement('span');
  count.className = 'hole-count';
  count.textContent = holes === null ? '待载' : `${holes} 孔`;

  row.append(lead, pattern, separator, badge, count);
  return row;
}

// 由权威状态整体重绘：主列表、旁侧校验栏、汇总数字始终同源
function render() {
  const scrollTop = view.scrollTop;
  const audit = collectAudit();

  view.replaceChildren();
  holeListEl.replaceChildren();

  for (const item of audit.perCard) {
    view.append(makeRow(item));

    const li = document.createElement('li');
    if (item.index === changedIndex) li.className = 'changed';
    li.dataset.card = String(item.cardNo);
    li.dataset.version = String(item.version);
    const liCard = document.createElement('span');
    liCard.className = 'li-card';
    liCard.textContent = `卡 ${item.cardNo}`;
    const liVersion = document.createElement('span');
    liVersion.className = 'li-ver';
    liVersion.textContent = `v${item.version}`;
    const liHoles = document.createElement('span');
    liHoles.className = 'li-holes';
    liHoles.textContent = item.holes === null ? '待载' : `${item.holes} 孔`;
    li.append(liCard, liVersion, liHoles);
    holeListEl.append(li);
  }

  countEl.textContent = `${n} 张`;
  mixEl.textContent = `v1 × ${audit.v1Count} · v2 × ${audit.v2Count}`;
  totalEl.textContent = audit.complete ? String(audit.total) : '加载中';

  if (audit.mismatches.length > 0) {
    consistencyEl.textContent = `不一致：卡 ${audit.mismatches.join('、')}`;
    consistencyEl.className = 'bad';
  } else if (audit.complete) {
    consistencyEl.textContent = '一致';
    consistencyEl.className = 'ok';
  } else {
    consistencyEl.textContent = `加载中 ${audit.loaded}/${n}`;
    consistencyEl.className = '';
  }

  view.scrollTop = scrollTop;
  return audit;
}

// 换版后把目标卡滚动到可视区（只滚动列表容器，不影响页面布局）
function revealCard(index) {
  const row = view.querySelector(`p.card-row[data-card="${index + 1}"]`);
  if (!row) return;
  const top = row.offsetTop;
  const bottom = top + row.offsetHeight;
  if (top < view.scrollTop + 4 || bottom > view.scrollTop + view.clientHeight - 4) {
    view.scrollTop = Math.max(0, top - view.clientHeight / 2 + row.offsetHeight / 2);
  }
}

// 读取整套卡的当前版次：并发确保每张卡就位；已缓存版次零传输
async function readDeck() {
  await Promise.all(Array.from({ length: n }, (_, index) => ensureCard(index)));
  changedIndex = -1;
  const audit = render();
  report(`孔数 ${audit.total}`);
}

// 替换指定卡片的版次（v1 <-> v2）。卡号在点击当刻捕获，
// 版次翻转与正文加载在串行队列任务内按点击顺序执行：只拉取目标版次一份正文。
function toggleCard(index) {
  return async () => {
    versions[index] = versions[index] === 1 ? 2 : 1;
    await ensureCard(index);
    changedIndex = index;
    const audit = render();
    revealCard(index);
    report(`孔数 ${audit.total}`);
  };
}

// 校验当前套卡：重新核对一致性并输出整套孔数
function validateDeck() {
  const audit = render();
  if (audit.mismatches.length > 0) {
    throw new Error(`校验发现新旧版混用：卡 ${audit.mismatches.join('、')}`);
  }
  if (!audit.complete) throw new Error(`整套卡尚未读完（${audit.loaded}/${n}）`);
  report(`总孔数 ${audit.total}`);
  return audit;
}

// 卡片编号输入解析，与旧版口径一致并夹紧到 [1, n]
function selectedIndex() {
  const parsed = Math.trunc(Number(itemInput.value));
  const cardNo = Number.isFinite(parsed) && parsed !== 0 ? parsed : 1;
  return Math.max(1, Math.min(n, cardNo)) - 1;
}

// 动作串行队列：点击只负责入队并立即置 busy，任务按点击顺序逐个完成，
// 从根本上避免两个 readDeck/换版异步结果乱序提交。
let chain = Promise.resolve();
let queued = 0;
function enqueue(task) {
  queued += 1;
  document.body.dataset.ready = 'busy';
  const run = chain.then(async () => {
    let failed = false;
    try {
      await task();
    } catch (error) {
      failed = true;
      report(error.message || String(error));
      console.error(error);
    } finally {
      queued -= 1;
      if (queued === 0) document.body.dataset.ready = failed ? 'error' : 'yes';
      else if (failed) document.body.dataset.ready = 'error';
    }
  });
  chain = run.catch(() => {});
  return run;
}

function init() {
  itemInput.max = n;
  $('#scale').textContent = `当前规模 ${n}`;
  // 保留较大的资源计时缓冲，便于观测 /data/ 正文传输次数
  performance.setResourceTimingBufferSize(5000);

  $('#b1').addEventListener('click', () => enqueue(readDeck));
  $('#b2').addEventListener('click', () => enqueue(toggleCard(selectedIndex())));
  $('#b3').addEventListener('click', () => enqueue(validateDeck));

  // 打开页面即读取整套当前版次（全部走缓存层；空缓存时为整套 n 份正文）
  enqueue(readDeck);

  // 便于自动化校验与自测读取确定性状态（不影响页面行为）
  window.__punchcard = {
    state: () => ({
      size: n,
      versions: [...versions],
      total: totalHoles(),
      complete: cards.every(Boolean),
      cacheKeys: [...bodyCache.keys()],
      ready: document.body.dataset.ready || '',
    }),
    idle: () => chain,
  };
}

window.addEventListener('DOMContentLoaded', init);
