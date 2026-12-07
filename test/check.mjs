// 核心求解器校验：
//  1) 样例必须得到手算的最优序列 [3,2,-3]（J1=33, J2=6）
//  2) 大量随机小实例与独立暴力枚举 oracle 逐级对拍 (J1, J2, 序列字典序)
//  3) 无解实例的「首个不可达和弦」与独立前向扫描一致
//  4) 锁定、冲突、候选过窄等定点用例
//  5) 2400 槽 / 49 候选规模性能与不变量
//  6) WAV 头与 48kHz 合成基本检查
// 运行：npm test  或  node test/check.mjs（在仓库根目录）
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  normalizeSpec, solve, solveNaive, buildVoices, synthesizePcm, encodeWav16,
  solutionToCsv, slotSummaryToCsv, solutionToJson, freqFor,
} from '../tuning-core.js';
import { CONFLICT_DEMO, INFEASIBLE_DEMO, makeStressSpec } from '../demos.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let fail = 0;
let pass = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}${extra !== undefined ? '  → ' + JSON.stringify(extra) : ''}`); }
}
function eq(a, b, name) { ok(JSON.stringify(a) === JSON.stringify(b), name, { got: a, want: b }); }
function approx(a, b, name, eps = 1e-6) { ok(Math.abs(a - b) <= eps, name, { got: a, want: b }); }

// 可复现随机
function mulberry32(seed) {
  return function () {
    let t = (seed += 0x6D2B79F5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// —— 独立暴力 oracle：枚举所有候选序列，硬检查延续等式，按三级目标取最优 ——
function bruteOracle(raw, uiLocks) {
  const norm = normalizeSpec(raw, { locks: uiLocks });
  if (!norm.ok) return { validationErrors: norm.errors };
  const model = norm.model;
  const N = model.slots.length;
  const domains = model.slots.map((s, i) => {
    let ch = [...new Set(s.candidates)].sort((a, b) => a - b);
    const lk = model.locks[i];
    if (lk !== undefined && lk !== null) ch = ch.filter((v) => v === lk);
    return ch;
  });

  // 独立前向可达扫描（直接用实际偏移相等），定位首个不可达槽
  const reach = domains.map((d) => new Set(d));
  let firstBad = domains[0].length === 0 ? 0 : -1;
  for (let i = 1; i < N && firstBad === -1; i++) {
    const next = new Set();
    const prevMap = new Map(model.slots[i - 1].notes.map((n) => [n.id, n]));
    for (const b of domains[i]) {
      for (const a of reach[i - 1]) {
        let good = true;
        for (const n of model.slots[i].notes) {
          const p = prevMap.get(n.id);
          if (p && Math.abs(a + p.rel - (b + n.rel)) > 1e-9) { good = false; break; }
        }
        if (good) { next.add(b); break; }
      }
    }
    reach[i] = next;
    if (next.size === 0) firstBad = i;
  }
  if (firstBad !== -1) return { feasible: false, firstBad };

  const seq = new Array(N);
  let best = null;
  const cmp = (x, y) => {
    if (x.J1 !== y.J1) return x.J1 < y.J1 ? -1 : 1;
    if (x.J2 !== y.J2) return x.J2 < y.J2 ? -1 : 1;
    for (let i = 0; i < N; i++) if (x.seq[i] !== y.seq[i]) return x.seq[i] < y.seq[i] ? -1 : 1;
    return 0;
  };
  const rec = (i) => {
    if (i === N) {
      let J1 = 0;
      for (let k = 0; k < N; k++) for (const n of model.slots[k].notes) J1 += n.weight * (seq[k] + n.rel) ** 2;
      let J2 = 0;
      for (let k = 1; k < N; k++) {
        const pm = new Map(model.slots[k - 1].notes.map((n) => [n.id, n]));
        for (const n of model.slots[k].notes) {
          const p = pm.get(n.id);
          if (p && seq[k - 1] + p.rel !== seq[k] + n.rel) return; // 延续必须完全一致
        }
        J2 += Math.abs(seq[k] - seq[k - 1]);
      }
      const cand = { seq: seq.slice(), J1, J2 };
      if (!best || cmp(cand, best) < 0) best = cand;
      return;
    }
    for (const v of domains[i]) { seq[i] = v; rec(i + 1); }
  };
  rec(0);
  return { feasible: true, best };
}

function checkInvariants(r, norm, label) {
  ok(r.ok, `${label}: 求解成功`);
  if (!r.ok) return;
  const model = norm.model;
  r.sequence.forEach((c, i) => {
    ok(model.slots[i].candidates.includes(c), `${label}: 槽${i} 选择 ${c} 在候选内`);
    const lk = model.locks[i];
    if (lk !== undefined) ok(c === lk, `${label}: 槽${i} 锁定值 ${lk} 被遵守（实际 ${c}）`);
  });
  // 延续音实际偏移完全一致
  for (let i = 1; i < r.N; i++) {
    const pm = new Map(model.slots[i - 1].notes.map((n) => [n.id, n]));
    for (const n of model.slots[i].notes) {
      const p = pm.get(n.id);
      if (p) {
        const a = r.sequence[i - 1] + p.rel;
        const b = r.sequence[i] + n.rel;
        ok(a === b, `${label}: 延续音 ${n.id} 槽${i - 1}-${i} 实际偏移一致（${a}==${b}）`);
      }
    }
  }
  approx(r.totals.cost1, r.slots.reduce((a, s) => a + s.cost1, 0), `${label}: J1 汇总一致`);
  eq(r.totals.cost2, r.slots.reduce((a, s) => a + s.jump, 0), `${label}: J2 汇总一致`);
}

// ============ 1. 样例 ============
console.log('\n[1] 仓库样例 samples/ensemble-tuning.json');
const sampleRaw = JSON.parse(readFileSync(join(ROOT, 'samples/ensemble-tuning.json'), 'utf8'));
{
  const norm = normalizeSpec(sampleRaw);
  ok(norm.ok, '样例通过规范化校验', norm.errors);
  const r = solve(norm.model);
  ok(r.ok, '样例求解成功', r.firstUnreachable);
  if (r.ok) {
    eq(r.sequence, [3, 2, -3], '样例字典序最优序列 [3,2,-3]');
    eq(r.totals.cost1, 33, '样例 J1=33');
    eq(r.totals.cost2, 6, '样例 J2=6');
    eq(r.slots[0].notes.find((n) => n.id === 'b').actual, -1, '延续音 b 实际偏移恒为 -1');
    const o = bruteOracle(sampleRaw);
    ok(o.feasible, '暴力 oracle 判定样例有解');
    eq(r.sequence, o.best.seq, '样例与暴力 oracle 序列一致');
    eq([r.totals.cost1, r.totals.cost2], [o.best.J1, o.best.J2], '样例与暴力 oracle 费用一致');
    const naive = solveNaive(norm.model);
    eq(naive.sequence, [3, 2, -3], '样例逐槽独立最优恰好同解（格式样例不制造冲突）');
  }
}

// ============ 2. 定点冲突 / 无解用例 ============
console.log('\n[2] 定点用例');
{
  // 边界上两条延续音要求矛盾的增量
  const raw = {
    slots: [
      { ms: 300, candidates: [-2, -1, 0, 1, 2], notes: [['a', 60, 0, 1], ['b', 64, 0, 1]] },
      { ms: 300, candidates: [-2, -1, 0, 1, 2], notes: [['a', 60, 0, 1], ['b', 64, 5, 1]] },
    ],
  };
  const norm = normalizeSpec(raw);
  const r = solve(norm.model);
  ok(!r.ok && r.infeasible, '矛盾延续约束判定无解');
  if (!r.ok) {
    eq(r.firstUnreachable.index, 1, '首个不可达和弦是第 2 槽（index=1）');
    ok(r.firstUnreachable.reasons.some((x) => x.includes('矛盾')), '诊断说明约束矛盾', r.firstUnreachable.reasons);
    ok(r.firstUnreachable.reasons.some((x) => x.includes('第 2 槽与第 1 槽')), '诊断文案使用 1 基槽号', r.firstUnreachable.reasons);
  }
}
{
  // 延续强制增量 5，而两端候选都只有 [-1,1]：c1=c0+5 ∈ [4,6]，无交集
  const raw = {
    slots: [
      { ms: 200, candidates: [-1, 0, 1], notes: [['a', 60, 0, 1]] },
      { ms: 200, candidates: [-1, 0, 1], notes: [['a', 60, -5, 1]] },
    ],
  };
  const r = solve(normalizeSpec(raw).model);
  ok(!r.ok, '候选容不下强制关系时无解');
  if (!r.ok) eq(r.firstUnreachable.index, 1, '首个不可达为第 2 槽');
}
{
  // 锁定值不在候选 -> 首槽即不可达
  const raw = { slots: [{ ms: 100, candidates: [-1, 0, 1], lock: 9, notes: [['a', 60, 0, 1]] }] };
  const r = solve(normalizeSpec(raw).model);
  ok(!r.ok, '非法锁定判定无解');
  if (!r.ok) {
    eq(r.firstUnreachable.index, 0, '首槽即首个不可达和弦');
    ok(r.firstUnreachable.reasons.some((x) => x.includes('锁定')), '诊断指出锁定问题');
  }
}
{
  // 锁第三槽，传播约束后仍可行；锁定必须被遵守
  const raw = {
    slots: [
      { ms: 100, candidates: [-3, -2, -1, 0, 1, 2, 3], notes: [['a', 60, 0, 1]] },
      { ms: 100, candidates: [-3, -2, -1, 0, 1, 2, 3], notes: [['a', 60, -1, 1]] }, // c1 = c0 + 1
      { ms: 100, candidates: [-3, -2, -1, 0, 1, 2, 3], notes: [['a', 60, -2, 1]] }, // c2 = c1 + 1
    ],
    lock: { 2: 0 },
  };
  const r = solve(normalizeSpec(raw).model);
  ok(r.ok, '锁定链路有解', r.firstUnreachable);
  eq(r.sequence, [-2, -1, 0], '锁 c2=0 经关系反推 [ -2,-1,0 ]');
  eq(r.totals.cost2, 2, '固定增量下 J2=2（每跳 1）');
}
{
  // 界面 locks 覆盖文件 lock
  const raw = { slots: [{ ms: 100, candidates: [-2, -1, 0, 1, 2], lock: 0, notes: [['a', 60, 0, 1]] }] };
  const norm = normalizeSpec(raw, { locks: { 0: 2 } });
  const r = solve(norm.model);
  eq(r.sequence, [2], 'UI 锁定覆盖文件锁定');
}
{
  // 单槽：三级目标退化为 J1 最小 + 字典序（费用相同时取最小候选）
  const raw = { slots: [{ ms: 100, candidates: [-2, -1, 0, 1, 2], notes: [['a', 60, 0, 1]] }] };
  const r = solve(normalizeSpec(raw).model);
  eq(r.sequence, [0], '单槽零相对音分选 0');
  const raw2 = { slots: [{ ms: 100, candidates: [-2, -1, 0, 1, 2], notes: [['a', 60, 0, 1], ['b', 64, 1, 1]] }] };
  // f(c)=c^2+(c+1)^2 顶点 -0.5 -> 整数 c=-1 与 c=0 费用都为 1；字典序取 -1
  const r2 = solve(normalizeSpec(raw2).model);
  eq(r2.sequence, [-1], 'J1 同分按字典序取较小序列值（单槽即 -1）');
  eq(r2.totals.cost1, 1, '同分点费用=1');
}

// ============ 2b. 页面内置演示夹具 ============
console.log('\n[2b] 内置演示数据（demos.js）');
{
  const norm = normalizeSpec(CONFLICT_DEMO.spec);
  ok(norm.ok, '冲突演示校验通过', norm.errors);
  const r = solve(norm.model);
  ok(r.ok, '冲突演示有解', r.firstUnreachable);
  eq(r.sequence, CONFLICT_DEMO.expect.sequence, '冲突演示序列与夹具期望一致');
  const hActual = r.slots.flatMap((s) => s.notes.filter((n) => n.id === 'H').map((n) => n.actual));
  ok(hActual.every((v) => v === CONFLICT_DEMO.expect.heldActual), '冲突演示 H 实际偏移恒定 -1', hActual);
  const nv = solveNaive(norm.model);
  eq(nv.sequence, CONFLICT_DEMO.expect.naiveSequence, '冲突演示朴素序列全 0');
  eq(nv.heldJumps.map((j) => j.jumpCents), CONFLICT_DEMO.expect.naiveJumpEdges, '朴素跳变边 [4,8,7]');
  eq(nv.maxHeldJump, CONFLICT_DEMO.expect.naiveMaxJump, '朴素最大跳变 8');
}
{
  const r = solve(normalizeSpec(INFEASIBLE_DEMO.spec).model);
  ok(!r.ok, '无解演示判定无解');
  if (!r.ok) {
    eq(r.firstUnreachable.index, INFEASIBLE_DEMO.expect.firstUnreachableIndex, '无解演示首不可达 index=2');
    ok(r.firstUnreachable.reasons.some((x) => x.includes('第 3 槽与第 2 槽')), '无解演示诊断槽号为第 3/第 2 槽', r.firstUnreachable.reasons);
  }
}
{
  const spec = makeStressSpec();
  ok(spec.slots.length === 2400, '压力工厂生成 2400 槽');
  const norm = normalizeSpec(spec);
  ok(norm.ok && norm.model.totalMs === 120000, '压力工厂总长 120000ms', norm.errors);
  const r = solve(norm.model);
  ok(r.ok && r.N === 2400, '压力工厂数据可解');
}

// ============ 3. 随机对拍 ============
console.log('\n[3] 随机小实例 vs 暴力枚举 oracle（300 组）');
const rng = mulberry32(20261208);
let feasibleCount = 0;
let infeasibleCount = 0;
for (let tc = 0; tc < 300; tc++) {
  const spec = genRandom(rng);
  const uiLocks = rng() < 0.2 ? randomUiLocks(rng, spec) : undefined;
  const norm = normalizeSpec(spec, { locks: uiLocks });
  if (!norm.ok) {
    ok(false, `随机#${tc} 规范化不应失败`, norm.errors);
    continue;
  }
  const r = solve(norm.model);
  const o = bruteOracle(spec, uiLocks);
  const label = `随机#${tc} seed-case`;
  if (o.validationErrors) { ok(false, `${label} oracle 意外校验错误`, o.validationErrors); continue; }
  if (!o.feasible) {
    infeasibleCount++;
    ok(!r.ok, `${label} 双方判定无解`);
    if (!r.ok) eq(r.firstUnreachable.index, o.firstBad, `${label} 首个不可达槽一致`);
  } else {
    feasibleCount++;
    if (!r.ok) { ok(false, `${label} DP 误判无解`, r.firstUnreachable); continue; }
    eq(r.sequence, o.best.seq, `${label} 序列与暴力最优一致`);
    approx(r.totals.cost1, o.best.J1, `${label} J1 一致`);
    eq(r.totals.cost2, o.best.J2, `${label} J2 一致`);
    checkInvariants(r, norm, label);
    // naive 基线：其 J1 不应小于约束最优 J1（锁定相同）
    const naive = solveNaive(norm.model);
    ok(naive.cost1 <= r.totals.cost1 + 1e-9, `${label} 逐槽独立 J1=${naive.cost1} ≤ 约束最优 J1=${r.totals.cost1}`);
  }
}
console.log(`    随机对拍：有解 ${feasibleCount} 组，无解 ${infeasibleCount} 组`);

