'use strict';
/* Fix-pass checks: lock honouring, original-constraint audit, per-segment optimality. */
const S = require('./solver');
const F = require('./fix');
const B = require('./brute');

function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }

// Replay of tools/test-equivalence.js makeDoc with locks added.
function makeDoc(r, withLocks) {
  const w = 3 + Math.floor(r() * 6);
  const h = 2 + Math.floor(r() * 4);
  const sx = Math.floor(r() * 2), sy = Math.floor(r() * 2);
  const sw = w - sx - Math.floor(r() * 2), sh = h - sy - Math.floor(r() * 1);
  const bw = 1 + Math.floor(r() * Math.min(4, sw));
  const bh = 1 + Math.floor(r() * Math.min(3, sh));
  const bx = sx + Math.floor(r() * (sw - bw + 1));
  const by = sy + Math.floor(r() * (sh - bh + 1));
  const range = [0, 2 + Math.floor(r() * 3)];
  const step = Math.floor(r() * 4);
  const margin = r() < 0.6 ? 0 : 1;
  const nFrames = 1 + Math.floor(r() * 7);
  const nullRate = r() * 0.25;
  const smooth = r() < 0.55;
  const target = [];
  for (let i = 0; i < nFrames; i++) {
    if (i === 0) target.push(range[0] + Math.floor(r() * (range[1] - range[0] + 1)));
    else target.push(Math.max(range[0], Math.min(range[1], target[i - 1] + Math.floor(r() * (2 * step + 1)) - step)));
  }
  const frames = [];
  for (let i = 0; i < nFrames; i++) {
    const left = [], right = [];
    for (let k = 0; k < w * h; k++) {
      const y = Math.floor(k / w), x = k % w;
      let v;
      const inL = y >= by && y < by + bh && x >= bx + target[i] && x < bx + target[i] + bw;
      const inR = y >= by && y < by + bh && x >= bx - target[i] && x < bx - target[i] + bw;
      if (smooth && (inL || inR)) { v = Math.max(0, target[i] - margin - Math.floor(r() * 2)); if (r() < 0.12) v = target[i] + 1; }
      else v = r() < 0.85 ? 0 : Math.floor(r() * 3);
      left.push(r() < nullRate ? null : v);
      right.push(r() < nullRate && r() < 0.5 ? null : v);
    }
    let lock = null;
    if (withLocks && r() < 0.3) {
      // choose a lock near the smooth target; sometimes deliberately far outside the range
      lock = r() < 0.2 ? range[0] - 1 : Math.max(range[0], Math.min(range[1], target[i] + Math.floor(r() * 3) - 1));
    }
    frames.push({ box: [bx, by, bw, bh], left, right, pref: Math.floor(r() * 5) - 1, weight: Math.floor(r() * 3),
      cut: i === 0 ? r() < 0.5 : r() < 0.22, lock });
  }
  return { w, h, safe: [sx, sy, sw, sh], range, step, margin, frames };
}

function audit(doc, depth, step, res) {
  const errs = [];
  const infos = doc.frames.map((f, i) => S.buildFrameInfo(doc, f));
  const [sx, sy, sw, sh] = doc.safe;
  const declaredBreaks = new Set(res.deadlines || []);
  for (let i = 0; i < depth.length; i++) {
    const f = doc.frames[i], d = depth[i], info = infos[i];
    if (d === null) { errs.push(`帧${i} 无深度`); continue; }
    const [bx, by, bw, bh] = f.box;
    if (d < doc.range[0] || d > doc.range[1]) errs.push(`帧${i} d=${d} 越界`);
    if (bx + d < sx || bx + d + bw > sx + sw) errs.push(`帧${i} 左眼框出安全框`);
    if (bx - d < sx || bx - d + bw > sx + sw) errs.push(`帧${i} 右眼框出安全框`);
    if (info.K === 0 || !info.feasible[d - info.lo]) errs.push(`帧${i} d=${d} 不满足深度或锁`);
    if (f.lock !== null && f.lock !== undefined && d !== f.lock) errs.push(`帧${i} 锁值 ${f.lock} 未满足`);
    if (i > 0 && !f.cut && Math.abs(d - depth[i - 1]) > step) {
      if (!declaredBreaks.has(i - 1)) errs.push(`帧${i} 跳变 ${Math.abs(d - depth[i - 1])} > step 且未声明截止`);
    }
  }
  return errs;
}

function segmentOptimal(doc, res, rh) {
  const errs = [];
  for (const rep of res.shots) {
    if (!rep.ok) continue;
    let prim = 0, jp = 0;
    for (const seg of rep.segments) {
      const infos = [];
      for (let i = seg.start; i <= seg.end; i++) infos.push(S.buildFrameInfo(doc, doc.frames[i]));
      const brute = B.bruteSolveFilmOnSlice(doc, infos, seg.start);
      if (!brute.solvable) { errs.push(`段[${seg.start},${seg.end}] 无解`); continue; }
      const got = res.depth.slice(seg.start, seg.end + 1);
      if (brute.primary !== got.reduce((a, d, k) => a + infos[k].costs[d - infos[k].lo], 0)) errs.push(`段[${seg.start},${seg.end}] 主目标非最优`);
      // secondary counts jumps inside the segment only
      let gj = 0;
      for (let k = 1; k < got.length; k++) gj += Math.abs(got[k] - got[k - 1]);
      if (brute.jumps !== gj && brute.primary === got.reduce((a, d, k) => a + infos[k].costs[d - infos[k].lo], 0)) {
        errs.push(`段[${seg.start},${seg.end}] 次目标非最优 brute=${brute.jumps} got=${gj}`);
      }
    }
  }
  return errs;
}

const count = Number(process.argv[2] || 500);
let solvable = 0, failures = 0, relaxedCount = 0;
for (let t = 1; t <= count; t++) {
  const doc = makeDoc(rng(t * 104729 + 7), true);
  const res = F.solveFix(doc);
  let bad = [];
  if (res.ok) {
    solvable++;
    bad = audit(doc, res.depth, doc.step, res);
    bad.push(...segmentOptimal(doc, res, null));
    // lock must hold wherever the frame's own range admits it
    for (let i = 0; i < doc.frames.length; i++) {
      const info = S.buildFrameInfo(doc, doc.frames[i]);
      const L = doc.frames[i].lock;
      if (L !== null && L !== undefined && info.K > 0 && L >= info.lo && L <= info.hi && info.feasible[L - info.lo]) {
        if (res.depth[i] !== L && !res.relaxed.includes(i)) bad.push(`帧${i} 可锁未锁`);
      }
    }
    relaxedCount += res.relaxed.length;
  }
  if (bad.length) {
    failures++;
    if (failures <= 4) console.log(`FAIL seed#${t}: ${bad.join(' | ')}\n  result ok=${res.ok} failure=${JSON.stringify(res.failure)}`);
  }
}
console.log(`checked ${count}, solved ${solvable}, relaxedLocks ${relaxedCount}, failures ${failures}`);
process.exit(failures ? 1 : 0);
