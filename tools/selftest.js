/*
 * 核心语义自检 + 验收点数值对拍 + 2 万步性能基准（Node，无依赖）。
 * 运行: node tools/selftest.js
 */
'use strict';
const path = require('path');
const fs = require('fs');
const VLCore = require(path.join(__dirname, '..', 'js', 'core.js'));

let failures = 0;
let checks = 0;
function ok(cond, msg) {
  checks++;
  if (!cond) { failures++; console.error('  ✗ FAIL:', msg); }
  else console.log('  ✓', msg);
}
function eq(a, b, msg) {
  ok(JSON.stringify(a) === JSON.stringify(b), msg + ` （实际 ${JSON.stringify(a)}，期望 ${JSON.stringify(b)}）`);
}
function approxMs(ms, limit, msg) {
  ok(ms < limit, `${msg}：${ms.toFixed(1)}ms < ${limit}ms`);
}

// ---------- 暴力同步迭代预言机（独立实现，直接按方程扫格） ----------
function bruteForce(data) {
  const norm = VLCore.normalizeData(data);
  // 用 Map 组织全部格子（所有声明区块初始都加载）
  const chunks = new Map();
  for (const cd of norm.chunks) {
    const key = VLCore.chunkKey(cd.at[0], cd.at[1], cd.at[2]);
    const cells = new Map(); // i -> {emit:[3], atten:[3], solid}
    chunks.set(key, { at: cd.at, cells });
    for (const d of cd.cells) {
      const p = d.at;
      const i = VLCore.cellIndex(p[0], p[1], p[2]);
      const emit = d.emit ? d.emit.slice() : [0, 0, 0];
      const atten = d.atten ? d.atten.slice() : [1, 1, 1];
      const solid = !!d.solid;
      cells.set(i, { emit, atten, solid });
    }
  }
  const DIRS = [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]];
  function settings(chunkKey_, i) { return chunks.get(chunkKey_).cells.get(i) || null; }
  function neighbor(chKey, at3, d) {
    const ch = chunks.get(chKey);
    const [cx, cy, cz] = ch.at;
    const [x, y, z] = at3;
    const nx = x + DIRS[d][0], ny = y + DIRS[d][1], nz = z + DIRS[d][2];
    if (nx >= 0 && nx < 16 && ny >= 0 && ny < 16 && nz >= 0 && nz < 16) {
      return [chKey, VLCore.cellIndex(nx, ny, nz), [nx, ny, nz]];
    }
    const nkey = VLCore.chunkKey(cx + DIRS[d][0], cy + DIRS[d][1], cz + DIRS[d][2]);
    const nch = chunks.get(nkey);
    if (!nch) return null;
    const lx = (nx + 16) & 15, ly = (ny + 16) & 15, lz = (nz + 16) & 15;
    return [nkey, VLCore.cellIndex(lx, ly, lz), [lx, ly, lz]];
  }
  // 光场：key -> Uint8Array(12288)
  const L = new Map();
  for (const [k, ch] of chunks) {
    const arr = new Uint8Array(VLCore.RGB_BYTES);
    for (const [i, s] of ch.cells) if (!s.solid) for (let c = 0; c < 3; c++) arr[i * 3 + c] = s.emit[c];
    L.set(k, arr);
  }
  for (let sweep = 0; sweep < 256; sweep++) {
    let changed = false;
    const next = new Map();
    for (const [k, arr] of L) next.set(k, new Uint8Array(arr));
    for (const [k, ch] of chunks) {
      const cur = L.get(k), nxt = next.get(k);
      for (let z = 0; z < 16; z++) for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
        const i = VLCore.cellIndex(x, y, z);
        const s = ch.cells.get(i);
        if (s && s.solid) { for (let c=0;c<3;c++) nxt[i*3+c]=0; continue; }
        for (let c = 0; c < 3; c++) {
          let best = s ? s.emit[c] : 0;
          for (let d = 0; d < 6; d++) {
            const nb = neighbor(k, [x, y, z], d);
            if (!nb) continue;
            const [nk, ni] = nb;
            const ns = settings(nk, ni);
            if (ns && ns.solid) continue; // 邻格实心不传入（传播目标是当前格；这里检查的是“邻格作为源/路径”）
            const nv = L.get(nk)[ni * 3 + c];
            const cand = Math.max(0, nv - (s ? s.atten[c] : 1));
            if (cand > best) best = cand;
          }
          if (best > 15) best = 15;
          if (nxt[i*3+c] !== best) { nxt[i*3+c] = best; changed = true; }
        }
      }
    }
    for (const [k, arr] of next) L.set(k, arr);
    if (!changed) break;
  }
  return { chunks, L };
}

