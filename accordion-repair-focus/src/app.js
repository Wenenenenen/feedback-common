const max = 140;
const $ = s => document.querySelector(s);
const view = $('#view'), item = $('#item'), valueBox = $('#value');
const params = new URLSearchParams(location.search);
const n = Math.min(max, Math.max(1, Math.trunc(Number(params.get('size')) || max)));
const rows = (count, fn) => Array.from({ length: count }, (_, j) => fn(j + 1));
const id = () => Math.max(1, Math.min(n, Math.trunc(Number(item.value)) || 1));
const val = () => valueBox.value;
const report = t => { $('#status').textContent = String(t); };
const node = (tag, text, parent = view) => {
  const e = document.createElement(tag);
  e.textContent = text;
  parent.append(e);
  return e;
};
item.max = n;
$('#scale').textContent = '当前规模 ' + n;

// reeds 为最新音分偏差；initial 保留展开时的初始读数
let reeds = rows(n, i => i % 17 - 8);
const initial = [...reeds];
// 与每个簧片一一对应的输入框，只在“展开校准册”时创建一次
const inputs = new Array(n);
// 当前正在/最后编辑的簧片下标（0 基）以及正在比较的键下标（推侧下标）
let lastFocus = 0;
let compareKey = -1;

const numOf = raw => {
  const x = Number(raw);
  return Number.isFinite(x) ? x : NaN;
};
const fmt = x => Number.isFinite(x) ? String(x) : '—';
const fmtSigned = x => Number.isFinite(x) ? (x > 0 ? '+' + x : String(x)) : '—';

// 只刷新比较文案，不触碰任何输入框
function refreshCompare() {
  if (compareKey < 0) return;
  const push = reeds[compareKey], pull = reeds[compareKey + 1];
  const diff = Number.isFinite(push) && Number.isFinite(pull) ? push - pull : NaN;
  report('推 ' + fmt(push) + ' 拉 ' + fmt(pull) + ' 差 ' + fmtSigned(diff));
}

// 数据层更新：写入最新读数并联动比较显示，不重建任何 DOM
function commitReed(index, raw) {
  reeds[index] = numOf(raw);
  refreshCompare();
}

// 原地写入某个簧片输入框，保留焦点与光标选区；全程不替换输入框节点
function setReedValue(index, raw) {
  const input = inputs[index];
  const focused = document.activeElement === input;
  const start = focused ? input.selectionStart : null;
  const end = focused ? input.selectionEnd : null;
  const next = String(raw);
  if (input.value !== next) input.value = next;
  if (focused) {
    input.focus();
    if (start !== null) input.setSelectionRange(start, end);
  }
}

function paint() {
  // 重建前记下滚动位置与焦点，重建后恢复，避免视图跳回页面开头
  const scrollTop = view.scrollTop;
  const focusedIndex = inputs[lastFocus] && document.activeElement === inputs[lastFocus] ? lastFocus : -1;
  view.replaceChildren();
  for (let j = 0; j < n; j++) {
    const label = node('label', (j + 1) + ' · ' + (j % 2 ? '拉' : '推'));
    const e = node('input', '', label);
    e.className = 'reed';
    e.value = reeds[j];
    e.onfocus = () => { lastFocus = j; item.value = j + 1; };
    // 逐键录入即同步数据与比较结果；输入框节点不动，光标和选区自然保持
    e.oninput = () => commitReed(j, e.value);
    inputs[j] = e;
  }
  view.scrollTop = scrollTop;
  if (focusedIndex >= 0) inputs[focusedIndex].focus();
  refreshCompare();
  if (compareKey < 0) report('簧片册');
}

// 头部按钮点击时不让输入框失焦
for (const btn of [$('#b1'), $('#b2'), $('#b3')]) {
  btn.addEventListener('mousedown', ev => ev.preventDefault());
}

const actions = [
  paint,
  () => {
    const index = id() - 1;
    commitReed(index, val());
    setReedValue(index, val());
    lastFocus = index;
  },
  () => {
    // 同键推/拉两侧：偶数下标为推、奇数下标为拉
    compareKey = (id() - 1) & ~1;
    refreshCompare();
  }
];

function boot() { paint(); }

window.addEventListener('DOMContentLoaded', async () => {
  try {
    await boot();
    for (let i = 0; i < actions.length; i++) {
      $('#b' + (i + 1)).onclick = async () => {
        document.body.dataset.ready = 'busy';
        try {
          await actions[i]();
          document.body.dataset.ready = 'yes';
        } catch (err) {
          report(err.message);
          document.body.dataset.ready = 'error';
          console.error(err);
        }
      };
    }
    document.body.dataset.ready = 'yes';
  } catch (err) {
    report(err.message);
    document.body.dataset.ready = 'error';
    console.error(err);
  }
});
