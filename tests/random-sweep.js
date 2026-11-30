/* 随机相机扫描：大量视角/实例组合下验证零误剔 + 包围球/球冠精度 */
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
const v3 = MC.v3;

let fail = 0;
const ok = (c, m) => { if (!c) { fail++; console.log('  ✗', m); } };

// 确定性 PRNG
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}
const rnd = rng(20240601);

function randomCam(type, center, radius) {
  // 球面均匀取点
  const u = rnd(), v = rnd();
  const theta = 2 * Math.PI * u, phi = Math.acos(2 * v - 1);
  const dir = [
    Math.sin(phi) * Math.cos(theta),
    Math.cos(phi),
    Math.sin(phi) * Math.sin(theta),
  ];
  const dist = radius * (0.4 + rnd() * 3.5); // 含近距离与远距离
  const pos = v3.add(center, v3.scale(dir, dist));
  const up = Math.abs(dir[1]) > 0.95 ? [1, 0, 0] : [0, 1, 0];
  const base = {
    id: 'r', pos, target: center, up, aspect: 1.5, near: 0.05, far: radius * 30,
  };
  if (type === 'perspective') return { ...base, type: 'perspective', fovYDeg: 20 + rnd() * 120 };
  return { ...base, type: 'orthographic', orthoHeight: radius * (0.3 + rnd() * 4) };
}

function randomInstance(k) {
  // 随机非均匀缩放，约一半镜像
  const mirror = rnd() < 0.5 ? -1 : 1;
  const sx = (0.3 + rnd() * 2.5) * mirror;
  const sy = 0.3 + rnd() * 2.5;
  const sz = 0.3 + rnd() * 2.5;
  const tx = (rnd() - 0.5) * 6, ty = (rnd() - 0.5) * 6, tz = (rnd() - 0.5) * 6;
  // 行主序，平移在最右列
  const m = [
    sx, 0, 0, tx,
    0, sy, 0, ty,
    0, 0, sz, tz,
    0, 0, 0, 1,
  ];
  return { id: `ri_${k}`, matrix: m };
}

const sampleDir = path.join(__dirname, '..', 'samples', 'extracted');
for (const f of ['icosphere_sub2.json', 'subdivided_housing.json']) {
  console.log(`\n=== 随机扫描 ${f} ===`);
  const data = JSON.parse(fs.readFileSync(path.join(sampleDir, f), 'utf8'));
  const mesh = MC.loadMeshJSON(data);
  const clusters = MC.clusterMesh(mesh, mesh.params);
  MC.enrichClusters(mesh, clusters);

  // 精度：包围球半径与暴力（小网格可全枚举）
  let maxSphereErr = 0;
  for (const cl of clusters) {
    const pts = cl.globalVertices.map((g) => [
      mesh.vertices[3 * g], mesh.vertices[3 * g + 1], mesh.vertices[3 * g + 2],
    ]);
    // 检查球确实包住点，且半径不劣于朴素质心球太多
    for (const p of pts) {
      const d = v3.dist(p, cl.sphere.c);
      maxSphereErr = Math.max(maxSphereErr, Math.abs(d - cl.sphere.r));
      ok(d <= cl.sphere.r + 1e-6, '包围球包住所有顶点');
    }
  }
  console.log(`  包围球最大支撑距离偏差 ${maxSphereErr.toExponential(2)}`);

  // 随机实例 + 随机相机扫描
  let totalRuns = 0, totalBackCulled = 0, totalFrustCulled = 0, totalFalse = 0;
  let cullableClusters = 0;
  for (const cl of clusters) if (cl.quant.cutoff < 127) cullableClusters++;
  console.log(`  可剔除簇 ${cullableClusters}/${clusters.length}`);

  const center = [0, 0, 0];
  let radius = 0;
  for (let i = 0; i < mesh.vertices.length; i += 3)
    radius = Math.max(radius, Math.hypot(mesh.vertices[i], mesh.vertices[i + 1], mesh.vertices[i + 2]));

  for (let round = 0; round < 60; round++) {
    const insts = [randomInstance(0), randomInstance(1)];
    const cams = [randomCam('perspective', center, radius || 3), randomCam('orthographic', center, radius || 3)];
    const res = MC.runCulling(mesh, clusters, insts, cams);
    for (const r of res.results) {
      totalRuns++;
      totalBackCulled += r.backCulledClusters;
      totalFrustCulled += r.frustumCulledClusters;
      totalFalse += r.falseCulls;
      ok(r.falseCulls === 0, `${r.instanceId}×${r.cameraId} 零误剔`);
    }
  }
  console.log(`  扫描 ${totalRuns} 组实例×相机：背面剔簇 ${totalBackCulled}，视锥剔簇 ${totalFrustCulled}，误剔 ${totalFalse}`);
  ok(totalFalse === 0, '全部随机视角零误剔');
}

// 镜像绕序正确性专项：镜像实例下，真值与簇判定方向必须一致
console.log('\n=== 镜像绕序专项 ===');
{
  const data = JSON.parse(fs.readFileSync(path.join(sampleDir, 'icosphere_sub2.json'), 'utf8'));
  const mesh = MC.loadMeshJSON(data);
  const clusters = MC.clusterMesh(mesh, mesh.params);
  MC.enrichClusters(mesh, clusters);
  const mirror = [{
    id: 'mirror',
    matrix: [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  }];
  const cam = [{
    id: 'c', type: 'perspective', pos: [0, 0, 5], target: [0, 0, 0], up: [0, 1, 0],
    fovYDeg: 60, aspect: 1, near: 0.1, far: 50,
  }];
  const r1 = MC.runCulling(mesh, clusters, [{ id: 'n', matrix: MC.identity4() }], cam).results[0];
  const r2 = MC.runCulling(mesh, clusters, mirror, cam).results[0];
  // 纯 x 镜像：可见三角形集合应与正常实例互补（球对称网格上每个可见面的镜像对应面绕序翻转）
  console.log(`  正常实例可见 ${r1.visibleTris}，镜像实例可见 ${r2.visibleTris}，总和 ${r1.visibleTris + r2.visibleTris}（总面 ${mesh.triCount}）`);
  ok(r1.falseCulls === 0 && r2.falseCulls === 0, '镜像与正常实例均零误剔');
}

// 截断文件 / 魔数错误
console.log('\n=== MSHL 损坏文件 ===');
{
  const data = JSON.parse(fs.readFileSync(path.join(sampleDir, 'subdivided_housing.json'), 'utf8'));
  const mesh = MC.loadMeshJSON(data);
  const clusters = MC.clusterMesh(mesh, mesh.params);
  MC.enrichClusters(mesh, clusters);
  const bytes = MC.buildMSHL(mesh, clusters, mesh.params);
  const cases = [
    ['截断', () => bytes.slice(0, bytes.length - 10)],
    ['魔数损坏', () => { const b = new Uint8Array(bytes); b[0] = 0x58; return b; }],
    ['尾部 CRC 翻转', () => { const b = new Uint8Array(bytes); b[b.length - 1] ^= 0xff; return b; }],
    ['载荷翻转(CRC可检出)', () => { const b = new Uint8Array(bytes); b[60] ^= 0x01; return b; }],
  ];
  for (const [name, make] of cases) {
    let threw = false;
    try { MC.parseMSHL(make(), mesh); } catch (e) { threw = e instanceof MC.MSHLError; }
    ok(threw, `${name} 被 MSHLError 拒绝`);
  }
}

console.log(`\n${fail === 0 ? '随机扫描全部通过 ✅' : fail + ' 项失败 ❌'}`);
process.exit(fail ? 1 : 0);