function oracleCell(ora, key, at) {
  const i = VLCore.cellIndex(at[0], at[1], at[2]);
  const arr = ora.L.get(key);
  return [arr[i*3], arr[i*3+1], arr[i*3+2]];
}

// ---------- 验收点 1：样例初始 / 卸载 / 重载 / 导出 ----------
console.log('\n== 验收1：samples/block-light.json 接缝与卸载重载 ==');
const sampleText = fs.readFileSync(path.join(__dirname, '..', 'samples', 'block-light.json'), 'utf8');
const sample = JSON.parse(sampleText);
const eng1 = VLCore.createEngine();
eng1.loadJSON(sampleText);
eq(eng1.getCell([1,0,0],[0,3,3]).light, [6,1,0], '初始：区块[1,0,0]局部[0,3,3] = (6,1,0)');
eq(eng1.getCell([0,0,0],[15,3,3]).light, [7,2,0], '初始：灯格[15,3,3] = (7,2,0)');
const e1u = eng1.step(); // unload [0,0,0]
eq(eng1.getCell([1,0,0],[0,3,3]).light, [0,0,0], '单步卸载后：右区接缝格 = (0,0,0)');
eq(e1u.chunks.map(c=>c.key), ['1,0,0'], '卸载步变化清单只列前后都加载的右区');
const e1l = eng1.step(); // load
eq(eng1.getCell([1,0,0],[0,3,3]).light, [6,1,0], '重载后：右区接缝格恢复 (6,1,0)');
eq(e1l.chunks.map(c=>c.key), ['1,0,0'], '重载步变化清单仍只列右区');
// 三次导出同一格（初始/卸载/重载 三个时刻）
const exp0 = eng1.exportRGB([1,0,0]); // 当前在重载后
ok(exp0.length === 12288, '导出长度 12288');
const offB = 3 * VLCore.cellIndex(0,3,3);
eq([exp0[offB], exp0[offB+1], exp0[offB+2]], [6,1,0], '导出 chunk[1,0,0] [0,3,3] 字节与页面一致');
eng1.goto(1);
const expU = eng1.exportRGB([1,0,0]);
eq([expU[offB], expU[offB+1], expU[offB+2]], [0,0,0], '卸载时刻导出右区同格 = 0');
eng1.goto(0);
const expI = eng1.exportRGB([1,0,0]);
eq([expI[offB], expI[offB+1], expI[offB+2]], [6,1,0], '初始时刻导出右区同格 = (6,1,0)');
// 验收6 的偏移公式：chunk[0,0,0] [15,3,3]
const expA = eng1.exportRGB([0,0,0]);
const offA = 3 * (15 + 16*3 + 256*3);
eq(offA, 2493, '偏移公式 3×(15+16×3+256×3)=2493');
eq([expA[offA], expA[offA+1], expA[offA+2]], [7,2,0], '导出 chunk[0,0,0] [15,3,3] = (7,2,0)');

