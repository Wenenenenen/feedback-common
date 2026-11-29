// 暴力参考实现：枚举每个音的通道/丢弃，校验可行性，按三级字典序选最优
// 仅用于小规模（≤ 12 音）对拍

function bruteForce(notes) {
  const n = notes.length;
  let best = null; // { vec, score, cost }

  const vec = new Array(n).fill(0);

  // 模拟逐刻度：同刻先结束再起音
  // 直接做全局可行性校验：任意两个同通道音的半开区间不得相交（end==start 允许）
  function feasible() {
    for (let i = 0; i < n; i++) {
      if (vec[i] === 4) {
        if (notes[i].required) return false;
        continue;
      }
      if (!notes[i].channels.includes(vec[i])) return false;
    }
    for (let i = 0; i < n; i++) {
      if (vec[i] === 4) continue;
      for (let j = i + 1; j < n; j++) {
        if (vec[j] === 4 || vec[i] !== vec[j]) continue;
        const a = notes[i];
        const b = notes[j];
        if (a.start < b.end && b.start < a.end) return false; // 半开区间相交
      }
    }
    return true;
  }

  function totalCost() {
    // 同通道、前音 end == 后音 start 的衔接费用
    let c = 0;
    for (let i = 0; i < n; i++) {
      if (vec[i] === 4) continue;
      for (let j = 0; j < n; j++) {
        if (i === j || vec[j] === 4 || vec[i] !== vec[j]) continue;
        if (notes[j].end === notes[i].start) {
          c += Math.abs(notes[j].lastCode - notes[i].firstCode);
        }
      }
    }
    return c;
  }

  function rec(i) {
    if (i === n) {
      if (!feasible()) return;
      let score = 0;
      for (let k = 0; k < n; k++) if (vec[k] !== 4) score += notes[k].score;
      const cost = totalCost();
      if (best === null
        || score > best.score
        || (score === best.score && cost < best.cost)
        || (score === best.score && cost === best.cost && lexLess(vec, best.vec))) {
        best = { vec: vec.slice(), score, cost };
      }
      return;
    }
    const opts = [...notes[i].channels, 4]; // 通道升序 + 丢弃
    for (const ch of opts) {
      vec[i] = ch;
      rec(i + 1);
    }
  }
  rec(0);
  return best;
}

function lexLess(a, b) {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}

// 无解参考：逐起音刻度，仅看 start≤t 的必留音，独立判断是否存在合法分配
function feasibleAt(notes, ids) {
  // ids: 参与判定的必留音下标；尝试为每个音分配允许通道，半开区间不相交
  const vec = new Array(ids.length).fill(0);
  let ok = false;
  function rec(i) {
    if (ok) return;
    if (i === ids.length) { ok = true; return; }
    const nt = notes[ids[i]];
    outer:
    for (const ch of nt.channels) {
      for (let k = 0; k < i; k++) {
        if (vec[k] !== ch) continue;
        const o = notes[ids[k]];
        if (nt.start < o.end && o.start < nt.end) continue outer;
      }
      vec[i] = ch;
      rec(i + 1);
    }
  }
  rec(0);
  return ok;
}

function bruteInfeasible(notes) {
  const reqIds = notes.map((nt, id) => id).filter((id) => notes[id].required);
  if (reqIds.length === 0) return null;
  const ticks = [...new Set(reqIds.map((id) => notes[id].start))].sort((a, b) => a - b);
  for (const t of ticks) {
    const ids = reqIds.filter((id) => notes[id].start <= t);
    if (!feasibleAt(notes, ids)) return t;
  }
  return null;
}

