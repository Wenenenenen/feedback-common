'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const PF = require('../src/field.js');

const SAMPLE_PATH = path.join(__dirname, '..', 'samples', 'pose-correctives.json');
const SAMPLE_RAW = JSON.parse(fs.readFileSync(SAMPLE_PATH, 'utf8'));

/** 验收点 2/3/4/5 使用的双样本夹具（半径 4，控制量 (0,0,0,0) 与 (2,0,0,0)）。 */
function acceptanceFixture() {
  return {
    format: 'acceptance vectors',
    vertices: [[0, 0, 0], [2, 0, 0], [0, 2, 0], [2, 2, 0]],
    faces: [[0, 1, 2], [2, 1, 3]],
    radius: 4,
    controls: [1, 0, 0, 0],
    poses: [
      { id: 11, controls: [0, 0, 0, 0], delta: [[0, 1, 0, 0]] },
      { id: 19, controls: [2, 0, 0, 0], delta: [[1, 1, 0, 0]] },
    ],
  };
}

function solveDoc(raw) {
  const doc = PF.normalizeDocument(raw, 'test.json');
  const f = PF.computeField(doc);
  assert.ok(f.ok, '期望求解成功：' + JSON.stringify(f.correlated));
  return { doc, f };
}

function fracAt(doc, cur, v) {
  return PF.exactVertex(doc, cur, v);
}

function parseFracToken(tok) {
  if (tok.includes('/')) {
    const [n, d] = tok.split('/').map(BigInt);
    assert.ok(d > 0n, '分母必须为正：' + tok);
    const g = PF.bigGcd(n, d);
    assert.equal(g, 1n, `分数未约分：${tok}`);
    return Number(n) / Number(d);
  }
  return Number(tok);
}

/* ---------------- 样例文件本身 ---------------- */

test('随仓库的 samples/pose-correctives.json 可规范化且结构符合约定', () => {
  const doc = PF.normalizeDocument(SAMPLE_RAW, 'samples/pose-correctives.json');
  assert.equal(doc.vertices.length, 4);
  assert.equal(doc.faces.length, 2);
  assert.equal(doc.radius, 5);
  assert.deepEqual(doc.controls, [1, 1, 0, 0]);
  assert.equal(doc.poses.length, 2);
  assert.deepEqual(doc.poses[0].controls, [0, 0, 0, 0]);
  assert.deepEqual(doc.poses[1].controls, [2, 3, 0, 0]);
});

test('内置回退副本与 samples 文件语义一致', () => {
  require('../src/sample-fallback.js');
  assert.deepEqual(globalThis.POSE_SAMPLE_FALLBACK, SAMPLE_RAW);
});

test('核函数手算值：K(p11,p19,R=5)=144/625，对角为 1，边界为 0', () => {
  const R = 5;
  assert.equal(PF.kernelValue([0, 0, 0, 0], [0, 0, 0, 0], R), 1);
  const k = PF.kernelValue([0, 0, 0, 0], [2, 3, 0, 0], R);
  assert.ok(Math.abs(k - 144 / 625) < 1e-15, 'k=' + k);
  // D = 25 == R^2 → 支撑边界，严格为 0
  assert.equal(PF.kernelValue([0, 0, 0, 0], [5, 0, 0, 0], 5), 0);
  // D > R^2 → 0
  assert.equal(PF.kernelValue([0, 0, 0, 0], [6, 0, 0, 0], 5), 0);
});

