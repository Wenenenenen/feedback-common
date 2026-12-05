import {readFileSync} from "node:fs";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const m = html.match(/\/\/ ==MATH-BEGIN==([\s\S]*?)\/\/ ==MATH-END==/);
if (!m) throw new Error("math section not found");
const api = new Function(m[1] + `
  return {Q, dist2, kernelNum, solveExact, nullVectorSupport, computeModel, evaluateField};
`)();
const {Q, computeModel, evaluateField} = api;

let failures = 0;
function check(name, cond) {
  console.log((cond ? "PASS" : "FAIL") + "  " + name);
  if (!cond) failures++;
}

const SAMPLE = {
  vertices: [[0,0,0],[2,0,0],[0,2,0],[2,2,0]],
  faces: [[0,1,2],[2,1,3]],
  radius: 5,
  controls: [1,1,0,0],
  poses: [
    {id: 11, controls: [0,0,0,0], delta: [[1,0,0,1]]},
    {id: 19, controls: [2,3,0,0], delta: [[3,0,1,2]]}
  ]
};

// 1. 求解可逆
const model = computeModel(SAMPLE);
check("sample solves ok", model.ok === true);

// 2. 标定点精确还原（含漏填按零）
for (const p of SAMPLE.poses) {
  const ev = evaluateField(model, SAMPLE.poses, p.controls);
  const tgt = new Map(p.delta.map(d => [d[0], d.slice(1)]));
  let exact = true;
  for (const v of model.vset) {
    const d = ev.disp.get(v);
    const t = tgt.get(v) || [0, 0, 0];
    for (let k = 0; k < 3; k++) {
      const got = d ? d[k] : new Q(0n);
      if (got.sub(new Q(BigInt(t[k]))).isZero() === false) exact = false;
    }
  }
  check("pose #" + p.id + " reproduced exactly", exact);
}
// 未出现在任何 delta 的顶点（0、2）位移恒为零
{
  const ev = evaluateField(model, SAMPLE.poses, [1,1,0,0]);
  check("untouched vertices stay zero", !ev.disp.has(0) && !ev.disp.has(2));
}

// 3. 超出所有影响范围 → 位移为零（回到基础网格）
{
  const ev = evaluateField(model, SAMPLE.poses, [32,32,32,32]);
  check("out of range -> zero displacement", ev.outOfRange === true && ev.disp.size === 0);
}

// 4. 中间姿势位移为有理数，约分分数导出
{
  const ev = evaluateField(model, SAMPLE.poses, [1,1,0,0]);
  const z = new Q(2n).add(ev.disp.get(1)[2]); // 顶点1 基础z=0? 顶点1=[2,0,0], z=0
  const s = ev.disp.get(1)[2].toString();
  check("fraction string reduced", /^\d+$|^-?\d+\/\d+$/.test(s));
  // 手算：M=[[625,144],[144,625]]（D01=13 → 12²=144），det=369889
  // b = 625·[1,0] → c = 625·[625,-144]/369889；w = [529/625, 400/625]（D=2、D=5）
  // dz = (625·529 − 144·400)/369889 = 273025/369889（已约分）
  check("vertex1 dz = 273025/369889", ev.disp.get(1)[2].toString() === "273025/369889");
}

// 5. 改半径后重新求解仍精确还原
{
  const s2 = {...SAMPLE, radius: 3};
  const m2 = computeModel(s2);
  let exact = m2.ok;
  if (exact) for (const p of s2.poses) {
    const ev = evaluateField(m2, s2.poses, p.controls);
    const tgt = new Map(p.delta.map(d => [d[0], d.slice(1)]));
    for (const v of m2.vset) {
      const d = ev.disp.get(v);
      const t = tgt.get(v) || [0,0,0];
      for (let k = 0; k < 3; k++) {
        const got = d ? d[k] : new Q(0n);
        if (!got.sub(new Q(BigInt(t[k]))).isZero()) exact = false;
      }
    }
  }
  check("radius=3 re-solve still exact", exact);
}

// 6. 重复控制量 → 不可逆，并指出相关样本
{
  const s3 = {...SAMPLE, poses: [
    {id: 5, controls: [1,1,0,0], delta: [[1,0,0,1]]},
    {id: 7, controls: [1,1,0,0], delta: [[1,0,0,2]]},
    {id: 9, controls: [3,3,0,0], delta: [[3,1,0,0]]}
  ]};
  const m3 = computeModel(s3);
  check("duplicate controls -> singular", m3.ok === false);
  check("dependent set names poses 5 and 7",
    m3.ok === false && m3.deps.includes(5) && m3.deps.includes(7) && !m3.deps.includes(9));
}

// 7. 48 个随机姿势可解且精确（规模冒烟测试）
{
  let seed = 42;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const poses = [];
  for (let i = 0; i < 48; i++) {
    poses.push({
      id: i + 1,
      controls: [0,1,2,3].map(() => Math.floor(rnd() * 65) - 32),
      delta: [[i % 4, Math.floor(rnd() * 5) - 2, Math.floor(rnd() * 5) - 2, Math.floor(rnd() * 5) - 2]]
    });
  }
  const s4 = {...SAMPLE, radius: 20, poses};
  const t0 = Date.now();
  const m4 = computeModel(s4);
  let exact = m4.ok;
  if (exact) for (const p of poses) {
    const ev = evaluateField(m4, poses, p.controls);
    const d = ev.disp.get(p.delta[0][0]);
    for (let k = 0; k < 3; k++) {
      if (!d[k].sub(new Q(BigInt(p.delta[0][k + 1]))).isZero()) exact = false;
    }
  }
  console.log("      (48-pose solve took " + (Date.now() - t0) + "ms)");
  check("48 random poses solve and reproduce exactly", exact);
}

process.exit(failures ? 1 : 0);