import { solve } from '../src/solver.mjs';

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function genCase(rand, n, maxTick = 4800) {
  const notes = [];
  let t = 0;
  for (let i = 0; i < n; i++) {
    t += Math.floor(rand() * 240);
    const start = Math.min(t, maxTick);
    const dur = 120 + Math.floor(rand() * 960);
    const end = Math.min(start + dur, maxTick + 2000);
    const chCount = 1 + Math.floor(rand() * 3);
    const all = [1, 2, 3];
    const channels = [];
    while (channels.length < chCount) {
      const c = all[Math.floor(rand() * all.length)];
      if (!channels.includes(c)) channels.push(c);
    }
    channels.sort((a, b) => a - b);
    const bpts = [[start, 1000 + Math.floor(rand() * 14000)]];
    const extra = Math.floor(rand() * 3);
    for (let k = 1; k <= extra; k++) {
      const bt = start + Math.floor((end - start) * (k / (extra + 1)));
      if (bt > bpts[bpts.length - 1][0] && bt < end) {
        bpts.push([bt, 1000 + Math.floor(rand() * 14000)]);
      }
    }
    notes.push({
      start,
      end,
      key: 36 + Math.floor(rand() * 48),
      velocity: 1 + Math.floor(rand() * 127),
      score: Math.floor(rand() * 100),
      required: rand() < 0.35,
      channels,
      bend: bpts,
      firstCode: bpts[0][1],
      lastCode: bpts[bpts.length - 1][1],
    });
  }
  notes.sort((a, b) => a.start - b.start);
  // 控制重叠 ≤ 6
  return notes;
}

let failures = 0;
async function main() {
  const rand = rng(42);

  // 1) 样例文件
  const { readFileSync } = await import('node:fs');
  const sample = JSON.parse(readFileSync(new URL('../samples/bend-channel-score.json', import.meta.url)));
  const sampleNotes = sample.notes.map((nt) => ({
    ...nt,
    firstCode: nt.bend[0][1],
    lastCode: nt.bend[nt.bend.length - 1][1],
  }));
  const sr = await solve(sampleNotes);
  console.log('样例解:', sr);
  const sb = bruteForce(sampleNotes);
  console.log('暴力解:', sb);
  if (JSON.stringify(sr.assignments) !== JSON.stringify(sb.vec)
    || sr.totalScore !== sb.score || sr.totalCost !== sb.cost) {
    failures++;
    console.log('❌ 样例不一致');
  } else {
    console.log('✅ 样例一致');
  }

  // 2) 随机小例对拍
  let cases = 0;
  for (let seed = 0; seed < 400; seed++) {
    const n = 1 + Math.floor(rand() * 11);
    const notes = genCase(rand, n);
    const got = await solve(notes);
    const want = bruteForce(notes);
    cases++;
    if (want === null) {
      if (got.ok) { failures++; console.log('❌ seed', seed, '应为无解'); }
      continue;
    }
    if (!got.ok) { failures++; console.log('❌ seed', seed, '误报无解', got); continue; }
    if (JSON.stringify(got.assignments) !== JSON.stringify(want.vec)
      || got.totalScore !== want.score || got.totalCost !== want.cost) {
      failures++;
      console.log('❌ seed', seed, 'n=', n);
      console.log(' got ', got);
      console.log(' want', want);
      if (failures > 5) break;
    }
  }
  console.log(failures === 0 ? `✅ 随机对拍 ${cases} 例全部一致` : `❌ ${failures} 例失败`);

  // 3) 无解刻度检测对拍（构造必留密集场景）
  let infFail = 0;
  for (let seed = 1000; seed < 1100; seed++) {
    const r2 = rng(seed);
    const notes = genCase(r2, 10);
    notes.forEach((nt) => { if (r2() < 0.6) nt.required = true; });
    const got = await solve(notes);
    const wantTick = bruteInfeasible(notes);
    if (wantTick === null) {
      if (!got.ok) { infFail++; console.log('❌ inf seed', seed, '误报无解'); }
    } else if (got.ok || got.infeasibleTick !== wantTick) {
      infFail++;
      console.log('❌ inf seed', seed, 'got', got, 'want tick', wantTick);
    }
  }
  console.log(infFail === 0 ? '✅ 无解刻度 100 例全部一致' : `❌ 无解检测 ${infFail} 例失败`);
  failures += infFail;

  process.exit(failures === 0 ? 0 : 1);
}
main();