// ============ 3b. 小数相对音分（浮点 DP 路径）对拍 ============
console.log('\n[3b] 小数相对音分随机实例 vs 暴力 oracle（120 组，二进小数保证精确）');
{
  const frng = mulberry32(778899);
  let fOk = 0, fBad = 0;
  for (let tc = 0; tc < 120; tc++) {
    const spec = genRandomFrac(frng);
    const norm = normalizeSpec(spec);
    if (!norm.ok) { ok(false, `浮点#${tc} 规范化不应失败`, norm.errors); continue; }
    const r = solve(norm.model);
    const o = bruteOracle(spec);
    const label = `浮点#${tc}`;
    if (o.validationErrors) { ok(false, `${label} oracle 意外校验错误`, o.validationErrors); continue; }
    if (!o.feasible) {
      fBad++;
      ok(!r.ok, `${label} 双方判定无解`);
      if (!r.ok) eq(r.firstUnreachable.index, o.firstBad, `${label} 首个不可达槽一致`);
    } else {
      fOk++;
      if (!r.ok) { ok(false, `${label} DP 误判无解`, r.firstUnreachable); continue; }
      eq(r.sequence, o.best.seq, `${label} 序列与暴力最优一致（浮点）`);
      approx(r.totals.cost1, o.best.J1, `${label} J1 一致（浮点）`, 1e-6);
      eq(r.totals.cost2, o.best.J2, `${label} J2 一致`);
      checkInvariants(r, norm, label);
    }
  }
  console.log(`    浮点对拍：有解 ${fOk} 组，无解 ${fBad} 组`);
  // 定点：0.25 / -0.75 的延续差恰为整数 1，最优 [0,1]
  {
    const spec = { slots: [
      { ms: 100, candidates: [-2, -1, 0, 1, 2], notes: [['h', 60, 0.25, 1]] },
      { ms: 100, candidates: [-2, -1, 0, 1, 2], notes: [['h', 60, -0.75, 1]] },
    ] };
    const r = solve(normalizeSpec(spec).model);
    eq(r.sequence, [0, 1], '小数 rel 但增量为整数：最优 [0,1]');
    approx(r.totals.cost1, 0.125, '浮点 J1=0.125');
  }
}