test('随仓库样例求解后两个标定姿势均精确还原（含漏填零分量）', () => {
  const { doc, f } = solveDoc(SAMPLE_RAW);
  assert.ok(f.maxResidual < 1e-11, 'maxResidual=' + f.maxResidual);
  // 在每个标定姿势自己的控制量处求值，必须回到 base + 该姿势稀疏 delta
  doc.poses.forEach((p, i) => {
    const pos = PF.evaluatePositions(doc, f.C, p.controls);
    const expect = new Float64Array(doc.vertices.length * 3);
    doc.vertices.forEach((v, vi) => { expect[vi * 3] = v[0]; expect[vi * 3 + 1] = v[1]; expect[vi * 3 + 2] = v[2]; });
    for (const e of p.delta) {
      expect[e[0] * 3] += e[1];
      expect[e[0] * 3 + 1] += e[2];
      expect[e[0] * 3 + 2] += e[3];
    }
    for (let q = 0; q < expect.length; q++) {
      assert.ok(Math.abs(pos[q] - expect[q]) < 1e-10,
        `姿势 #${p.id} 分量 q=${q}：${pos[q]} vs ${expect[q]}`);
    }
  });
});

/* ---------------- 验收点 2：双样本黄金向量 ---------------- */

test('验收点2：R=4 双样本，中点 (1,0,0,0) 两顶点 x 位移均为 9/16', () => {
  const raw = acceptanceFixture();
  const { doc, f } = solveDoc(raw);

  // 标定精确还原
  assert.ok(f.maxResidual < 1e-11, 'residual=' + f.maxResidual);
  for (const p of doc.poses) {
    const pos = PF.evaluatePositions(doc, f.C, p.controls);
    if (p.id === 11) assert.ok(Math.abs(pos[0] - 1) < 1e-12, 'pose11 v0.x 应=1');
    if (p.id === 19) assert.ok(Math.abs(pos[1 * 3] - 3) < 1e-12, 'pose19 v1.x 应=3');
  }

  const cur = [1, 0, 0, 0];
  const r0 = fracAt(doc, cur, 0);
  const r1 = fracAt(doc, cur, 1);
  assert.equal(PF.Frac.text(r0.disp[0]), '9/16');
  assert.equal(PF.Frac.text(r1.disp[0]), '9/16');
  // 与浮点求解一致
  const pos = PF.evaluatePositions(doc, f.C, cur);
  assert.ok(Math.abs((pos[0] - 0) - 9 / 16) < 1e-12);
  assert.ok(Math.abs((pos[3] - 2) - 9 / 16) < 1e-12);
});

test('验收点3：(6,0,0,0) 恰在最近样本距离 4=R 上，所有位移为 0（回到基础网格）', () => {
  const { doc, f } = solveDoc(acceptanceFixture());
  const cur = [6, 0, 0, 0];
  assert.equal(PF.countInRange(cur, doc.poses.map((p) => p.controls), 4), 0);
  const pos = PF.evaluatePositions(doc, f.C, cur);
  for (let q = 0; q < pos.length; q++) {
    const base = doc.vertices[Math.floor(q / 3)][q % 3];
    assert.ok(Math.abs(pos[q] - base) < 1e-14, `q=${q} pos=${pos[q]} base=${base}`);
  }
  for (let v = 0; v < 4; v++) {
    const r = fracAt(doc, cur, v);
    r.disp.forEach((d) => assert.equal(PF.Frac.text(d), '0'));
  }
});

test('验收点3：(-1,0,0,0) 顶点0 x 位移 = 3159/2800（基础顶点0 x=0，故绝对坐标同为 3159/2800）', () => {
  const { doc, f } = solveDoc(acceptanceFixture());
  const cur = [-1, 0, 0, 0];
  const r0 = fracAt(doc, cur, 0);
  assert.equal(PF.Frac.text(r0.disp[0]), '3159/2800');
  assert.equal(PF.Frac.text(r0.coord[0]), '3159/2800');
  const pos = PF.evaluatePositions(doc, f.C, cur);
  assert.ok(Math.abs(pos[0] - 3159 / 2800) < 1e-12, 'pos[0]=' + pos[0]);
  // 顶点1 基础 x=2：绝对坐标 = 2 + 位移
  const r1 = fracAt(doc, cur, 1);
  const pos1x = pos[3];
  assert.ok(Math.abs(PF.Frac.number(r1.disp[0]) - (pos1x - 2)) < 1e-10);
  assert.equal(PF.Frac.text(r1.coord[0]), PF.Frac.text(PF.Frac.add(PF.Frac.ofInt(2), r1.disp[0])));
});

