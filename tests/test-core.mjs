/**
 * 核心引擎回归测试：node tests/test-core.mjs
 * 覆盖：官方样例黄金值、分数字符串、五类停因与优先级、禁行切换、
 * 同面重复经过、相邻片段连续性、导出结构、非法参数。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  trace,
  serializeResult,
  buildMesh,
  parseScalar,
  parseBary,
  TraceError,
  STOP_REASON,
} from '../src/tracer.js';

const here = dirname(fileURLToPath(import.meta.url));
const SAMPLE_PATH = join(here, '..', 'samples', 'unfolded-hatch.json');
const sampleDoc = JSON.parse(readFileSync(SAMPLE_PATH, 'utf8'));

const approx = (actual, expected, tol = 1e-9) => {
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `expected ${actual} ≈ ${expected} (tol ${tol})`,
  );
};
const approx3 = (a, b, tol = 1e-9) => {
  assert.equal(a.length, b.length);
  for (let i = 0; i < 3; i++) approx(a[i], b[i], tol);
};

function runWith(overrides) {
  return trace({
    ...sampleDoc,
    blocked: overrides.blocked ?? sampleDoc.blocked,
    trace: { ...sampleDoc.trace, ...(overrides.trace ?? {}) },
  });
}

/* ---------------- 官方样例黄金值 ---------------- */

test('官方样例：两段穿面，端点与长度精确', () => {
  const r = trace(sampleDoc);
  assert.equal(r.ok, true);
  assert.equal(r.segments.length, 2);

  const [s0, s1] = r.segments;
  assert.equal(s0.face, 0);
  approx3(s0.from, [1, 1, 0], 1e-12);
  approx3(s0.to, [1, 0, 0], 1e-12);
  approx(s0.length, 1, 1e-12);
  assert.deepEqual(s0.edgeOut, [0, 1]);
  assert.equal(s0.endReason, 'cross');

  assert.equal(s1.face, 1);
  approx3(s1.from, [1, 0, 0], 1e-12);
  approx3(s1.to, [1, 0, 0.5], 1e-12);
  approx(s1.length, 0.5, 1e-12);
  assert.deepEqual(s1.edgeIn, [0, 1]);
  assert.equal(s1.endReason, STOP_REASON.LENGTH);

  assert.equal(r.stop.reason, STOP_REASON.LENGTH);
  approx3(r.stop.point, [1, 0, 0.5], 1e-12);
  approx(r.stats.traveled, 1.5, 1e-12);
  assert.equal(r.stats.crossings, 1);

  // 端点误差远小于百万分之一
  const expectedEnds = [[1, 0, 0], [1, 0, 0.5]];
  let err = 0;
  r.segments.forEach((s, i) => {
    for (let k = 0; k < 3; k++) err = Math.max(err, Math.abs(s.to[k] - expectedEnds[i][k]));
  });
  assert.ok(err < 1e-6, `端点误差 ${err} 超过 1e-6`);
});

test('相邻片段端点严格连续（同一交点坐标）', () => {
  const r = trace(sampleDoc);
  for (let i = 1; i < r.segments.length; i++) {
    assert.deepEqual(r.segments[i - 1].to, r.segments[i].from);
  }
});

/* ---------------- 数值解析 ---------------- */

test('parseScalar 支持整数、小数与分数字符串', () => {
  assert.equal(parseScalar('1/3'), 1 / 3);
  assert.equal(parseScalar('3/2'), 1.5);
  assert.equal(parseScalar('-2/5'), -0.4);
  assert.equal(parseScalar('0.5'), 0.5);
  assert.equal(parseScalar(2), 2);
  assert.throws(() => parseScalar('1/0'), TraceError);
  assert.throws(() => parseScalar('abc'), TraceError);
});

test('parseBary 归一化分数重心', () => {
  const w = parseBary(['1/3', '1/3', '1/3'], 't');
  approx(w[0], 1 / 3, 1e-15);
  assert.throws(() => parseBary(['1', '1', '1'], 't'), TraceError);
});

/* ---------------- 停因分类与优先级 ---------------- */

test('方向直指顶点 v0：记 vertex，即使相关边被禁行', () => {
  const r = runWith({
    blocked: [[0, 1], [0, 2]],
    trace: { toward: [1, 0, 0], length: 10 },
  });
  assert.equal(r.stop.reason, STOP_REASON.VERTEX);
  assert.equal(r.stop.vertexId, 0);
  approx3(r.stop.point, [0, 0, 0], 1e-12);
  assert.equal(r.segments.length, 1);
  assert.equal(r.segments[0].endReason, 'vertex');
});

test('长度足够走到开放边 (1,3)：记 open_edge', () => {
  const r = runWith({ trace: { length: 3.5 } });
  assert.equal(r.stop.reason, STOP_REASON.OPEN_EDGE);
  assert.deepEqual(r.stop.edge, [1, 3]);
  assert.deepEqual(r.stop.incidentFaces, [1]);
  approx3(r.stop.point, [1, 0, 2], 1e-10);
  assert.equal(r.segments[1].endReason, 'open_edge');
});

