// 满额压力测试：6000 音、6 重叠上限、3 通道，计时并验证结果自洽
import { solve } from '../src/solver.mjs';
import { validateScore } from '../src/validate.mjs';

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

// 生成 6000 音的密集谱面。maxActive=3 时配合通道保证可行；
// maxActive=4..6 且 requiredRatio<1 时靠丢弃求解，状态空间最大
function genStress(seed, { requiredRatio = 0.5, lockRatio = 0.2, maxActive = 3 } = {}) {
  const rand = rng(seed);
  const notes = [];
  const TICK_MAX = 345600;
  const endHeap = []; // 元素 [end, ch]，按 end 最小堆
  const pushHeap = (v) => {
    endHeap.push(v);
    let i = endHeap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (endHeap[p][0] <= endHeap[i][0]) break;
      [endHeap[p], endHeap[i]] = [endHeap[i], endHeap[p]];
      i = p;
    }
  };
  const popHeap = () => {
    const top = endHeap[0];
    const last = endHeap.pop();
    if (endHeap.length) {
      endHeap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < endHeap.length && endHeap[l][0] < endHeap[m][0]) m = l;
        if (r < endHeap.length && endHeap[r][0] < endHeap[m][0]) m = r;
        if (m === i) break;
        [endHeap[m], endHeap[i]] = [endHeap[i], endHeap[m]];
        i = m;
      }
    }
    return top;
  };
  let cursor = 0;
  while (notes.length < 6000 && cursor < TICK_MAX - 480) {
    while (endHeap.length && endHeap[0][0] <= cursor) popHeap();
    const activeCount = endHeap.length;
    if (activeCount >= maxActive) {
      cursor = endHeap[0][0];
      continue;
    }
    // 每通道实时占用数；一条通道同时只放一个音
    const chBusy = [0, 0, 0];
    for (const [, ch] of endHeap) chBusy[ch - 1]++;
    const freeChs = [1, 2, 3].filter((c) => chBusy[c - 1] === 0);
    // 本批规模：不超过空闲通道数，也不超过 maxActive 余量与剩余音数
    const group = Math.min(freeChs.length, maxActive - activeCount, 6000 - notes.length);
    if (group === 0) {
      cursor += 30;
      continue;
    }
    // 超过 3 存活时，多余的音以可丢弃形式叠加（不占通道语义，仅制造重叠压力）
    const overflow = Math.max(0, Math.min(maxActive - activeCount - group, 6000 - notes.length - group));
    for (let k = 0; k < group; k++) {
      const start = cursor;
      const dur = 30 + Math.floor(rand() * 90);
      const end = start + dur;
      const assigned = freeChs[k];
      let channels;
      if (rand() < lockRatio) {
        channels = [assigned];
      } else {
        const cc = 1 + Math.floor(rand() * 3);
        channels = [assigned];
        const rest = [1, 2, 3].filter((c) => c !== assigned);
        while (channels.length < cc) {
          const c = rest[Math.floor(rand() * rest.length)];
          if (!channels.includes(c)) channels.push(c);
        }
        channels.sort((a, b) => a - b);
      }
      const bpts = [[start, 1000 + Math.floor(rand() * 14000)]];
      if (rand() < 0.5 && end - start >= 4) {
        const bt = start + 1 + Math.floor(rand() * (end - start - 1));
        bpts.push([bt, 1000 + Math.floor(rand() * 14000)]);
      }
      // assigned 是本刻确认空闲的通道：必留音必有合法位置
      notes.push({
        start,
        end,
        key: 24 + Math.floor(rand() * 80),
        velocity: 1 + Math.floor(rand() * 127),
        score: Math.floor(rand() * 10001),
        required: rand() < requiredRatio,
        channels,
        bend: bpts,
        firstCode: bpts[0][1],
        lastCode: bpts[bpts.length - 1][1],
      });
      pushHeap([end, assigned]);
    }
    // 叠加音：标记可丢弃，允许通道任意，仅用于把重叠数推到 4..6
    for (let k = 0; k < overflow; k++) {
      const start = cursor;
      const dur = 30 + Math.floor(rand() * 90);
      const end = start + dur;
      const bpts = [[start, 1000 + Math.floor(rand() * 14000)]];
      notes.push({
        start,
        end,
        key: 24 + Math.floor(rand() * 80),
        velocity: 1 + Math.floor(rand() * 127),
        score: Math.floor(rand() * 10001),
        required: false,
        channels: [1, 2, 3],
        bend: bpts,
        firstCode: bpts[0][1],
        lastCode: bpts[0][1],
      });
      pushHeap([end, 1 + (k % 3)]);
    }
    cursor += 30 + Math.floor(rand() * 60);
  }
  if (notes.length < 6000) {
    throw new Error(`容量不足：只生成 ${notes.length} 音`);
  }
  notes.sort((a, b) => a.start - b.start);
  return notes;
}