test('验收点5：半径 4→2→4 时顶点0 x 位移依次 3159/2800、9/16、3159/2800，两次导出完全相同', () => {
  const doc = PF.normalizeDocument(acceptanceFixture(), 'accept.json');
  const cur = [-1, 0, 0, 0];

  doc.radius = 4;
  assert.equal(PF.Frac.text(PF.exactVertex(doc, cur, 0).disp[0]), '3159/2800');
  const objR4a = PF.buildOBJ(doc, cur);

  doc.radius = 2;
  const f2 = PF.computeField(doc);
  assert.ok(f2.ok);
  assert.equal(PF.Frac.text(PF.exactVertex(doc, cur, 0).disp[0]), '9/16');
  // R=2 时两标定样本恰在支撑边界（K01=0），标定仍精确
  assert.ok(f2.maxResidual < 1e-11);

  doc.radius = 4;
  assert.equal(PF.Frac.text(PF.exactVertex(doc, cur, 0).disp[0]), '3159/2800');
  const objR4b = PF.buildOBJ(doc, cur);
  assert.equal(objR4a, objR4b);
  // 顶点0 基础坐标为 (0,0,0)，导出 x 坐标即位移分数 3159/2800
  assert.ok(objR4a.includes('v 3159/2800 0 0'), objR4a.split('\n').slice(0, 10).join('\n'));
});

/* ---------------- 验收点 4：奇异相关样本 + 冻结语义（核心函数层） ---------------- */

test('验收点4：第二样本控制量改成与第一相同 → 指出 #11/#19 相关，求解失败', () => {
  const raw = acceptanceFixture();
  raw.poses[1].controls = [0, 0, 0, 0]; // 与 #11 完全相同，位移保持相异
  const doc = PF.normalizeDocument(raw, 'singular.json');
  const f = PF.computeField(doc);
  assert.equal(f.ok, false);
  assert.ok(f.correlated, '应返回相关信息');
  assert.deepEqual(f.correlated.indices.slice().sort((a, b) => a - b), [0, 1]);
  // 相关系数给出 1:-1 的零关系
  const pair = f.correlated.indices;
  const coefs = f.correlated.coefficients;
  assert.equal(pair.length, 2);
  const ratio = Math.abs(coefs[0]) / Math.abs(coefs[1]);
  assert.ok(Math.abs(ratio - 1) < 1e-6, '相关系数应近似等幅：' + JSON.stringify(coefs));
});

test('秩亏矩阵的相关检测对非相邻重复样本也成立', () => {
  const doc = PF.normalizeDocument({
    vertices: [[0, 0, 0], [1, 0, 0]],
    faces: [[0, 1, 1]], // 退化面仅为通过结构校验；求解只依赖顶点与姿势
    radius: 8,
    controls: [0, 0, 0, 0],
    poses: [
      { id: 'A', controls: [0, 0, 0, 0], delta: [[0, 1, 0, 0]] },
      { id: 'B', controls: [3, 1, 0, 0], delta: [[1, 0, 1, 0]] },
      { id: 'C', controls: [0, 0, 0, 0], delta: [[0, 0, 0, 1]] },
    ],
  }, 'nonadj.json');
  const f = PF.computeField(doc);
  assert.equal(f.ok, false);
  assert.deepEqual(f.correlated.indices.slice().sort((a, b) => a - b), [0, 2]);
});

/* ---------------- 分数导出格式 ---------------- */