test('长度恰好等于到开放边的距离：优先记 length', () => {
  const r = runWith({ trace: { length: 3 } });
  assert.equal(r.stop.reason, STOP_REASON.LENGTH);
  assert.equal(r.stop.exactAtExit, true);
  approx3(r.stop.point, [1, 0, 2], 1e-10);
  assert.equal(r.segments[1].endReason, 'length');
});

test('长度在面内用尽：记 length 且终点在面内部', () => {
  const r = runWith({ trace: { length: 2.5 } });
  assert.equal(r.stop.reason, STOP_REASON.LENGTH);
  assert.equal(r.stop.exactAtExit, false);
  approx3(r.stop.point, [1, 0, 1.5], 1e-10);
});

test('手设禁行边 (0,1)：停在交点且记 blocked_edge', () => {
  const r = runWith({ blocked: [[0, 1]] });
  assert.equal(r.stop.reason, STOP_REASON.BLOCKED_EDGE);
  assert.deepEqual(r.stop.edge, [0, 1]);
  approx3(r.stop.point, [1, 0, 0], 1e-12);
  assert.equal(r.segments.length, 1);
  assert.equal(r.segments[0].endReason, 'blocked_edge');
});

test('禁行无关边不影响追踪', () => {
  const r = runWith({ blocked: [[0, 2]] });
  assert.equal(r.stop.reason, STOP_REASON.LENGTH);
  assert.equal(r.segments.length, 2);
});

test('非流形边（3 面共用 (0,1)）：记 nonmanifold_edge', () => {
  const doc = {
    ...sampleDoc,
    vertices: [...sampleDoc.vertices, [0, -2, 0]],
    faces: [...sampleDoc.faces, [0, 1, 5]],
    blocked: [],
  };
  const r = trace(doc);
  assert.equal(r.stop.reason, STOP_REASON.NONMANIFOLD_EDGE);
  assert.deepEqual(r.stop.edge, [0, 1]);
  assert.deepEqual(r.stop.incidentFaces.sort(), [0, 1, 3]);
  approx3(r.stop.point, [1, 0, 0], 1e-12);
});

test('blocked 中合法但不属于任何面的边产生警告且不影响追踪', () => {
  // 样例顶点 3 与 4 之间没有任何面共边
  const doc = { ...sampleDoc, blocked: [[3, 4]] };
  const r = trace(doc);
  assert.ok(r.warnings.some((w) => w.includes('[3,4]')));
  assert.equal(r.stop.reason, STOP_REASON.LENGTH);
  assert.equal(r.segments.length, 2);
});

test('blocked 中索引越界直接报错', () => {
  assert.throws(() => runWith({ blocked: [[0, 99]] }), TraceError);
});

/* ---------------- 同面重复经过 ---------------- */

test('锥形扇面环：绕环后再次进入起始面 f0（允许 revisits）', () => {
  // h=2 的五棱锥扇形环；toward 为搜索得到的 U2 扫掠方向对应的重心参考点
  const h = 2;
  const verts = [[0, 0, h]];
  for (let i = 0; i < 5; i++) {
    const a = (i * 2 * Math.PI) / 5;
    verts.push([Math.cos(a), Math.sin(a), 0]);
  }
  const doc = {
    format: 'test-cone',
    vertices: verts,
    faces: [[0, 1, 2], [0, 2, 3], [0, 3, 4], [0, 4, 5], [0, 5, 1]],
    blocked: [],
    trace: {
      face: 0,
      at: ['1/3', '1/3', '1/3'],
      toward: [1.5805787910586377, -1.4185960902587182, 0.8380172992000804],
      length: 20,
    },
  };
  const r = trace(doc);
  const chain = r.segments.map((s) => s.face);
  assert.deepEqual(chain, [0, 1, 2, 3, 4, 0]);
  assert.deepEqual(r.stats.revisits, [{ face: 0, orders: [0, 5] }]);
  assert.equal(r.stop.reason, STOP_REASON.OPEN_EDGE);
  assert.deepEqual(r.stop.edge, [1, 2]);
  approx3(r.stop.point, [0.9983295195292355, 0.0022992191184600247, 4.544975507059235e-16], 1e-9);

  // 全程连续
  for (let i = 1; i < r.segments.length; i++) {
    const a = r.segments[i - 1].to;
    const b = r.segments[i].from;
    assert.ok(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < 1e-12);
  }
  // 段长之和等于累计行程，且每段长度为正
  const sumLen = r.segments.reduce((acc, s) => acc + s.length, 0);
  approx(sumLen, r.stats.traveled, 1e-10);
  assert.ok(r.segments.every((s) => s.length > 0));
});

/* ---------------- 导出结构 ---------------- */