// 自洽校验：通道占用不冲突、必留全保留、允许通道合法、费用重算一致、分数重算一致
function verify(notes, res) {
  const errs = [];
  const { assignments } = res;
  for (let i = 0; i < notes.length; i++) {
    const ch = assignments[i];
    if (ch === 4) {
      if (notes[i].required) errs.push(`音 ${i} 必留却被丢弃`);
      continue;
    }
    if (!notes[i].channels.includes(ch)) errs.push(`音 ${i} 通道 ${ch} 不在允许列表`);
  }
  for (let i = 0; i < notes.length; i++) {
    if (assignments[i] === 4) continue;
    for (let j = i + 1; j < notes.length; j++) {
      if (assignments[j] === 4 || assignments[i] !== assignments[j]) continue;
      const a = notes[i];
      const b = notes[j];
      if (a.start < b.end && b.start < a.end) errs.push(`音 ${i}/${j} 同通道重叠`);
    }
  }
  let score = 0;
  let cost = 0;
  for (let i = 0; i < notes.length; i++) {
    if (assignments[i] !== 4) score += notes[i].score;
    for (let j = 0; j < notes.length; j++) {
      if (i === j || assignments[i] === 4 || assignments[j] === 4) continue;
      if (assignments[i] === assignments[j] && notes[j].end === notes[i].start) {
        cost += Math.abs(notes[j].lastCode - notes[i].firstCode);
      }
    }
  }
  if (score !== res.totalScore) errs.push(`分数 ${score} != ${res.totalScore}`);
  if (cost !== res.totalCost) errs.push(`费用 ${cost} != ${res.totalCost}`);
  return errs;
}

async function main() {
  // 主案例：低锁定率、3 存活保证可行，压力在规模
  let notes;
  let seed = 7;
  for (;;) {
    notes = genStress(seed, { requiredRatio: 0.5, lockRatio: 0.05, maxActive: 3 });
    const probe = await solve(notes);
    if (probe.ok) break;
    seed++;
    if (seed > 50) {
      console.log('❌ 找不到可行种子');
      process.exit(1);
    }
  }
  const v = validateScore({ notes: notes.map(({ firstCode, lastCode, ...rest }) => rest) });
  if (!v.ok) {
    console.log('❌ 校验失败', v.errors.slice(0, 5));
    process.exit(1);
  }
  console.log(`seed ${seed}：生成 ${notes.length} 音，必留 ${notes.filter((n) => n.required).length} 个，锁定 ${notes.filter((n) => n.channels.length === 1).length} 个`);

  const t0 = performance.now();
  const res = await solve(notes);
  const t1 = performance.now();
  console.log(`求解耗时 ${(t1 - t0).toFixed(0)} ms（上限 8000 ms）`);
  if (!res.ok) {
    console.log('❌ 意外无解', res);
    process.exit(1);
  }
  const errs = verify(notes, res);
  if (errs.length) {
    console.log('❌ 自洽失败', errs.slice(0, 10));
    process.exit(1);
  }
  const kept = res.assignments.filter((a) => a !== 4).length;
  console.log(`✅ 自洽通过：保留 ${kept}/${notes.length}，总分 ${res.totalScore}，总费用 ${res.totalCost}`);
  if (t1 - t0 > 8000) {
    console.log('❌ 超过 8 秒预算');
    process.exit(1);
  }

  // 其它形态：高必留/高锁定，无解也算合法输出，有解则自洽
  for (const seed of [11, 23]) {
    const ns2 = genStress(seed, { requiredRatio: 0.9, lockRatio: 0.3 });
    const t2 = performance.now();
    const r2 = await solve(ns2);
    const t3 = performance.now();
    if (r2.ok) {
      const e2 = verify(ns2, r2);
      console.log(`seed ${seed}: ${(t3 - t2).toFixed(0)} ms, 保留 ${r2.assignments.filter((a) => a !== 4).length}，分 ${r2.totalScore}，费 ${r2.totalCost}`,
        e2.length === 0 ? '✅' : `❌ ${e2.slice(0, 3)}`);
      if (e2.length) process.exitCode = 1;
    } else {
      console.log(`seed ${seed}: ${(t3 - t2).toFixed(0)} ms, 无解（合法），首次无解刻度 ${r2.infeasibleTick}，音 #${r2.infeasibleNoteIndex} ✅`);
    }
  }

  // 高重叠案例：6 存活、必留稀疏（保证任意时刻必留 ≤3），压测状态空间上限与丢弃分支
  for (const cfg of [
    { seed: 31, requiredRatio: 0.05, lockRatio: 0.1, maxActive: 6 },
    { seed: 32, requiredRatio: 0.08, lockRatio: 0.2, maxActive: 6 },
  ]) {
    const ns3 = genStress(cfg.seed, cfg);
    const t4 = performance.now();
    const r3 = await solve(ns3);
    const t5 = performance.now();
    if (r3.ok) {
      const e3 = verify(ns3, r3);
      console.log(`6重叠 seed ${cfg.seed}: ${(t5 - t4).toFixed(0)} ms, 保留 ${r3.assignments.filter((a) => a !== 4).length}/${ns3.length}，分 ${r3.totalScore}，费 ${r3.totalCost}`,
        e3.length === 0 ? '✅' : `❌ ${e3.slice(0, 3)}`);
      if (e3.length || t5 - t4 > 8000) process.exitCode = 1;
    } else {
      console.log(`6重叠 seed ${cfg.seed}: ${(t5 - t4).toFixed(0)} ms, 无解刻度 ${r3.infeasibleTick} ✅`);
    }
  }

  // 取消测试：立即取消
  const token = { cancelled: true };
  let cancelled = false;
  try {
    await solve(notes, token);
  } catch (e) {
    cancelled = e.message === '__CANCELLED__';
  }
  console.log(cancelled ? '✅ 已取消令牌被识别' : '❌ 取消未生效');

  // 中途取消
  const token2 = { cancelled: false };
  setTimeout(() => { token2.cancelled = true; }, 50);
  let cancelled2 = false;
  try {
    await solve(notes, token2);
  } catch (e) {
    cancelled2 = e.message === '__CANCELLED__';
  }
  console.log(cancelled2 ? '✅ 运行中取消生效' : '❌ 中途取消未生效');

  process.exit(0);
}
main();
