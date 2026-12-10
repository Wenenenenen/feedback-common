// 隧道设备巡检复核：三版规程共用同一页面脚本，版本由地址决定
// （/v1.html、/v2.html、/v3.html；/ 与 /index.html 按第一版处理）。
const release = Number(location.pathname.match(/v([123])\.html$/)?.[1] || 1);

// 各版扣分上限与本版需要的「设备类目录分片」。
// 第 1、2 版设备目录未改；第 3 版只修订 R 类。
// catalog-f.js 为 F 类三版共用分片；catalog-r-12.js 为第 1/2 版 R 类；
// catalog-r-3.js 为第 3 版修订后的 R 类。分片走 immutable 缓存，
// 旧版查过同类后新版可直接复用，只下载缺失的那一个类分片。
const RELEASES = {
  1: { cap: 35, chunks: { F: '/catalog-f.js', R: '/catalog-r-12.js' } },
  2: { cap: 40, chunks: { F: '/catalog-f.js', R: '/catalog-r-12.js' } },
  3: { cap: 45, chunks: { F: '/catalog-f.js', R: '/catalog-r-3.js' } },
};
const conf = RELEASES[release] || RELEASES[1];

document.querySelector('#release').textContent = '巡检第 ' + release + ' 版';
document.querySelectorAll('nav a[data-version]').forEach(a => {
  if (Number(a.dataset.version) === release) {
    a.classList.add('current');
    a.setAttribute('aria-current', 'page');
  }
});

const input = document.querySelector('#code');
const form = document.querySelector('#lookup');
const result = document.querySelector('#result');
const CODE_RE = /^([FR])-(\d{1,4})$/;
const TOTAL = 3600;

// 分片加载去重：同一 URL 只发起一次 import（模块注册表 + 此 Map 双保险）。
const chunkPromises = new Map();
function loadGroup(group) {
  const url = conf.chunks[group];
  if (!chunkPromises.has(url)) {
    const promise = import(url)
      .then(mod => mod.default)
      .catch(err => { chunkPromises.delete(url); throw err; });
    chunkPromises.set(url, promise);
  }
  return chunkPromises.get(url);
}

function parseCode(raw) {
  const code = String(raw ?? '').trim().toUpperCase();
  const m = CODE_RE.exec(code);
  if (!m) return { ok: false, code, reason: 'format' };
  const group = m[1];
  const num = Number(m[2]);
  if (num < 1 || num > TOTAL) return { ok: false, code, group, num, reason: 'range' };
  return { ok: true, code, group, index: num - 1 };
}

function show(text, kind) {
  result.textContent = text;
  result.dataset.kind = kind;
}

// 每次提交递增序号；异步目录返回时若已有更新的提交，丢弃过期结果，
// 保证交错/快速连续查询时输出始终对应当前「最后一次提交」的编号。
let latestSeq = 0;

async function submit() {
  const seq = ++latestSeq;
  const parsed = parseCode(input.value);

  if (!parsed.ok) {
    if (parsed.reason === 'range') {
      show(parsed.code + ' · 无此设备（无效编号：' + parsed.group +
        ' 类编号范围为 ' + parsed.group + '-0001 至 ' + parsed.group + '-3600）', 'invalid');
    } else {
      show((parsed.code || '（空）') + ' · 无此设备（无效编号：应为 F-0001～F-3600 或 R-0001～R-3600，字母 F/R 加 1–4 位数字）', 'invalid');
    }
    return;
  }

  show('正在核对 ' + parsed.code + ' …', 'pending');
  try {
    const entries = await loadGroup(parsed.group);
    if (seq !== latestSeq) return; // 已有更新的提交，本次结果过期
    const entry = entries[parsed.index];
    if (!entry) {
      show(parsed.code + ' · 无此设备（无效编号）', 'invalid');
      return;
    }
    show(parsed.code + ' · ' + entry + ' · 第 ' + release + ' 版 · 上限 ' + conf.cap + ' 分', 'ok');
  } catch {
    if (seq !== latestSeq) return;
    show(parsed.code + ' · 核对失败：设备目录脚本加载异常，请重试', 'error');
  }
}

form.addEventListener('submit', ev => { ev.preventDefault(); submit(); });
