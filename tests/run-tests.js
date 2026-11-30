/* Node 端正确性/性能测试：node -I 风格独立运行，不依赖 node_modules */
'use strict';
const path = require('path');
const fs = require('fs');
require(path.join(__dirname, '..', 'js', 'matvec.js'));
require(path.join(__dirname, '..', 'js', 'crc32.js'));
require(path.join(__dirname, '..', 'js', 'mesh.js'));
require(path.join(__dirname, '..', 'js', 'cluster.js'));
require(path.join(__dirname, '..', 'js', 'geometry.js'));
require(path.join(__dirname, '..', 'js', 'culling.js'));
require(path.join(__dirname, '..', 'js', 'mshl.js'));
const MC = global.MC;

let failures = 0;
function check(cond, msg) {
  if (!cond) { failures++; console.log('  ✗ FAIL:', msg); }
  else console.log('  ✓', msg);
}
const v3 = MC.v3;

function bruteMinSphere(points) {
  // 暴力：枚举 1-4 点支撑（小规模对照用）
  const n = points.length;
  let best = null;
  const consider = (c, r) => {
    if (points.every((p) => v3.dist(c, p) <= r + 1e-9) && (!best || r < best.r)) best = { c, r };
  };
  for (let i = 0; i < n; i++) consider(points[i].slice(), 0);
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    const c = v3.scale(v3.add(points[i], points[j]), 0.5);
    consider(c, v3.dist(points[i], points[j]) / 2);
  }
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) for (let k = j + 1; k < n; k++) {
    const s = MC.minBoundingSphere.__sphereFrom3 ? null : null;
    // 用 geometry 内部逻辑：直接三点圆（通过包围球函数对三点集）
    const sub = MC.minBoundingSphere([points[i], points[j], points[k]]);
    consider(sub.c, sub.r);
  }
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++)
    for (let k = j + 1; k < n; k++) for (let l = k + 1; l < n; l++) {
      const sub = MC.minBoundingSphere([points[i], points[j], points[k], points[l]]);
      consider(sub.c, sub.r);
    }
  return best;
}

function bruteMinCap(normals) {
  // 暴力枚举 1/2/3 点候选，取覆盖全部的最小半角
  const n = normals.length;
  let best = { halfAngle: Infinity, axis: null };
  const consider = (axis, ang) => {
    if (normals.every((q) => v3.dot(q, axis) >= Math.cos(ang) - 1e-9) && ang < best.halfAngle)
      best = { halfAngle: ang, axis: axis.slice() };
  };
  for (let i = 0; i < n; i++) consider(normals[i], 0);
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    const s = v3.add(normals[i], normals[j]);
    if (v3.len(s) < 1e-12) continue;
    const axis = v3.normalize(s);
    const ang = Math.acos(Math.max(-1, Math.min(1, v3.dot(normals[i], axis))));
    consider(axis, ang);
  }
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) for (let k = j + 1; k < n; k++) {
    const cap = MC.minNormalCap([normals[i], normals[j], normals[k]]);
    if (cap.cullable) consider(cap.axis, cap.halfAngle);
  }
  return best;
}

function validateClustering(mesh, clusters, params) {
  const used = new Uint8Array(mesh.triCount);
  let totalV = 0, totalP = 0;
  for (let k = 0; k < clusters.length; k++) {
    const cl = clusters[k];
    check(cl.vertCount <= params.maxVerts, `cluster[${k}] vertCount ${cl.vertCount} <= maxVerts`);
    check(cl.primCount <= params.maxPrims, `cluster[${k}] primCount ${cl.primCount} <= maxPrims`);
    check(cl.vertCount >= 3 && cl.primCount >= 1, `cluster[${k}] 非空`);
    check(cl.vertOffset === totalV && cl.primOffset === totalP, `cluster[${k}] 偏移紧凑`);
    totalV += cl.vertCount; totalP += cl.primCount * 3;
    check(new Set(cl.globalVertices).size === cl.vertCount, `cluster[${k}] 全局顶点唯一`);
    check(cl.localIndices.length === cl.primCount * 3, `cluster[${k}] 局部索引长度`);
    for (const li of cl.localIndices) check(li < cl.vertCount, `cluster[${k}] 局部索引不越界`);
    for (const t of cl.triangles) {
      check(!used[t], `三角形 ${t} 不重复入簇`);
      used[t] = 1;
    }
  }
  for (let t = 0; t < mesh.triCount; t++) {
    const isDeg = mesh.faceNormal[3 * t] === 0 && mesh.faceNormal[3 * t + 1] === 0 &&
      mesh.faceNormal[3 * t + 2] === 0;
    check(used[t] === (isDeg ? 0 : 1), `三角形 ${t} 覆盖正确（退化跳过）`);
  }
}

