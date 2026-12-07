'use strict';
/* Lock-satisfaction pass. Locks are hard wherever a frame's own range admits them; when the
   resulting sequence is unreachable, the shot is cut into independent segments by placing
   deadlines just before the earliest unreachable frame, and each segment is solved with the
   same objectives. Every step is deterministic and the deadline set only grows. */
const S = require('./solver');

function lockedInfo(info, d) {
  if (info.K === 0) return info;
  if (d < info.lo || d > info.hi) return null;
  const feasible = new Uint8Array(info.K);
  feasible[d - info.lo] = info.feasible[d - info.lo];
  return Object.assign({}, info, { feasible, anyFeasible: feasible[d - info.lo] === 1, lock: d });
}

function ownRangeAdmits(info, d) {
  return info.K > 0 && d >= info.lo && d <= info.hi && info.feasible[d - info.lo] === 1;
}

function solveFix(doc, infoFactory) {
  const n = doc.frames.length;
  const infos = doc.frames.map((_, i) => (infoFactory ? infoFactory(i) : S.buildFrameInfo(doc, doc.frames[i])));
  const shots = S.shotBounds(doc.frames);
  const depth = new Array(n).fill(null);
  const relaxed = new Set();     // locks dropped because the frame's own range cannot take them
  const relaxedReason = new Map();
  const deadlines = new Set();   // frame index after which the shot is cut
  const shotReports = [];
  let failure = null;

  for (const sh of shots) {
    const start = sh.start, end = sh.end - 1;
    const hardLocks = [];
    for (let i = start; i <= end; i++) {
      const info = infos[i];
      if (info.lock === null || info.lock === undefined) continue;
      if (ownRangeAdmits(info, info.lock)) hardLocks.push(i);
      else {
        relaxed.add(i);
        relaxedReason.set(i, info.K === 0 || !info.anyFeasible
          ? '该帧没有可行候选，无法锁定'
          : `锁值 ${info.lock} 不在该帧可行区间 [${info.lo},${info.hi}]`);
      }
    }

    for (let guard = 0; guard <= n + hardLocks.length + 4; guard++) {
      // segments split at deadlines
      const segs = [];
      let a = start;
      for (let i = start; i <= end; i++) {
        if (deadlines.has(i)) { segs.push([a, i]); a = i + 1; }
      }
      segs.push([a, end]);

      const segD = new Array(segs.length).fill(null);
      let firstBad = null;   // { globalFrame, segIndex, kind }
      let allOk = true;

      for (let si = 0; si < segs.length; si++) {
        const [sa, sb] = segs[si];
        const slice = [];
        for (let i = sa; i <= sb; i++) {
          const info = infos[i];
          if (hardLocks.includes(i)) {
            const forced = lockedInfo(info, info.lock);
            if (!forced) { slice.push(info); continue; }
            slice.push(forced);
          } else slice.push(info);
        }
        const res = S.solveShot(doc, slice);
        if (!res.solvable) {
          allOk = false;
          const g = sa + (res.unreachableAt ?? 0);
          if (firstBad === null || g < firstBad.globalFrame) {
            firstBad = { globalFrame: g, segIndex: si, segStart: sa, segEnd: sb, kind: 'unreachable' };
          }
        } else {
          segD[si] = res.depth;
        }
      }

      if (allOk) {
        // commit: assemble the shot sequence, charging jumps only inside a segment
        let primary = 0, jumps = 0;
        for (let si = 0; si < segs.length; si++) {
          const [sa] = segs[si];
          const ds = segD[si];
          for (let k = 0; k < ds.length; k++) {
            const i = sa + k;
            depth[i] = ds[k];
            primary += infos[i].costs[ds[k] - infos[i].lo];
            if (k > 0) jumps += Math.abs(ds[k] - ds[k - 1]);
          }
        }
        shotReports.push({
          start, end, ok: true, primary, jumps,
          segments: segs.map(([sa, sb]) => ({ start: sa, end: sb })),
          relaxed: [...relaxed].filter(i => i >= start && i <= end),
          deadlines: [...deadlines].filter(i => i >= start && i < end)
        });
        break;
      }

      // progress rule
      const bad = firstBad;
      if (bad.globalFrame > bad.segStart) {
        const at = bad.globalFrame - 1;
        if (deadlines.has(at)) {
          failure = { frame: bad.globalFrame, reason: '无法在不可达帧前再插入断点' };
          shotReports.push({ start, end, ok: false, frame: bad.globalFrame, reason: failure.reason });
          break;
        }
        deadlines.add(at);
        continue;
      }
      // the failing segment's very first frame cannot stand: only a lock can be blamed
      const info = infos[bad.globalFrame];
      if (info.lock !== null && info.lock !== undefined && hardLocks.includes(bad.globalFrame)) {
        hardLocks.splice(hardLocks.indexOf(bad.globalFrame), 1);
        relaxed.add(bad.globalFrame);
        relaxedReason.set(bad.globalFrame, `帧 ${bad.globalFrame} 的锁值使该段不可达，已弛约`);
        continue;
      }
      failure = {
        frame: bad.globalFrame,
        reason: ownRangeAdmits(info, info.lo)
          ? `帧 ${bad.globalFrame} 在全部可行候选内无法与前后衔接`
          : `帧 ${bad.globalFrame} 没有可行候选`
      };
      shotReports.push({ start, end, ok: false, frame: bad.globalFrame, reason: failure.reason });
      break;
    }
  }

  const ok = shotReports.every(r => r.ok);
  const primary = ok ? shotReports.reduce((a, r) => a + r.primary, 0) : null;
  const jumps = ok ? shotReports.reduce((a, r) => a + r.jumps, 0) : null;
  return {
    ok, depth, shots: shotReports, primary, jumps, failure,
    relaxed: [...relaxed], relaxedReason: [...relaxedReason.entries()],
    deadlines: [...deadlines]
  };
}

module.exports = { solveFix, lockedInfo, ownRangeAdmits };

if (require.main === module) {
  const fs = require('fs');
  const file = process.argv[2];
  const parsed = S.parseDoc(JSON.parse(fs.readFileSync(file, 'utf8')));
  if (!parsed.ok) { console.error(parsed.errors.join('\n')); process.exit(1); }
  const out = solveFix(parsed.doc);
  process.stdout.write(JSON.stringify(out, null, 1) + '\n');
}