// ---------- 验收点 2：目标衰减非默认的直线通道 ----------
console.log('\n== 验收2：跨接缝直线 + 目标格衰减 (2,1,1) ==');
const case2 = {
  chunks: [
    { at: [0,0,0], cells: [
      { at: [14,3,3], emit: [8,0,0] },
      { at: [15,3,3], atten: [2,1,1] },
    ]},
    { at: [1,0,0], cells: [
      { at: [1,3,3], emit: [0,7,4] },
    ]},
  ],
  events: [],
};
const eng2 = VLCore.createEngine();
eng2.loadData(case2);
eq(eng2.getCell([0,0,0],[15,3,3]).light, [6,5,2], 'x=15 光值 = (6,5,2)');
eq(eng2.getCell([1,0,0],[0,3,3]).light, [5,6,3], 'x=16 光值 = (5,6,3)');
// 与暴力预言机全格对拍
const ora2 = bruteForce(case2);
let mismatch2 = 0;
for (const key of ['0,0,0','1,0,0']) {
  const ch = eng2.getChunk(key);
  for (let i=0;i<4096;i++) {
    const got = [ch.light[i*3], ch.light[i*3+1], ch.light[i*3+2]];
    const want = oracleCell(ora2, key, [i&15,(i>>4)&15,i>>8]);
    if (JSON.stringify(got)!==JSON.stringify(want)) { mismatch2++; if (mismatch2<=5) console.error('  mismatch', key, i, got, want); }
  }
}
ok(mismatch2===0, '验收2 全 8192 格与暴力预言机一致');

// ---------- 验收点 3：7→4、卸载断开、重载保留设置、改实心 ----------
console.log('\n== 验收3：卸载断开 / 重载保留设置 / 实心屏蔽 ==');
const case3 = {
  chunks: [
    { at: [0,0,0], cells: [{ at: [15,3,3], emit: [7,0,0] }] },
    { at: [1,0,0], cells: [] },
  ],
  events: [
    { op: 'set', chunk: [0,0,0], at: [15,3,3], emit: [4,0,0] },
    { op: 'unload', chunk: [0,0,0] },
    { op: 'load', chunk: [0,0,0] },
    { op: 'set', chunk: [0,0,0], at: [15,3,3], solid: true },
  ],
};
const eng3 = VLCore.createEngine();
eng3.loadData(case3);
eq(eng3.getCell([1,0,0],[0,3,3]).light[0], 6, '初始(灯7) 右边界 = 6');
eng3.step(); // 7 -> 4
eq(eng3.getCell([1,0,0],[0,3,3]).light[0], 3, '灯改为4后 右边界 = 3');
const s2 = eng3.step(); // unload
eq(eng3.getCell([1,0,0],[0,3,3]).light[0], 0, '左区卸载后 右边界 = 0');
eq(s2.chunks.map(c=>c.key), ['1,0,0'], '卸载清单只列右区');
const s3 = eng3.step(); // reload
eq(eng3.getCell([1,0,0],[0,3,3]).light[0], 3, '重载后 右边界回到 3（设置保留为4）');
eq(s3.chunks.map(c=>c.key), ['1,0,0'], '重载清单只列右区');
const s4 = eng3.step(); // solid
eq(eng3.getCell([1,0,0],[0,3,3]).light[0], 0, '灯格改实心(保留emit=4)后 右边界 = 0');
eq(eng3.getCell([0,0,0],[15,3,3]).light, [0,0,0], '实心灯格自身光值为 0');
ok(s4.chunks.some(c=>c.key==='0,0,0') && s4.chunks.some(c=>c.key==='1,0,0'), '实心步清单同时含左右两区');