function fullPipeline(data, label) {
  console.log(`\n=== ${label} ===`);
  const mesh = MC.loadMeshJSON(data);
  console.log(`  顶点 ${mesh.vertices.length / 3}，三角形 ${mesh.triCount}，退化 ${mesh.degenerate.length}`);
  const t0 = performance.now();
  const clusters = MC.clusterMesh(mesh, mesh.params);
  const t1 = performance.now();
  MC.enrichClusters(mesh, clusters);
  const t2 = performance.now();
  const cull = MC.runCulling(mesh, clusters, mesh.instances, mesh.cameras);
  const t3 = performance.now();
  console.log(`  簇数 ${clusters.length}，分簇 ${(t1 - t0).toFixed(1)}ms，几何 ${(t2 - t1).toFixed(1)}ms，剔除 ${(t3 - t2).toFixed(1)}ms，全流程 ${(t3 - t0).toFixed(1)}ms`);
  validateClustering(mesh, clusters, mesh.params);

  // 几何抽查：每个簇球包住全部点；球冠覆盖全部法线
  for (let k = 0; k < clusters.length; k++) {
    const cl = clusters[k];
    for (const g of cl.globalVertices) {
      const p = [mesh.vertices[3 * g], mesh.vertices[3 * g + 1], mesh.vertices[3 * g + 2]];
      check(v3.dist(p, cl.sphere.c) <= cl.sphere.r + 1e-7, `cluster[${k}] 包围球包住顶点 ${g}`);
    }
    if (cl.cone.cullable) {
      for (const t of cl.triangles) {
        const n = [mesh.faceNormal[3 * t], mesh.faceNormal[3 * t + 1], mesh.faceNormal[3 * t + 2]];
        const d = v3.dot(n, cl.cone.axis);
        const ang = Math.acos(Math.max(-1, Math.min(1, d)));
        check(ang <= cl.cone.halfAngle + 1e-7, `cluster[${k}] 球冠覆盖三角形 ${t}`);
      }
    }
    // 量化保守性
    const q = cl.quant;
    if (q.cutoff < 127) {
      for (const t of cl.triangles) {
        const n = [mesh.faceNormal[3 * t], mesh.faceNormal[3 * t + 1], mesh.faceNormal[3 * t + 2]];
        const theta = Math.acos(Math.max(-1, Math.min(1, v3.dot(n, q.axisDec))));
        check(Math.sin(theta) <= q.cutoff / 127 + 1e-9, `cluster[${k}] cutoff 保守覆盖 tri ${t} (sin=${Math.sin(theta).toFixed(4)}, cut=${(q.cutoff / 127).toFixed(4)})`);
      }
    }
  }

  // 零误剔
  check(cull.totalFalseCulls === 0, `零误剔（误剔 ${cull.totalFalseCulls} 个三角形）`);
  for (const r of cull.results) {
    console.log(`  ${r.instanceId} × ${r.cameraId}: 可见 ${r.visibleTris}，剔簇 ${r.culledClusters}(背 ${r.backCulledClusters}/锥 ${r.frustumCulledClusters})，误剔 ${r.falseCulls}`);
    if (r.falseCulls) console.log('    误剔三角形:', r.falseCullList.slice(0, 20));
  }

  // MSHL 往返
  const bytes = MC.buildMSHL(mesh, clusters, mesh.params);
  const reparsed = MC.parseMSHL(new Uint8Array(bytes), mesh);
  check(reparsed.meshletCount === clusters.length, 'MSHL 往返簇数一致');
  check(reparsed.clusters.every((c, i) =>
    c.vertCount === clusters[i].vertCount && c.primCount === clusters[i].primCount &&
    c.globalVertices.every((g, j) => g === clusters[i].globalVertices[j]) &&
    Array.from(c.localIndices).every((x, j) => x === clusters[i].localIndices[j])),
    'MSHL 往返顶点/索引一致');
  const reBytes = MC.buildMSHL(mesh, reparsed.clusters, mesh.params);
  check(Buffer.from(reBytes).equals(Buffer.from(bytes)), 'MSHL 重新编码字节级一致');

  // 坏 CRC
  const bad = new Uint8Array(bytes); bad[30] ^= 0xff;
  let threw = false;
  try { MC.parseMSHL(bad, mesh); } catch (e) { threw = e instanceof MC.MSHLError; }
  check(threw, '坏 CRC 报 MSHLError');

  return { mesh, clusters, cull, bytes, ms: t3 - t0 };
}

// ---------- 样例 ----------
const sampleDir = path.join(__dirname, '..', 'samples', 'extracted');
for (const f of ['icosphere_sub2.json', 'subdivided_housing.json']) {
  const data = JSON.parse(fs.readFileSync(path.join(sampleDir, f), 'utf8'));
  fullPipeline(data, f);
}