// ============ 4. 规模与性能 ============
console.log('\n[4] 2400 槽 / 49 候选规模');
{
  const N = 2400;
  const slots = [];
  for (let i = 0; i < N; i++) {
    const notes = [];
    // 4 个贯穿全曲的音，相对音分恒定 -> 约束增量为 0
    for (let k = 0; k < 4; k++) notes.push([`persist${k}`, 60 + k * 4, [0, -4, 1, 4][k], [1, 2, 1, 2][k]]);
    // 每槽 4 个一次性音
    for (let k = 0; k < 4; k++) notes.push([`fresh${i}_${k}`, 72 + k, ((i + k) % 9) - 4, 1 + (k % 3)]);
    slots.push({ ms: 50, candidates: Array.from({ length: 49 }, (_, k) => k - 24), notes });
  }
  const raw = { slots };
  const norm = normalizeSpec(raw);
  ok(norm.ok, '规模数据校验通过', norm.errors.slice(0, 3));
  const r = solve(norm.model);
  ok(r.ok, '2400 槽求解成功', r.firstUnreachable);
  if (r.ok) {
    ok(r.stats.elapsedMs < 5000, `求解耗时 ${r.stats.elapsedMs}ms < 5000ms`);
    eq(r.sequence.length, N, '序列长度 2400');
    // 贯穿音强制所有 c 相等（rel 恒定）-> 序列应恒定
    const uniq = new Set(r.sequence);
    ok(uniq.size === 1, `4 条恒定延续链迫使整体偏移恒定（实际 ${uniq.size} 种）`);
    // 独立校验总费用
    let J1 = 0, J2 = 0;
    r.slots.forEach((s, i) => {
      for (const n of s.notes) J1 += n.weight * (s.globalOffset + n.rel) ** 2;
      if (i) J2 += Math.abs(s.globalOffset - r.sequence[i - 1]);
    });
    approx(J1, r.totals.cost1, '规模 J1 复核');
    eq(J2, r.totals.cost2, '规模 J2 复核');
  }
  // 总长上限
  const tooLong = { slots: [{ ms: 120000, candidates: [0], notes: [['a', 60, 0, 1]] }, { ms: 1, candidates: [0], notes: [['b', 62, 0, 1]] }] };
  ok(!normalizeSpec(tooLong).ok, '总长超过 120s 被拒绝');
  const tooMany = { slots: Array.from({ length: 2401 }, () => ({ ms: 1, candidates: [0], notes: [['a' + Math.random(), 60, 0, 1]] })) };
  ok(!normalizeSpec(tooMany).ok, '超过 2400 槽被拒绝');
}