// ---------- 验收点 4：加弱红灯 / 卸载重载只列右区 / 删除弱灯清单空 ----------
console.log('\n== 验收4：第二盏弱红灯与删除 Dominance ==');
const case4 = {
  chunks: [
    { at: [0,0,0], cells: [{ at: [15,3,3], emit: [7,2,0] }] },
    { at: [1,0,0], cells: [] },
  ],
  events: [
    { op: 'set', chunk: [0,0,0], at: [14,3,3], emit: [6,0,0] }, // 相邻弱红灯
    { op: 'unload', chunk: [0,0,0] },
    { op: 'load', chunk: [0,0,0] },
    { op: 'remove', chunk: [0,0,0], at: [14,3,3] },             // 删除弱灯
  ],
};
const eng4 = VLCore.createEngine();
eng4.loadData(case4);
const exportBeforeDelete = eng4.exportRGB([0,0,0]).slice();
const eAdd = eng4.step();
const eUnload = eng4.step();
const eReload = eng4.step();
const eDel = eng4.step();
eq(eUnload.chunks.map(c=>c.key), ['1,0,0'], '卸载左区：清单只列右区');
eq(eReload.chunks.map(c=>c.key), ['1,0,0'], '重载恢复传播：清单仍只列右区');
eq(eDel.chunks, [], '删除被完全压制的弱灯：清单为空');
const exportAfterDelete = eng4.exportRGB([0,0,0]);
ok(Buffer.from(exportBeforeDelete).equals(Buffer.from(exportAfterDelete)), '删除弱灯后左区导出字节不变');
// 右区在删除前后也一致（弱灯从未影响任何格）
eq(eng4.getCell([1,0,0],[0,3,3]).light, [6,1,0], '删除后右区接缝仍为 (6,1,0)');

// ---------- 验收点 5：64 空区块 × 20000 步性能与清单 ----------
console.log('\n== 验收5：64 区块 / 20000 步压测 ==');
const bench = VLCore.benchmarkRun();
eq(bench.steps, 20000, '回放 20000 步');
eq(bench.ledgerCount, 20000, '逐步变化清单保留 20000 条');
ok(bench.onlyLampChunk, '每步清单只列灯所在区块 [0,0,0]');
ok(bench.allBlack, '第 20000 步（偶数步）后末帧全黑');
eq(bench.finalLampLight, [0,0,0], '末帧灯格 [8,8,8] = (0,0,0)');
ok(bench.under8s, '核心回放耗时 < 8000ms');
approxMs(bench.ms, 2000, '核心回放性能余量（期望 <2s）');
console.log(`     压测核心耗时 ${bench.ms.toFixed(1)}ms（含清单构建），整轮 ${bench.totalMs.toFixed(1)}ms`);

// 额外：灯放在 4×4×4 网格的对角区块 [3,3,3] 也正确且快速
const dataB2 = VLCore.benchmarkData();
dataB2.events.forEach(e => { e.chunk = [3,3,3]; });
const engB2 = VLCore.createEngine();
const t0 = Date.now();
engB2.loadData(dataB2);
const r2 = engB2.runAll();
const dt2 = Date.now() - t0;
ok(r2.entries.every(e => e.chunks.length === 1 && e.chunks[0].key === '3,3,3'), '对角区块灯：每步只列 [3,3,3]');
ok(engB2.getCell([3,3,3],[8,8,8]).light[0] === 0, '对角场景末帧全黑（灯格）');
console.log(`     对角压测（含载入）${dt2}ms，回放 ${r2.ms.toFixed(1)}ms`);

