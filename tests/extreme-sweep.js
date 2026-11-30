/* 极端相机/实例压力扫描：贴脸、大 FOV、掠射、近裁剪、强缩放、纯旋转镜像 */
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
function rng(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
const rnd = rng(0xdeadbeef);

function extremeCam(type, radius) {
  const u = rnd(), v = rnd();
  const th = 2 * Math.PI * u, ph = Math.acos(2 * v - 1);
  const dir = [Math.sin(ph) * Math.cos(th), Math.cos(ph), Math.sin(ph) * Math.sin(th)];
  // 距离从极近（0.05R）到很远
  const dist = radius * (0.05 + Math.pow(rnd(), 2) * 8);
  const pos = v3.scale(dir, dist);
  const up = Math.abs(dir[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0];
  const base = { id: 'x', pos, target: [0, 0, 0], up, aspect: 0.4 + rnd() * 3, near: 0.01, far: radius * 100 };
  if (type === 'perspective') {
    // 含极大 FOV（接近 170°）与小 FOV
    return { ...base, type: 'perspective', fovYDeg: 5 + rnd() * 165 };
  }
  return { ...base, type: 'orthographic', orthoHeight: radius * (0.05 + rnd() * 6) };
}

function extremeInstance(k) {
  const mirror = rnd() < 0.5 ? -1 : 1;
  // 强非均匀：单轴可极小或极大
  const pick = () => 0.05 + Math.pow(rnd(), 2) * 6;
  const sx = pick() * mirror, sy = pick(), sz = pick();
  return {
    id: `xi_${k}`,
    matrix: [
      sx, 0, 0, (rnd() - 0.5) * 12,
      0, sy, 0, (rnd() - 0.5) * 12,
      0, 0, sz, (rnd() - 0.5) * 12,
      0, 0, 0, 1,
    ],
  };
}

const sampleDir = path.join(__dirname, '..', 'samples', 'extracted');
for (const f of ['icosphere_sub2.json', 'subdivided_housing.json']) {
  console.log(`\n=== 极端扫描 ${f} ===`);
  const data = JSON.parse(fs.readFileSync(path.join(sampleDir, f), 'utf8'));
  const mesh = MC.loadMeshJSON(data);
  const clusters = MC.clusterMesh(mesh, mesh.params);
  MC.enrichClusters(mesh, clusters);
  let radius = 0;
  for (let i = 0; i < mesh.vertices.length; i += 3)
    radius = Math.max(radius, Math.hypot(mesh.vertices[i], mesh.vertices[i + 1], mesh.vertices[i + 2]));

  let runs = 0, falseCulls = 0, backCulled = 0, frustCulled = 0;
  for (let round = 0; round < 150; round++) {
    const insts = [extremeInstance(0), extremeInstance(1)];
    const cams = [extremeCam('perspective', radius || 3), extremeCam('orthographic', radius || 3)];
    const res = MC.runCulling(mesh, clusters, insts, cams);
    for (const r of res.results) {
      runs++;
      falseCulls += r.falseCulls;
      backCulled += r.backCulledClusters;
      frustCulled += r.frustumCulledClusters;
      ok(r.falseCulls === 0, `${r.instanceId}×${r.cameraId} 零误剔（${r.falseCulls}）`);
    }
  }
  console.log(`  ${runs} 组：背剔 ${backCulled}，锥剔 ${frustCulled}，误剔 ${falseCulls}`);
  ok(falseCulls === 0, '极端相机全部零误剔');
}

// 纯旋转实例（正交矩阵，det 可负）：世界锥角应与局部一致
console.log('\n=== 纯旋转/镜像正交实例 ===');
{
  const data = JSON.parse(fs.readFileSync(path.join(sampleDir, 'subdivided_housing.json'), 'utf8'));
  const mesh = MC.loadMeshJSON(data);
  const clusters = MC.clusterMesh(mesh, mesh.params);
  MC.enrichClusters(mesh, clusters);
  const ang = Math.PI / 5, c = Math.cos(ang), s = Math.sin(ang);
  const rots = [
    { id: 'rotz', matrix: [c, -s, 0, 0, s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
    { id: 'rotx_mirror', matrix: [1, 0, 0, 0, 0, c, -s, 0, 0, s, c, 0, 0, 0, 0, -1].map((x, i) => (i === 15 ? 1 : x)) },
  ];
  // 第二个修正为真镜像（det<0 的正交）
  rots[1] = { id: 'mirror_rot', matrix: [-c, s, 0, 0, s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] };
  const cams = [
    { id: 'p', type: 'perspective', pos: [5, 4, 6], target: [0, 0, 0], up: [0, 1, 0], fovYDeg: 55, aspect: 1.4, near: 0.1, far: 60 },
    { id: 'o', type: 'orthographic', pos: [-5, 2, -4], target: [0, 0, 0], up: [0, 1, 0], orthoHeight: 8, aspect: 1.4, near: 0.1, far: 60 },
  ];
  const res = MC.runCulling(mesh, clusters, rots, cams).results;
  for (const r of res) {
    ok(r.falseCulls === 0, `${r.instanceId}×${r.cameraId} 零误剔`);
    console.log(`  ${r.instanceId}×${r.cameraId}: 可见 ${r.visibleTris}，背剔 ${r.backCulledClusters}，误剔 ${r.falseCulls}`);
  }
}

console.log(`\n${fail === 0 ? '极端扫描全部通过 ✅' : fail + ' 项失败 ❌'}`);
process.exit(fail ? 1 : 0);