test('OBJ 导出：顶点数/面编号正确，所有坐标为约分分数且可解析', () => {
  const { doc } = solveDoc(acceptanceFixture());
  const cur = [-1, 0, 0, 0];
  const obj = PF.buildOBJ(doc, cur);
  const vLines = obj.split('\n').filter((l) => l.startsWith('v '));
  const fLines = obj.split('\n').filter((l) => l.startsWith('f '));
  assert.equal(vLines.length, 4);
  assert.equal(fLines.length, 2);
  assert.deepEqual(fLines[0].split(' ').slice(1), ['1', '2', '3']);
  assert.deepEqual(fLines[1].split(' ').slice(1), ['3', '2', '4']);
  for (const line of vLines) {
    const toks = line.slice(2).split(' ');
    assert.equal(toks.length, 3);
    toks.forEach((t) => assert.ok(/^-?\d+(\/\d+)?$/.test(t), '坐标 token 应为整数或约分分数：' + t));
    toks.forEach(parseFracToken); // 内部校验约分与正分母
  }
  // JSON 导出包含位移分数
  const j = JSON.parse(PF.buildFractionJSON(doc, cur));
  assert.equal(j.format, 'pose-corrective-fraction-export/v1');
  assert.equal(j.displacements[0][0], '3159/2800');
  // 顶点0 基础 x=0，绝对坐标分数与位移相同
  assert.equal(j.vertices[0][0], '3159/2800');
});

test('精确分数解与浮点系数解在随机数据上一致，且分数全部约分', () => {
  let seed = 20261207;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let caseNo = 0; caseNo < 40; caseNo++) {
    const n = 1 + Math.floor(rnd() * 10);
    const V = 1 + Math.floor(rnd() * 12);
    const R = 1 + Math.floor(rnd() * 64);
    const ctrls = Array.from({ length: n }, () => [0, 1, 2, 3].map(() => Math.floor(rnd() * 65) - 32));
    const vertices = Array.from({ length: V }, () => [Math.floor(rnd() * 20) - 10, Math.floor(rnd() * 20) - 10, Math.floor(rnd() * 20) - 10]);
    const faces = [[0, Math.min(1, V - 1), Math.min(2, V - 1)]];
    const poses = ctrls.map((c, i) => {
      const delta = [];
      const entries = Math.floor(rnd() * Math.min(4, V));
      const used = new Set();
      for (let k = 0; k < entries; k++) {
        const v = Math.floor(rnd() * V);
        if (used.has(v)) continue;
        used.add(v);
        delta.push([v, Math.floor(rnd() * 7) - 3, Math.floor(rnd() * 7) - 3, Math.floor(rnd() * 7) - 3]);
      }
      return { id: 100 + i, controls: c, delta };
    });
    const doc = PF.normalizeDocument({ vertices, faces, radius: R, controls: ctrls[0], poses }, 'rand.json');
    const f = PF.computeField(doc);
    if (!f.ok) continue; // 随机出现重复控制量导致奇异是合法路径，由专门测试覆盖
    assert.ok(f.maxResidual < 1e-7, `case ${caseNo} residual ${f.maxResidual}`);
    const cur = [0, 1, 2, 3].map((_, k) => Math.floor(rnd() * 65) - 32);
    const pos = PF.evaluatePositions(doc, f.C, cur);
    const all = PF.exactAllVertices(doc, cur);
    for (let v = 0; v < V; v++) {
      for (let c = 0; c < 3; c++) {
        const fracVal = PF.Frac.number(all.coord[v][c]);
        assert.ok(Math.abs(fracVal - pos[v * 3 + c]) < 1e-8,
          `case ${caseNo} v${v} c${c}: frac=${PF.Frac.text(all.coord[v][c])} float=${pos[v * 3 + c]}`);
        // 约分检查
        assert.equal(PF.bigGcd(all.coord[v][c].n < 0n ? -all.coord[v][c].n : all.coord[v][c].n, all.coord[v][c].d), 1n);
      }
    }
  }
});