// ============ 5. 音频与导出 ============
console.log('\n[5] 试听合成与导出');
{
  const norm = normalizeSpec(sampleRaw);
  const r = solve(norm.model);
  const voicesT = buildVoices(r, 'tuned');
  const voicesE = buildVoices(r, 'et');
  // b 跨槽 0-1 应合并为一个 run，时长 600ms
  const bRun = voicesT.filter((v) => v.id === 'b');
  eq(bRun.length, 1, '延续音 b 合并为单个声部（相位连续基础）');
  approx(bRun[0].startMs, 0, 'b 起点 0ms');
  approx(bRun[0].endMs, 600, 'b 终点 600ms');
  approx(bRun[0].freq, freqFor(64, -1), '调律频率按实际偏移 -1 音分');
  approx(voicesE.find((v) => v.id === 'b').freq, freqFor(64, 0), '等律频率偏移 0');

  const pcm = synthesizePcm(r, 'tuned', 48000);
  eq(pcm.sampleRate, 48000, '合成采样率 48kHz');
  eq(pcm.pcm.length, Math.round(900 / 1000 * 48000), '样例 900ms -> 43200 样本');
  const wav = encodeWav16(pcm.pcm, 48000);
  const dv = new DataView(wav);
  eq(String.fromCharCode(...new Uint8Array(wav, 0, 4)), 'RIFF', 'WAV RIFF 头');
  eq(String.fromCharCode(...new Uint8Array(wav, 8, 4)), 'WAVE', 'WAV WAVE 头');
  eq(dv.getUint32(24, true), 48000, 'WAV 采样率字段 48000');
  eq(dv.getUint16(22, true), 1, 'WAV 单声道');
  eq(dv.getUint16(34, true), 16, 'WAV 16-bit');
  // 相位/频率抽查：b 声部在其 run 中段的能量应集中在目标频率（Goertzel）
  const target = freqFor(64, -1);
  const s0 = Math.round(0.05 * 48000), s1 = Math.round(0.55 * 48000);
  let re = 0, im = 0;
  const k = 2 * Math.PI * target / 48000;
  for (let n = s0; n < s1; n++) { const x = pcm.pcm[n] / 32767 / pcm.gain; re += x * Math.cos(k * (n - s0)); im += x * Math.sin(k * (n - s0)); }
  const mag = Math.hypot(re, im) / (s1 - s0);
  ok(mag > 0.05, `b 目标频率 ${target.toFixed(2)}Hz 处有显著能量（mag=${mag.toFixed(3)}）`);

  const csv = solutionToCsv(r);
  ok(csv.includes('slot_index') && csv.includes('note_id') && csv.includes('actual_offset_cents'), '逐槽 CSV 表头完整');
  ok(csv.split('\r\n').length === 1 + r.slots.reduce((a, s) => a + s.notes.length, 0), 'CSV 行数 = 表头 + 音符行');
  const csv2 = slotSummaryToCsv(r);
  ok(csv2.includes('candidates') && csv2.split('\r\n').length === 4, '槽级摘要 CSV 每槽一行');
  const json = solutionToJson(r, { source: 'sample' });
  const parsed = JSON.parse(json);
  eq(parsed.sequence, [3, 2, -3], 'JSON 导出可解析且序列正确');
}

