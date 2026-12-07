'use strict';
/* Brute-force reference implementation for verification and the CLI. */
const S = require('./solver');

/* Exhaustive enumeration for small inputs: the true (primary, secondary, lexicographic) optimum. */
function bruteSolveFilm(doc, infoFactory) {
  const shots = S.shotBounds(doc.frames);
  const depth = new Array(doc.frames.length).fill(null);
  const outShots = [];
  let earliest = null;
  for (const sh of shots) {
    const infos = [];
    for (let i = sh.start; i < sh.end; i++) infos.push(infoFactory(i));
    const n = infos.length;
    let best = null;
    let unreachableAt = null;
    const seq = new Array(n);
    (function rec(k, prevD) {
      if (unreachableAt !== null) return;
      if (k === n) {
        let pr = 0, jp = 0;
        for (let q = 0; q < n; q++) {
          const info = infos[q];
          pr += info.costs[seq[q] - info.lo];
          if (q > 0) jp += Math.abs(seq[q] - seq[q - 1]);
        }
        if (best === null || pr < best.pr || (pr === best.pr && jp < best.jp)) {
          best = { pr, jp, seq: seq.slice() };
        }
        return;
      }
      const info = infos[k];
      for (let j = 0; j < info.K; j++) {
        if (!info.feasible[j]) continue;
        const d = info.lo + j;
        if (k > 0 && Math.abs(d - prevD) > doc.step) continue;
        seq[k] = d;
        rec(k + 1, d);
      }
    })(0, null);
    // determine earliest unreachable frame from the shot start (prefix reachability)
    let reach = null;
    for (let k = 0; k < n; k++) {
      const info = infos[k];
      const cur = new Array(info.K).fill(false);
      if (k === 0) { for (let j = 0; j < info.K; j++) cur[j] = info.feasible[j]; }
      else {
        for (let j = 0; j < info.K; j++) {
          if (!info.feasible[j]) continue;
          const d = info.lo + j;
          for (let pj = 0; pj < reach.length; pj++) if (reach[pj] && Math.abs(d - (reach.lo + pj)) <= doc.step) { cur[j] = true; break; }
        }
      }
      reach = cur; reach.lo = info.lo;
      if (!cur.some(Boolean)) { unreachableAt = sh.start + k; break; }
    }
    if (best === null) {
      if (earliest === null) earliest = unreachableAt ?? sh.start;
      outShots.push({ start: sh.start, end: sh.end, solvable: false, unreachableAt: unreachableAt ?? sh.start });
    } else {
      for (let k = 0; k < n; k++) depth[sh.start + k] = best.seq[k];
      outShots.push({ start: sh.start, end: sh.end, solvable: true, primary: best.pr, jumps: best.jp, depth: best.seq });
    }
  }
  const solvable = outShots.every(s => s.solvable);
  return {
    solvable, depth, shots: outShots, earliestUnreachable: solvable ? null : earliest,
    primary: solvable ? outShots.reduce((a, s) => a + s.primary, 0) : null,
    jumps: solvable ? outShots.reduce((a, s) => a + s.jumps, 0) : null
  };
}

module.exports = { bruteSolveFilm, bruteSolveFilmOnSlice };

/* Exhaustive optimum for one contiguous slice of frames (indices startFrame..startFrame+K-1). */
function bruteSolveFilmOnSlice(doc, infos, startFrame) {
  const n = infos.length;
  const seq = new Array(n);
  let best = null;
  (function rec(k, prevD) {
    if (k === n) {
      let pr = 0, jp = 0;
      for (let q = 0; q < n; q++) {
        const info = infos[q];
        pr += info.costs[seq[q] - info.lo];
        if (q > 0) jp += Math.abs(seq[q] - seq[q - 1]);
      }
      if (best === null || pr < best.primary || (pr === best.primary && jp < best.jumps)) {
        best = { primary: pr, jumps: jp, depth: seq.slice() };
      }
      return;
    }
    const info = infos[k];
    for (let j = 0; j < info.K; j++) {
      if (!info.feasible[j]) continue;
      const d = info.lo + j;
      if (k > 0 && Math.abs(d - prevD) > doc.step) continue;
      seq[k] = d;
      rec(k + 1, d);
    }
  })(0, null);
  if (!best) return { solvable: false };
  return { solvable: true, primary: best.primary, jumps: best.jumps, depth: best.depth };
}

/* CLI: node tools/brute.js <file.json> [--brute] [--fix] */
if (require.main === module) {
  const fs = require('fs');
  const file = process.argv[2];
  if (!file) { console.error('usage: node tools/brute.js <file.json> [--brute] [--fix]'); process.exit(2); }
  const parsed = S.parseDoc(JSON.parse(fs.readFileSync(file, 'utf8')));
  if (!parsed.ok) { console.error(parsed.errors.join('\n')); process.exit(1); }
  const doc = parsed.doc;
  const infoFactory = i => S.buildFrameInfo(doc, doc.frames[i]);
  const useBrute = process.argv.includes('--brute');
  const res = useBrute ? bruteSolveFilm(doc, infoFactory) : S.solveFilm(doc, infoFactory);
  process.stdout.write(JSON.stringify(res, null, 1) + '\n');
}
