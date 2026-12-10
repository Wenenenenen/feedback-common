// 釉色配方试片架
//
// 180 张试片按“底釉 + 面釉”排列：每 3 张试片共用同一种底釉及其配比
// （1-3 号属底釉 1，4-6 号属底釉 2，……178-180 号属底釉 60）。
//
// 交互约束：
//  1. 改一组的底釉配比，同组 3 张卡片一起显示新值，各自面釉不变；
//  2. 卡片按钮节点按编号稳定持有，改值只原地更新文案，不卸下、不重建，
//     因此正在对照的卡片焦点与位置都保留，方向键还能继续移向下一片；
//  3. 单次改值最多只触及同组 3 张卡片，实际新建/替换的卡片节点为 0。

const max = 180;
const GROUP_SIZE = 3;

const $ = (s) => document.querySelector(s);
const view = $('#view');
const item = $('#item');
const valueBox = $('#value');

const params = new URLSearchParams(location.search);
const n = Math.min(max, Math.max(1, Math.trunc(Number(params.get('size')) || max)));

const rows = (count, fn) => Array.from({ length: count }, (_, j) => fn(j + 1));
const id = () => Math.max(1, Math.min(n, Math.trunc(Number(item.value)) || 1));
const val = () => valueBox.value;
const report = (t) => { $('#status').textContent = String(t); };

// 1 基试片编号 -> 底釉组号（每 3 片一组）
const baseOf = (no) => Math.floor((no - 1) / GROUP_SIZE) + 1;
// 某底釉组实际存在的试片编号（规模不是 3 的倍数时，末组可能不足 3 片）
const membersOfBase = (base) =>
  rows(GROUP_SIZE, (k) => (base - 1) * GROUP_SIZE + k).filter((no) => no >= 1 && no <= n);

item.max = n;
$('#scale').textContent = '当前规模 ' + n;
performance.setResourceTimingBufferSize(5000);

// 每片自己的面釉与所属底釉；ratio 为底釉组共享的配比，组内三片始终一致。
const parts = rows(n, (i) => ({ base: baseOf(i), top: i % 7, ratio: '40' }));

// 稳定节点表：编号 -> 卡片按钮。页面生命周期内不替换、不新建。
const tileEls = new Map();
let selectedNo = 1;

const labelOf = (no) => {
  const p = parts[no - 1];
  return no + ' 号 · 底釉 ' + p.base + ' · 面釉 ' + p.top + ' · ' + p.ratio + '%';
};

function markSelected(no) {
  if (selectedNo !== no) tileEls.get(selectedNo)?.classList.remove('selected');
  selectedNo = no;
  tileEls.get(no)?.classList.add('selected');
}

// 只把某张卡片的最新数据写回它自己的节点：不创建、不替换、不移动节点。
function paintTile(no) {
  const el = tileEls.get(no);
  if (!el) return;
  const p = parts[no - 1];
  const text = labelOf(no);
  if (el.textContent !== text) el.textContent = text;
  el.dataset.no = String(no);
  el.dataset.base = String(p.base);
  el.dataset.top = String(p.top);
  el.dataset.ratio = p.ratio;
}

// 选中某片：同步编号输入框、状态文案与选中样式；focus=true 时移入键盘焦点。
function selectTile(no, { focus = false } = {}) {
  item.value = String(no);
  report(labelOf(no));
  markSelected(no);
  if (focus) tileEls.get(no)?.focus();
}

// 首次排出：每张卡片只创建一次，按编号顺序挂到架上。
function buildTiles() {
  for (let no = 1; no <= n; no++) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'tile';
    el.dataset.no = String(no);
    el.addEventListener('click', () => selectTile(no));
    // 键盘落到卡片上时，把“当前对照编号”同步到输入框，
    // 之后“改当前配比”就作用于焦点所在卡片的底釉组。
    el.addEventListener('focus', () => {
      item.value = String(no);
      markSelected(no);
    });
    tileEls.set(no, el);
    view.append(el);
    paintTile(no);
  }
}

// 刷新全部文案（b1 与启动使用）：节点保持不变，只原地同步数据。
function paint() {
  for (let no = 1; no <= n; no++) paintTile(no);
}

// 键盘在卡片间连续移动：右/下到下一片，左/上到上一片，Home/End 到首尾。
view.addEventListener('keydown', (ev) => {
  const target = ev.target;
  if (!target || !target.classList || !target.classList.contains('tile')) return;
  const no = Number(target.dataset.no);
  let next;
  switch (ev.key) {
    case 'ArrowRight':
    case 'ArrowDown':
      next = Math.min(n, no + 1);
      break;
    case 'ArrowLeft':
    case 'ArrowUp':
      next = Math.max(1, no - 1);
      break;
    case 'Home':
      next = 1;
      break;
    case 'End':
      next = n;
      break;
    default:
      return;
  }
  ev.preventDefault();
  selectTile(next, { focus: true });
});

// 改当前配比：以“试片编号”定位底釉组，把新值同步写入组内全部卡片。
// 只更新至多 GROUP_SIZE 个已有节点的文案，不动面釉，也不重建卡片。
function updateCurrentRatio() {
  const no = id();
  const raw = val();
  const base = baseOf(no);
  for (const member of membersOfBase(base)) {
    parts[member - 1].ratio = raw;
    paintTile(member);
  }
  report('配比已更新');
}

function readSelected() {
  report(JSON.stringify(parts[id() - 1]));
}

// 头部按钮被按下时阻止默认抢焦点行为：点击“改当前配比”等按钮
// 不会把焦点从正在对照的卡片（或输入框）上拽走。
for (const btn of [$('#b1'), $('#b2'), $('#b3')]) {
  btn.addEventListener('mousedown', (ev) => ev.preventDefault());
}

const actions = [paint, updateCurrentRatio, readSelected];

function boot() {
  buildTiles();
  paint();
  markSelected(1);
}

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