console.log(`\n==== 结果：${pass} 通过，${fail} 失败 ====`);
process.exit(fail ? 1 : 0);

// —— 随机数据生成器（保证音编号连续性与键号固定）——
function genRandom(rng) {
  const N = 1 + Math.floor(rng() * 7);
  const slots = [];
  let activeIds = [];
  const idKey = new Map();
  let idCounter = 0;
  const relPool = [-4, -3, -2, -1, 0, 1, 2, 3, 4];
  for (let i = 0; i < N; i++) {
    const candCount = 1 + Math.floor(rng() * 5);
    const pool = [-4, -3, -2, -1, 0, 1, 2, 3, 4];
    const cands = pool.sort(() => rng() - 0.5).slice(0, candCount).sort((a, b) => a - b);
    const notes = [];
    const carry = activeIds.filter(() => rng() < 0.65);
    for (const id of carry) {
      const key = idKey.get(id);
      const rel = relPool[Math.floor(rng() * relPool.length)];
      const w = 1 + Math.floor(rng() * 4);
      notes.push([id, key, rel, w]);
    }
    const fresh = 1 + Math.floor(rng() * 4);
    const newIds = [];
    for (let k = 0; k < fresh; k++) {
      const id = `n${idCounter++}`;
      const key = 48 + Math.floor(rng() * 24);
      idKey.set(id, key);
      notes.push([id, key, relPool[Math.floor(rng() * relPool.length)], 1 + Math.floor(rng() * 4)]);
      newIds.push(id);
    }
    slots.push({ ms: 100 + Math.floor(rng() * 400), candidates: cands, notes });
    activeIds = [...carry, ...newIds];
  }
  const spec = { slots };
  if (rng() < 0.3) {
    const li = Math.floor(rng() * N);
    if (rng() < 0.85) spec.lock = { [li]: slots[li].candidates[Math.floor(rng() * slots[li].candidates.length)] };
    else spec.lock = { [li]: 99 };
  }
  return spec;
}