// ---------- 随机小模型 vs 暴力预言机 ----------
console.log('\n== 随机对拍（引擎堆求解 vs 暴力迭代） ==');
function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
let randCases = 0, randCells = 0;
for (let seed = 1; seed <= 120; seed++) {
  const r = rng(seed * 7919 + 13);
  const nChunks = 1 + Math.floor(r() * 4); // 1..4 个相邻区块
  const chunks = [];
  const usedKeys = new Set();
  // 沿 x 方向铺邻接区块，可能加 y/z 偏移
  let cx = 0, cy = 0, cz = 0;
  for (let ci = 0; ci < nChunks; ci++) {
    if (ci > 0) {
      const axis = Math.floor(r() * 3);
      const step = r() < 0.8 ? 1 : -1;
      if (axis === 0) cx += step; else if (axis === 1) cy += step; else cz += step;
    }
    const at = [cx, cy, cz];
    if (usedKeys.has(VLCore.chunkKey(...at))) { ci--; continue; }
    usedKeys.add(VLCore.chunkKey(...at));
    const cells = [];
    const nCells = 1 + Math.floor(r() * 10);
    for (let k = 0; k < nCells; k++) {
      const p = [Math.floor(r()*16), Math.floor(r()*16), Math.floor(r()*16)];
      const desc = { at: p };
      if (r() < 0.7) desc.emit = [Math.floor(r()*16), Math.floor(r()*16), Math.floor(r()*16)];
      if (r() < 0.5) desc.atten = [1+Math.floor(r()*15), 1+Math.floor(r()*15), 1+Math.floor(r()*15)];
      if (r() < 0.25) desc.solid = true;
      cells.push(desc);
    }
    chunks.push({ at, cells });
  }
  const data = { chunks, events: [] };
  const eng = VLCore.createEngine();
  let threw = null;
  try { eng.loadData(data); } catch (e) { threw = e; }
  ok(!threw, `随机用例 seed=${seed} 载入成功${threw ? '：' + threw.message : ''}`);
  if (threw) continue;
  const ora = bruteForce(data);
  let bad = 0;
  for (const cd of chunks) {
    const key = VLCore.chunkKey(cd.at[0], cd.at[1], cd.at[2]);
    const ch = eng.getChunk(key);
    for (let i = 0; i < 4096; i++) {
      randCells++;
      const got = [ch.light[i*3], ch.light[i*3+1], ch.light[i*3+2]];
      const want = oracleCell(ora, key, [i&15,(i>>4)&15,i>>8]);
      if (JSON.stringify(got) !== JSON.stringify(want)) {
        bad++;
        if (bad <= 3) console.error('  mismatch seed', seed, key, 'i', i, 'got', got, 'want', want);
      }
    }
  }
  ok(bad === 0, `随机用例 seed=${seed} 全格一致（${chunks.length} 区块）`);
  randCases++;
}
console.log(`     随机对拍 ${randCases} 个模型 / ${randCells} 格`);

// ---------- 事件别名与容错 ----------
console.log('\n== Schema 别名与边界 ==');
const aliasData = {
  chunks: [{ at: [0,0,0], cells: [{ pos: [0,0,0], color: [3,1,0], decay: 4, opaque: false }] }],
  events: [
    { type: 'unload', region: [0,0,0] },
    { type: 'load', region: [0,0,0] },
    { op: 'set', chunk: [0,0,0], pos: [0,0,0], rgb: [0,0,0] },
  ],
};
const engA = VLCore.createEngine();
engA.loadData(aliasData);
eq(engA.getCell([0,0,0],[0,0,0]).atten, [4,4,4], '衰减标量别名 decay=4 三通道生效');
eq(engA.getCell([0,0,0],[0,0,0]).light, [3,1,0], '别名 color/pos 初始发光生效');
engA.step();
ok(!engA.getChunk([0,0,0]).loaded, 'type/region 别名 unload 生效');
engA.step();
ok(engA.getChunk([0,0,0]).loaded, 'type/region 别名 load 生效');
engA.step();
eq(engA.getCell([0,0,0],[0,0,0]).light, [0,0,0], 'rgb 别名改格清零生效');

let errMsg = '';
try { VLCore.createEngine().loadJSON('{not json'); } catch (e) { errMsg = e.message; }
ok(/JSON 解析失败/.test(errMsg), '非法 JSON 报明原因');
try { VLCore.createEngine().loadData({ chunks: [], events: [ {op:'nope', chunk:[0,0,0]} ] }); } catch (e) { errMsg = e.message; }
// 未知 op 但带 chunk/at 会被当作 set（缺 at 才报错）——这里给了 chunk 没 at
ok(/缺少 at/.test(errMsg), '改格缺坐标报明原因：' + errMsg);

console.log('\n========================================');
console.log(`检查 ${checks} 项，失败 ${failures} 项`);
if (failures > 0) process.exit(1);
console.log('全部通过 ✓');
