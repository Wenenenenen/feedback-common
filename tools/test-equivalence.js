'use strict';
/* Randomized equivalence check: solver.js vs exhaustive brute force, plus constraint audit. */
const S = require('./solver');
const B = require('./brute');

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function makeDoc(r) {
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
  const smooth = r() < 0.55;          // smooth maps: a feasible path usually exists
  const idxOf = (x, y) => y * w + x;
  const target = [];
  for (let i = 0; i < nFrames; i++) {
    if (i === 0) target.push(range[0] + Math.floor(r() * (range[1] - range[0] + 1)));
    else target.push(Math.max(range[0], Math.min(range[1],
      target[i - 1] + Math.floor(r() * (2 * step + 1)) - step)));
  }
  const frames = [];
  for (let i = 0; i < nFrames; i++) {
    const left = [], right = [];
    for (let k = 0; k < w * h; k++) {
      const y = Math.floor(k / w), x = k % w;
      let v;
      const inL = y >= by && y < by + bh && x >= bx + target[i] && x < bx + target[i] + bw;
      const inR = y >= by && y < by + bh && x >= bx - target[i] && x < bx - target[i] + bw;
      if (smooth && (inL || inR)) {
        v = Math.max(0, target[i] - margin - Math.floor(r() * 2));
        if (r() < 0.12) v = target[i] + 1; // occasionally something nearer
      } else {
        v = r() < 0.85 ? 0 : Math.floor(r() * 3);
      }
      left.push(r() < nullRate ? null : v);
      right.push(r() < nullRate && r() < 0.5 ? null : v);
    }
    frames.push({
      box: [bx, by, bw, bh], left, right,
      pref: Math.floor(r() * 5) - 1,
      weight: Math.floor(r() * 3),
      cut: i === 0 ? r() < 0.5 : r() < 0.22,
      lock: null
    });
  }
  return {
    w, h, safe: [sx, sy, sw, sh], range, step, margin,
    frames
  };
}

function audit(doc, depth, res) {
  const errs = [];
  const infoFactory = i => S.buildFrameInfo(doc, doc.frames[i]);
  const [sx, sy, sw, sh] = doc.safe;
  let prim = 0, jump = 0;
  for (let i = 0; i < depth.length; i++) {
    const f = doc.frames[i], d = depth[i];
    if (d === null) { errs.push(`帧${i} 无深度`); continue; }
    const [bx, by, bw, bh] = f.box;
    if (d < doc.range[0] || d > doc.range[1]) errs.push(`帧${i} d 越界`);
    if (bx + d < sx || bx + d + bw > sx + sw) errs.push(`帧${i} 左眼框出安全框`);
    if (bx - d < sx || bx - d + bw > sx + sw) errs.push(`帧${i} 右眼框出安全框`);
    const info = infoFactory(i);
    if (!info.feasible[d - info.lo]) errs.push(`帧${i} d=${d} 不可行 (null=${info.nulls[d - info.lo]} need=${info.dmin[d - info.lo]})`);
    prim += f.weight * Math.abs(d - f.pref);
    if (i > 0 && !f.cut) jump += Math.abs(d - depth[i - 1]);
  }
  if (res.primary !== null && res.primary !== prim) errs.push(`主目标不符: dp=${res.primary} audit=${prim}`);
  if (res.jumps !== null && res.jumps !== jump) errs.push(`次目标不符: dp=${res.jumps} audit=${jump}`);
  return errs;
}

const args = process.argv.slice(2);
const count = Number(args[0] || 400);
let checked = 0, solvable = 0, failures = 0;
for (let t = 1; t <= count; t++) {
  const r = rng(t * 7919 + 13);
  const doc = makeDoc(r);
  const infoFactory = i => S.buildFrameInfo(doc, doc.frames[i]);
  const opt = B.bruteSolveFilm(doc, infoFactory);
  const got = S.solveFilm(doc, infoFactory);
  let bad = [];
  if (opt.solvable !== got.solvable) bad.push(`可解性不符 opt=${opt.solvable} got=${got.solvable}`);
  else if (got.solvable) {
    if (opt.primary !== got.primary) bad.push(`主目标 opt=${opt.primary} got=${got.primary}`);
    if (opt.jumps !== got.jumps) bad.push(`次目标 opt=${opt.jumps} got=${got.jumps}`);
    if (opt.depth.join(',') !== got.depth.join(',')) bad.push(`字典序序列不同 opt=${opt.depth} got=${got.depth}`);
    bad.push(...audit(doc, got.depth, got));
  } else {
    if (opt.earliestUnreachable !== got.earliestUnreachable) bad.push(`最早不可达 opt=${opt.earliestUnreachable} got=${got.earliestUnreachable}`);
    bad.push(...audit(doc, got.depth, got).filter(e => !e.includes('无深度') && !e.includes('不可行')));
  }
  checked++;
  if (got.solvable) solvable++;
  if (bad.length) {
    failures++;
    if (failures <= 5) {
      console.log(`FAIL seed#${t}`, bad.join(' | '));
      console.log(JSON.stringify({ w: doc.w, h: doc.h, safe: doc.safe, range: doc.range, step: doc.step, margin: doc.margin,
        box: doc.frames[0].box, cuts: doc.frames.map(f => f.cut), prefs: doc.frames.map(f => f.pref),
        weights: doc.frames.map(f => f.weight) }, null, 0));
      console.log('opt', opt.depth, 'got', got.depth);
      const f = doc.frames.find((_, i) => i === 0);
      for (const fr of doc.frames) {
        console.log('  L', JSON.stringify(fr.left));
        console.log('  R', JSON.stringify(fr.right));
      }
    }
  }
}
console.log(`checked ${checked}, solvable ${solvable}, failures ${failures}`);
process.exit(failures ? 1 : 0);
