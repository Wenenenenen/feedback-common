/*
 * 校验脚本：node verify.cjs
 * 1) 用手算精确值断言样例的联合分布与门槛概率；
 * 2) 用独立蒙特卡洛模拟交叉验证精确枚举结果。
 */
const fs = require('fs');
const path = require('path');
const DiceCore = require('./dice-core.js');

const sample = JSON.parse(fs.readFileSync(path.join(__dirname, 'samples', 'shared-rerolls.json'), 'utf8'));

let failures = 0;
function check(label, actual, expected) {
  const ok = actual === expected;
  if (!ok) failures++;
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + label + '  期望 ' + expected + '  实际 ' + actual);
}

const F = DiceCore.fracToString;
const cell = (rows, p, b) => {
  const r = rows.find(x => x.points === p && x.badges === b);
  return r ? F(r.prob) : '0';
};
const sumProb = rows => rows.reduce((s, r) => DiceCore.fadd(s, r.prob), [0n, 1n]);

// ---------- 样例（credits=1, keep=2, threshold 5/1） ----------
// 手算结果（分母通分为 72）：
// (3,0)=2/72 (5,1)=16/72 (6,0)=1/72 (6,1)=2/72 (7,0)=1/72
// (7,2)=16/72 (8,1)=8/72 (9,1)=17/72 (10,1)=9/72
const r1 = DiceCore.computeJoint(sample);
console.log('--- 样例 credits=1 keep=2 ---');
check('联合分布概率和 = 1', F(sumProb(r1.joint)), '1');
check('P(3,0)', cell(r1.joint, 3, 0), '1/36');
check('P(5,1)', cell(r1.joint, 5, 1), '2/9');
check('P(6,0)', cell(r1.joint, 6, 0), '1/72');
check('P(6,1)', cell(r1.joint, 6, 1), '1/36');
check('P(7,0)', cell(r1.joint, 7, 0), '1/72');
check('P(7,2)', cell(r1.joint, 7, 2), '2/9');
check('P(8,1)', cell(r1.joint, 8, 1), '1/9');
check('P(9,1)', cell(r1.joint, 9, 1), '17/72');
check('P(10,1)', cell(r1.joint, 10, 1), '1/8');
check('P(点数>=5 且 徽记>=1)', F(r1.thresholds.both), '17/18');
check('联合分布格数', String(r1.joint.length), '9');

// ---------- 样例改 credits=0（无券，首掷即最终） ----------
const r0 = DiceCore.computeJoint({ ...sample, credits: 0 });
console.log('--- 样例 credits=0 keep=2 ---');
check('联合分布概率和 = 1', F(sumProb(r0.joint)), '1');
check('P(3,0)', cell(r0.joint, 3, 0), '1/12');
check('P(9,1)', cell(r0.joint, 9, 1), '5/24');
check('P(10,1)', cell(r0.joint, 10, 1), '1/8');
check('P(点数>=5 且 徽记>=1)', F(r0.thresholds.both), '5/6');

// ---------- 共享券按骰序消耗（与"每骰独立有券"模型的判别用例） ----------
// 两颗相同骰：[0(reroll), 1]，credits=1，keep=2。
// 共享池：骰1 见 0 必用掉唯一的券，骰2 只有骰1未用券时才能重投。
// 路径：骰1=0(1/4,券尽)/骰1=1经重投(1/4,券尽)/骰1=1直出(1/2,券在)；
// 骰2 无券时 0:1/2,1:1/2，有券时 0:1/4,1:3/4。
// 合计：P(总=0)=1/8，P(总=1)=1/8+1/8+1/8=3/8，P(总=2)=1/8+3/8=1/2。
// 若错误地让每骰独立有券：P(总=0)=1/16、P(总=2)=9/16，可据此判别。
const sharedCfg = {
  credits: 1, keep: 2, threshold: { points: 0, badges: 0 },
  dice: [
    [{ p: 0, w: 1, reroll: true }, { p: 1, w: 1 }],
    [{ p: 0, w: 1, reroll: true }, { p: 1, w: 1 }]
  ]
};
const rs = DiceCore.computeJoint(sharedCfg);
console.log('--- 共享券按骰序消耗 ---');
check('P(总点数=0)', cell(rs.joint, 0, 0), '1/8');
check('P(总点数=1)', cell(rs.joint, 1, 0), '3/8');
check('P(总点数=2)', cell(rs.joint, 2, 0), '1/2');

// ---------- 加掷不连锁、加掷面标记被忽略 ----------
// 单骰：[3(bonus)]，加掷抽到自己也只加点数（得 6，不再加掷）。
const bonusCfg = {
  credits: 0, keep: 1, threshold: { points: 0, badges: 0 },
  dice: [[{ p: 3, w: 1, bonus: true }]]
};
const rb = DiceCore.computeJoint(bonusCfg);
console.log('--- 加掷不连锁 ---');
check('P(总点数=6)', cell(rb.joint, 6, 0), '1');
check('不存在 9 点', cell(rb.joint, 9, 0), '0');

// ---------- 同分优先编号靠前 ----------
// 骰1=[1(badge)]，骰2=[1]，keep=1：同分应保留骰1 → 徽记必为 1。
const tieCfg = {
  credits: 0, keep: 1, threshold: { points: 0, badges: 1 },
  dice: [[{ p: 1, w: 1, badge: true }], [{ p: 1, w: 1 }]]
};
const rt = DiceCore.computeJoint(tieCfg);
console.log('--- 同分取小编号 ---');
check('P(1,1)', cell(rt.joint, 1, 1), '1');
check('P(徽记>=1)', F(rt.thresholds.both), '1');

// ---------- 蒙特卡洛交叉验证（独立模拟，对照精确值） ----------
function simulate(cfg, trials) {
  let hit = 0;
  for (let t = 0; t < trials; t++) {
    let tickets = cfg.credits;
    const res = cfg.dice.map(faces => {
      const W = faces.reduce((s, f) => s + f.w, 0);
      const draw = () => {
        let x = Math.random() * W;
        for (const f of faces) { x -= f.w; if (x < 0) return f; }
        return faces[faces.length - 1];
      };
      let face = draw();
      if (face.reroll && tickets > 0) { tickets--; face = draw(); }
      let pts = face.p;
      if (face.bonus) pts += draw().p; // 加掷面只取点数
      return { pts, badge: !!face.badge };
    });
    const order = res.map((_, i) => i).sort((a, b) => (res[b].pts - res[a].pts) || (a - b));
    let P = 0, B = 0;
    for (let k = 0; k < cfg.keep; k++) { P += res[order[k]].pts; if (res[order[k]].badge) B++; }
    if (P >= cfg.threshold.points && B >= cfg.threshold.badges) hit++;
  }
  return hit / trials;
}

console.log('--- 蒙特卡洛交叉验证（样例，20 万次） ---');
const mc = simulate(sample, 200000);
const exact = Number(r1.thresholds.both[0]) / Number(r1.thresholds.both[1]);
console.log('精确值 17/18 ≈ ' + exact.toFixed(6) + '，模拟值 ' + mc.toFixed(6));
if (Math.abs(mc - exact) > 0.01) { failures++; console.log('FAIL  模拟与精确值偏差过大'); }
else console.log('PASS  模拟与精确值一致（容差 0.01）');

console.log(failures === 0 ? '\n全部通过' : '\n有 ' + failures + ' 项失败');
process.exit(failures === 0 ? 0 : 1);