function randomUiLocks(rng, spec) {
  const locks = {};
  const n = 1 + Math.floor(rng() * 2);
  for (let k = 0; k < n; k++) {
    const i = Math.floor(rng() * spec.slots.length);
    const c = spec.slots[i].candidates;
    locks[i] = c[Math.floor(rng() * c.length)];
  }
  return locks;
}

// 小数相对音分版本：rel 取二进小数（0.5/0.25 粒度），费用在浮点下仍可精确对拍。
function genRandomFrac(rng) {
  const N = 1 + Math.floor(rng() * 6);
  const slots = [];
  let activeIds = [];
  const idKey = new Map();
  let idCounter = 0;
  const relPool = [-2, -1.5, -1, -0.5, -0.25, 0, 0.25, 0.5, 1, 1.5, 2];
  for (let i = 0; i < N; i++) {
    const candCount = 1 + Math.floor(rng() * 4);
    const pool = [-3, -2, -1, 0, 1, 2, 3];
    const cands = pool.sort(() => rng() - 0.5).slice(0, candCount).sort((a, b) => a - b);
    const notes = [];
    const carry = activeIds.filter(() => rng() < 0.6);
    for (const id of carry) {
      notes.push([id, idKey.get(id), relPool[Math.floor(rng() * relPool.length)], 1 + Math.floor(rng() * 3)]);
    }
    const newIds = [];
    const fresh = 1 + Math.floor(rng() * 3);
    for (let k = 0; k < fresh; k++) {
      const id = `f${idCounter++}`;
      idKey.set(id, 48 + Math.floor(rng() * 24));
      notes.push([id, idKey.get(id), relPool[Math.floor(rng() * relPool.length)], 1 + Math.floor(rng() * 3)]);
      newIds.push(id);
    }
    slots.push({ ms: 100 + Math.floor(rng() * 300), candidates: cands, notes });
    activeIds = [...carry, ...newIds];
  }
  return { slots };
}