// ---------- 小规模暴力对照 ----------
console.log('\n=== 暴力对照（随机小簇）===');
{
  const rnd = (() => { let s = 12345; return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; }; })();
  for (let trial = 0; trial < 40; trial++) {
    const n = 3 + Math.floor(rnd() * 8);
    const pts = Array.from({ length: n }, () => [rnd() * 4 - 2, rnd() * 4 - 2, rnd() * 4 - 2]);
    const got = MC.minBoundingSphere(pts);
    const ref = bruteMinSphere(pts);
    check(Math.abs(got.r - ref.r) <= 1e-6 + 1e-7 * Math.max(1, ref.r),
      `trial ${trial} 包围球半径 ${got.r.toFixed(6)} vs 暴力 ${ref.r.toFixed(6)}`);
  }
  for (let trial = 0; trial < 40; trial++) {
    const n = 2 + Math.floor(rnd() * 8);
    // 构造聚集法线，保证多半可剔除
    const base = v3.normalize([rnd() - 0.5, rnd() - 0.5, rnd() - 0.5]);
    const norms = Array.from({ length: n }, () => {
      const t = v3.normalize(v3.add(base, v3.scale([rnd() - 0.5, rnd() - 0.5, rnd() - 0.5], 0.8)));
      return t;
    });
    const got = MC.minNormalCap(norms);
    const ref = MC.minNormalCapExhaustive(norms);
    const sameCullable = got.cullable === ref.cullable;
    check(sameCullable, `trial ${trial} 球冠可剔除性与暴力枚举一致`);
    if (got.cullable && ref.cullable)
      check(Math.abs(got.halfAngle - ref.halfAngle) <= 1e-6,
        `trial ${trial} 球冠半角 ${got.halfAngle.toFixed(6)} vs 暴力 ${ref.halfAngle.toFixed(6)}`);
  }
}

// ---------- 4 万面性能 ----------
console.log('\n=== 4 万面压力测试 ===');
{
  // 2*n*n ≈ 40000 → n=141 → 39762 三角形
  const data = MC.generateStressMesh(141, { maxVerts: 32, maxPrims: 64, coneWeight: 0.5, injectDegenerate: true });
  const tris = data.indices.length / 3;
  console.log(`  三角形数 ${tris}`);
  const r = fullPipeline(data, 'stress 40k');
  check(r.ms <= 2500, `全流程 ${r.ms.toFixed(0)}ms <= 2500ms`);
  check(r.mesh.degenerate.length === 1, '注入退化面被记录并跳过');
}

// ---------- 错误输入 ----------
console.log('\n=== 错误输入处理 ===');
{
  const base = JSON.parse(fs.readFileSync(path.join(sampleDir, 'subdivided_housing.json'), 'utf8'));
  const cases = [
    ['越界索引', (d) => { d.indices[0] = 99999; }],
    ['非整数索引', (d) => { d.indices[1] = 1.5; }],
    ['非法 maxVerts', (d) => { d.maxVerts = 8; }],
    ['非法 maxPrims', (d) => { d.maxPrims = 200; }],
    ['非法 coneWeight', (d) => { d.coneWeight = 2; }],
    ['奇异实例', (d) => { d.instances[0].matrix[0] = 0; d.instances[0].matrix[5] = 0; }],
    ['坏末行', (d) => { d.instances[0].matrix[15] = 2; }],
    ['相机重合', (d) => { d.cameras[0].target = d.cameras[0].pos.slice(); }],
    ['非有限坐标', (d) => { d.vertices[0][1] = NaN; }],
    ['indices 非 3 倍数', (d) => { d.indices.pop(); }],
  ];
  for (const [name, mut] of cases) {
    const d = JSON.parse(JSON.stringify(base));
    mut(d);
    let ok = false, loc = '';
    try { MC.loadMeshJSON(d); } catch (e) { ok = e instanceof MC.MeshError; loc = e.location || ''; }
    check(ok, `${name} 被拒绝（位置 ${loc}）`);
  }
  // 退化面不报错
  const d = JSON.parse(JSON.stringify(base));
  d.vertices.push([99, 99, 99], [100, 99, 99], [99.5, 99, 99]);
  const nv = d.vertices.length;
  d.indices.push(nv - 3, nv - 2, nv - 1);
  const m = MC.loadMeshJSON(d);
  check(m.degenerate.length === 1 && m.degenerate[0] === m.triCount - 1, '退化面进入退化清单而非报错');
}

// ---------- 确定性 ----------
console.log('\n=== 确定性 ===');
{
  const data = JSON.parse(fs.readFileSync(path.join(sampleDir, 'icosphere_sub2.json'), 'utf8'));
  const m1 = MC.loadMeshJSON(data);
  const c1 = MC.clusterMesh(m1, m1.params);
  const m2 = MC.loadMeshJSON(JSON.parse(JSON.stringify(data)));
  const c2 = MC.clusterMesh(m2, m2.params);
  const same = c1.length === c2.length && c1.every((c, i) =>
    c.triangles.length === c2[i].triangles.length &&
    c.triangles.every((t, j) => t === c2[i].triangles[j]));
  check(same, '同输入两次分簇结果逐三角形一致');
}

console.log(`\n${failures === 0 ? '全部通过 ✅' : failures + ' 项失败 ❌'}`);
process.exit(failures ? 1 : 0);