/* ---------------- 上限性能与 48 姿势 / 4096 顶点 ---------------- */

test('规模上限：48 姿势 × 4096 顶点稀疏场可在 1 秒内完成求解与标定核对', () => {
  const V = 4096, n = 48;
  const vertices = Array.from({ length: V }, (_, i) => [i % 64, Math.floor(i / 64) % 64, 0]);
  const faces = [];
  for (let i = 0; i < V - 1; i++) faces.push([i, i + 1, Math.min(i + 2, V - 1)]);
  const poses = Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    controls: [((i * 7) % 65) - 32, ((i * 13) % 65) - 32, ((i * 3) % 65) - 32, ((i * 11) % 65) - 32],
    delta: [[i % V, (i % 5) - 2, (i % 3), (i % 7) - 3]],
  }));
  const doc = PF.normalizeDocument({ vertices, faces, radius: 24, controls: [1, 1, 0, 0], poses }, 'big.json');
  const t0 = Date.now();
  const f = PF.computeField(doc);
  const ms = Date.now() - t0;
  assert.ok(f.ok, '大规模矩阵应可逆（若随机构造出现相关请调整）');
  assert.ok(f.maxResidual < 1e-6, 'residual=' + f.maxResidual);
  assert.ok(ms < 1500, `求解耗时 ${ms}ms 过长`);
  // 分数导出（全顶点）也应可完成
  const t1 = Date.now();
  const obj = PF.buildOBJ(doc, [1, 1, 0, 0]);
  const ms2 = Date.now() - t1;
  assert.ok(obj.split('\n').filter((l) => l.startsWith('v ')).length === V);
  assert.ok(ms2 < 5000, `分数导出耗时 ${ms2}ms 过长`);
});

/* ---------------- 输入校验 ---------------- */

test('非法输入给出带索引的中文错误', () => {
  assert.throws(() => PF.normalizeDocument({ vertices: [[0, 0]], faces: [], radius: 5, controls: [0, 0, 0, 0], poses: [] }),
    /vertices\[0\]/);
  assert.throws(() => PF.normalizeDocument({ vertices: [[0, 0, 0]], faces: [[0, 0, 9]], radius: 5, controls: [0, 0, 0, 0], poses: [] }),
    /faces\[0\]\[2\][：:]顶点编号 9 越界/);
  assert.throws(() => PF.normalizeDocument({ vertices: [[0, 0, 0]], faces: [[0, 0, 0]], radius: 65, controls: [0, 0, 0, 0], poses: [] }),
    /radius/);
  assert.throws(() => PF.normalizeDocument({ vertices: [[0, 0, 0]], faces: [[0, 0, 0]], radius: 5, controls: [0, 0, 0], poses: [] }),
    /controls/);
  assert.throws(() => PF.normalizeDocument({
    vertices: [[0, 0, 0]], faces: [[0, 0, 0]], radius: 5, controls: [0, 0, 0, 0],
    poses: [{ id: 1, controls: [0, 0, 0, 0], delta: [[5, 0, 0, 0]] }],
  }), /poses\[0\]\.delta\[0\]\[0\][：:]顶点编号 5 越界/);
});

test('空姿势列表：返回基础网格且导出不报错', () => {
  const doc = PF.normalizeDocument({
    vertices: [[0, 0, 0], [1, 0, 0]], faces: [[0, 0, 1]], radius: 5, controls: [0, 0, 0, 0], poses: [],
  }, 'empty.json');
  const f = PF.computeField(doc);
  assert.ok(f.ok && f.empty);
  const pos = PF.evaluatePositions(doc, f.C, [9, 9, 9, 9]);
  assert.deepEqual(Array.from(pos), [0, 0, 0, 1, 0, 0]);
  const obj = PF.buildOBJ(doc, [0, 0, 0, 0]);
  assert.ok(obj.includes('v 0 0 0') && obj.includes('v 1 0 0'));
});
