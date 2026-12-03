// 定向边界测试：手工构造可手算的小例子，验证规则要点。
import { prepareModel, align } from '../src/alignment.js';

let n = 0;
const ok = (cond, name, extra = '') => {
  n++;
  if (cond) console.log('  ✓', name);
  else { console.error('  ✗', name, extra); process.exitCode = 1; }
};

// 1) 相同相邻音素：路径中两个 'a' 之间必须出现空白状态（偶数编号）
{
  // T=6，两个相同音素 a,a
  const score = {
    phones: ['a', 'a'],
    lines: [],
    costs: [
      { a: 1, _: 0 }, { a: 1, _: 0 }, { a: 1, _: 0 },
      { a: 1, _: 0 }, { a: 1, _: 0 }, { a: 1, _: 0 },
    ],
    locks: {},
  };
  const r = align(prepareModel(score));
  ok(r.feasible, '相同音素用例可行');
  const path = Array.from(r.path);
  // 找到两个音素状态（1 和 3）的出现位置，中间必须有空白状态 2
  const firstA = path.indexOf(1);
  const secondA = path.indexOf(3);
  ok(firstA >= 0 && secondA > firstA, '两个相同音素都被对齐');
  let hasBlankBetween = false;
  for (let t = firstA; t <= secondA; t++) if (path[t] === 2) hasBlankBetween = true;
  ok(hasBlankBetween, '相同相邻音素之间经过空白状态');
  // 且不存在 1->3 的直接相邻（跳跃被禁）
  let directLeap = false;
  for (let t = 1; t < path.length; t++) if (path[t - 1] === 1 && path[t] === 3) directLeap = true;
  ok(!directLeap, '相同音素之间不存在直接跳跃');
}

// 2) 缺键不可走：某帧唯一可达音素缺键，必须绕行或无解
{
  const score = {
    phones: ['x'],
    lines: [],
    costs: [
      { x: 5, _: 1 }, { _: 1 }, { _: 1 }, { x: 5, _: 1 },
    ],
    locks: {},
  };
  // x 只在帧0、3可用；可走 空白->...->x(帧3) 或 x(帧0)->空白... 收尾
  const r = align(prepareModel(score));
  ok(r.feasible, '缺键用例仍可行（绕行空白）');
  const path = Array.from(r.path);
  // 帧1、2 不能是音素1（x 缺键）
  ok(path[1] !== 1 && path[2] !== 1, '缺键帧没有进入不可走音素');
}

// 3) 多区间锁：只在两个分散区间允许进入
{
  const score = {
    phones: ['q'],
    lines: [],
    costs: [
      { q: 9, _: 0 }, { q: 9, _: 0 }, { q: 0, _: 9 }, { q: 9, _: 0 },
      { q: 0, _: 9 }, { q: 9, _: 0 },
    ],
    locks: { 0: [[2, 2], [4, 4]] },
  };
  const r = align(prepareModel(score));
  ok(r.feasible, '多区间锁可行');
  ok(r.earliest[0] === 2 && r.latest[0] === 4, '起帧范围落在两个锁区间内', `${r.earliest[0]},${r.latest[0]}`);
}

// 4) 锁导致无解：唯一音素被锁到不可达的进入帧
{
  const score = {
    phones: ['z'],
    lines: [],
    costs: [
      { z: 0, _: 9 }, { z: 0, _: 9 }, { z: 0, _: 9 },
    ],
    // z 必须在帧0或1首次进入才可能覆盖到末帧收尾；锁到帧2且要求随后仍是 z，
    // 帧2进入z后可停留收尾，其实可行——改为锁一个 z 缺键的帧
    locks: {},
  };
  score.costs = [{ _: 9 }, { _: 9 }, { z: 0, _: 9 }]; // z 仅帧2可用
  score.locks = { 0: [[0, 0]] }; // 但锁要求帧0进入，帧0 z 缺键 -> 无解
  const r = align(prepareModel(score));
  ok(!r.feasible, '锁与缺键冲突时判定无解');
}

// 5) 起帧最早/最晚：构造两条等价最优路径
{
  // 单音素 m，帧0和帧2代价都为0，空白代价也为0 -> 帧0或帧2进入都是最优
  const score = {
    phones: ['m'],
    lines: [],
    costs: [
      { m: 0, _: 0 }, { m: 9, _: 0 }, { m: 0, _: 0 }, { m: 0, _: 0 },
    ],
    locks: {},
  };
  const r = align(prepareModel(score));
  ok(r.feasible, '同分多路径用例可行');
  ok(r.earliest[0] === 0, '最早起帧=0', String(r.earliest[0]));
  // m 在帧2、帧3 代价均为0，末帧(3)进入也能最优收尾，故最晚=3
  ok(r.latest[0] === 3, '最晚起帧=3', String(r.latest[0]));
  // 字典序最小：状态1(m)编号1 > 状态0(空白)，故帧0应选空白，帧2再进入 m
  ok(Array.from(r.path)[0] === 0, '字典序最小优先初始空白', Array.from(r.path).join(','));
}

// 6) 字典序：同分时优先编号更小的状态（空白优先）
{
  const score = {
    phones: ['d'],
    lines: [],
    costs: [
      { d: 0, _: 0 }, { d: 0, _: 0 }, { d: 0, _: 0 },
    ],
    locks: {},
  };
  const r = align(prepareModel(score));
  // 全程空白(0)到尾空白(2)成本0；末帧才进 d(1) 成本也0。字典序最小应尽量留空白。
  const path = Array.from(r.path);
  ok(path[0] === 0, '字典序最小首帧取空白状态0', path.join(','));
}

console.log(`\n${n} 项边界检查完成`);
if (process.exitCode) process.exit(process.exitCode);
