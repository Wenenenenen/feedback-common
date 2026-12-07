// Independent slow reference implementation of the stated rules, for differential testing only.
const K = (x, y) => x + ',' + y;

export function refSolve(doc, ti, rl, bt) {
  const W = doc.width, H = doc.height, F = doc.frames;
  const t = doc.frames[ti], to = doc.frames[ti].offset, tg = t.gray;
  let a = ti, b = ti;
  while (a > 0 && F[a - 1].shot === F[ti].shot) a--;
  while (b + 1 < F.length && F[b + 1].shot === F[ti].shot) b++;
  const cands = [];
  for (let j = a; j <= b; j++) if (j !== ti && Math.abs(j - ti) <= 4) cands.push(j);
  const bad = new Map(t.bad.map(([x, y]) => [K(x, y), true]));
  const blocks = [];
  const visited = new Set();
  for (const [sx, sy] of t.bad) {
    if (visited.has(K(sx, sy))) continue;
    const pts = [], st = [[sx, sy]];
    visited.add(K(sx, sy));
    while (st.length) {
      const [x, y] = st.pop(); pts.push([x, y]);
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx, ny = y + dy, k = K(nx, ny);
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        if (bad.has(k) && !visited.has(k)) { visited.add(k); st.push([nx, ny]); }
      }
    }
    pts.sort((p, q) => p[1] - q[1] || p[0] - q[0]);
    blocks.push(pts);
  }
  blocks.sort((p, q) => p[0][1] - q[0][1] || p[0][0] - q[0][0] || p.length - q.length);

  const out = Uint8Array.from(tg);
  const res = [];
  for (const pts of blocks) {
    const ringK = new Set();
    for (const [x, y] of pts) for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      if (bad.has(K(nx, ny))) continue;
      ringK.add(K(nx, ny));
    }
    const ring = [...ringK].map((s) => s.split(',').map(Number)).sort((p, q) => p[1] - q[1] || p[0] - q[0]);
    const cv = [];
    for (const j of cands) {
      const c = F[j], co = c.offset;
      const cb = new Set(c.bad.map(([x, y]) => K(x, y)));
      const vals = [], kids = [];
      let ok = true, rs = 0;
      for (const [x, y] of pts) {
        const cx = x + to[0] - co[0], cy = y + to[1] - co[1];
        if (cx < 0 || cy < 0 || cx >= W || cy >= H || cb.has(K(cx, cy))) { ok = false; break; }
        vals.push(c.gray[cy * W + cx]);
      }
      if (!ok) { cv.push({ j, ok, vals, rs, eligible: false }); continue; }
      let ringOk = true;
      for (const [x, y] of ring) {
        const cx = x + to[0] - co[0], cy = y + to[1] - co[1];
        if (cx < 0 || cy < 0 || cx >= W || cy >= H || cb.has(K(cx, cy))) { ringOk = false; break; }
        rs += Math.abs(tg[y * W + x] - c.gray[cy * W + cx]);
      }
      const pass = ringOk && rs <= rl * ring.length;
      cv.push({ j, ok, vals, rs, eligible: ok && pass, ringOk });
    }
    for (const c of cv) c.sup = 0;
    for (const c of cv) for (const d of cv) {
      if (!c.eligible || !d.eligible || c.j === d.j) continue;
      let m = 0;
      for (let k = 0; k < pts.length; k++) m = Math.max(m, Math.abs(c.vals[k] - d.vals[k]));
      if (m <= bt) c.sup++;
    }
    const sup = cv.filter((c) => c.eligible && c.sup > 0);
    sup.sort((p, q) => q.sup - p.sup || p.rs - q.rs || Math.abs(p.j - ti) - Math.abs(q.j - ti) || p.j - q.j);
    const sel = sup[0] || null;
    if (sel) pts.forEach(([x, y], k) => { out[y * W + x] = sel.vals[k]; });
    res.push({ pts, ring, cv, sel: sel ? sel.j : null });
  }
  return { out, res, ti };
}