test('serializeResult 结构完整且可 JSON 往返', () => {
  const r = trace(sampleDoc);
  const out = serializeResult(r);
  assert.equal(out.format, 'unfolded-hatch-trace/1');
  assert.equal(out.segments.length, 2);
  assert.ok(Array.isArray(out.start.direction) && out.start.direction.length === 3);
  assert.ok(out.stop.reason && out.stop.reasonChinese);
  assert.ok(!('view' in out.segments[0])); // 视图辅助数据不导出
  const round = JSON.parse(JSON.stringify(out));
  approx3(round.stop.point, [1, 0, 0.5], 1e-12);
  assert.equal(round.segments[1].to[2], 0.5);
});

/* ---------------- 非法输入 ---------------- */

test('非法参数给出 TraceError', () => {
  assert.throws(() => trace({ ...sampleDoc, trace: { ...sampleDoc.trace, face: 99 } }), TraceError);
  assert.throws(() => trace({ ...sampleDoc, trace: { ...sampleDoc.trace, at: [0.5, 0.5, 0] } }), /严格面内/);
  assert.throws(() => trace({ ...sampleDoc, trace: { ...sampleDoc.trace, toward: ['1/3', '1/3', '1/3'] } }), /方向为零|重合/);
  assert.throws(() => trace({ ...sampleDoc, trace: { ...sampleDoc.trace, length: '-1' } }), /负数/);
  assert.throws(() => buildMesh({ vertices: [[0, 0, 0]], faces: [[0, 0, 0]] }), TraceError);
});

test('长度为 0：直接 length 终止且无片段', () => {
  const r = runWith({ trace: { length: 0 } });
  assert.equal(r.segments.length, 0);
  assert.equal(r.stop.reason, STOP_REASON.LENGTH);
  approx3(r.stop.point, [1, 1, 0], 1e-12);
});

/* ---------------- 网格不变量（参数扫描） ---------------- */

function seededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

test('网格参数扫描：连续性 / 长度守恒 / 跨棱拓扑全部成立', () => {
  // 3x3 方格三角网（18 面），随机起线参数
  const n = 3;
  const verts = [];
  for (let y = 0; y <= n; y++) for (let x = 0; x <= n; x++) verts.push([x, y, 0]);
  const id = (x, y) => y * (n + 1) + x;
  const faces = [];
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      faces.push([id(x, y), id(x + 1, y), id(x + 1, y + 1)]);
      faces.push([id(x, y), id(x + 1, y + 1), id(x, y + 1)]);
    }
  }
  const doc = { format: 'grid', vertices: verts, faces, blocked: [] };
  const mesh = buildMesh(doc);
  const rnd = seededRandom(20261205);

  for (let caseIdx = 0; caseIdx < 60; caseIdx++) {
    const fi = Math.floor(rnd() * faces.length);
    // 严格内部重心（随机 Dirichlet-ish）
    const w = [rnd() + 0.15, rnd() + 0.15, rnd() + 0.15];
    const sum = w[0] + w[1] + w[2];
    const at = w.map((x) => x / sum);
    // toward：随机重心（允许越界到延伸平面）
    const tw = [rnd() * 3 - 0.5, rnd() * 3 - 0.5, rnd() * 3 - 0.5];
    const tsum = tw[0] + tw[1] + tw[2];
    const toward = tw.map((x) => x / tsum);
    const length = 0.5 + rnd() * 12;
    const r = trace({ ...doc, trace: { face: fi, at, toward, length } });
    assert.ok(r.ok, `case ${caseIdx}: ${r.stop.message}`);

    // 连续性 + 终点一致
    for (let i = 1; i < r.segments.length; i++) {
      assert.deepEqual(r.segments[i - 1].to, r.segments[i].from);
    }
    const last = r.segments[r.segments.length - 1];
    assert.ok(last, `case ${caseIdx} 至少应有一个片段`);
    for (let k = 0; k < 3; k++) assert.ok(Math.abs(last.to[k] - r.stop.point[k]) < 1e-9);

    // 长度守恒
    const sumLen = r.segments.reduce((a, s) => a + s.length, 0);
    assert.ok(Math.abs(sumLen - r.stop.traveled) < 1e-8, `case ${caseIdx} 长度不守恒`);
    if (r.stop.reason === 'length' && !r.stop.exactAtExit) {
      assert.ok(r.stop.traveled <= length + 1e-9);
    }

    // 所有标记 cross 的段，其出口边在网格中恰有两个面
    for (const s of r.segments) {
      if (s.endReason === 'cross') {
        const e = mesh.edgeMap.get(`${s.edgeOut[0]}|${s.edgeOut[1]}`)
          || mesh.edgeMap.get(`${s.edgeOut[1]}|${s.edgeOut[0]}`);
        assert.equal(e.occurrences.length, 2, `case ${caseIdx} cross 边非流形?`);
      }
    }

    // 停因必须是枚举之一
    assert.ok(Object.values(STOP_REASON).includes(r.stop.reason));
  }
});
