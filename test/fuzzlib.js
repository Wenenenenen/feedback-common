// 随机案例生成器（verify.js 与 repro.js 共用）
function mulberry32(seed) { return function () { let t = seed += 0x6D2B79F5; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const S = (slope, gable = false) => ({ slope, gable });
function polarPolygon(rnd, n, R, rMin) {
  const TAU = Math.PI * 2;
  const pts = [];
  for (let i = 0; i < n; i++) {
    const a = i / n * TAU + (rnd() - 0.5) * 0.25 * TAU / n * 4;
    const r = R * (rMin + (1 - rMin) * rnd());
    pts.push([R + r * Math.cos(a), R + r * Math.sin(a)]);
  }
  return pts;
}
function randomEdges(rnd, n, gableChance, slopeRange) {
  const [smin, smax] = slopeRange || [0.1, 10.0];
  const eds = [];
  let prevGable = false;
  for (let i = 0; i < n; i++) {
    let gable = rnd() < gableChance && !prevGable;
    if (gable && i === n - 1) gable = false;
    eds.push(S(+(smin + rnd() * (smax - smin)).toFixed(3), gable));
    prevGable = gable;
  }
  if (eds.every(e => e.gable)) eds[0].gable = false;
  if (eds[0].gable && eds[n - 1].gable) eds[n - 1].gable = false;
  return eds;
}
function makeFuzzDoc(seed, opts = {}) {
  const rnd = mulberry32(1000 + seed);
  const n = 5 + Math.floor(rnd() * 14);
  const outer = polarPolygon(rnd, n, 30, 0.55);
  const outerEdges = randomEdges(rnd, n, 0.12);
  const holes = [];
  const nHoles = rnd() < 0.5 ? 0 : 1 + Math.floor(rnd() * 3);
  const placed = [];
  for (let h = 0; h < nHoles; h++) {
    const hw = 2 + rnd() * 4, hh = 2 + rnd() * 4;
    let x, y, ok = false, tries = 0;
    while (!ok && tries++ < 60) {
      x = 8 + rnd() * 36 - hw; y = 8 + rnd() * 36 - hh;
      ok = true;
      for (const p of placed) { if (x < p.x + p.w + 1.5 && x + hw + 1.5 > p.x && y < p.y + p.h + 1.5 && y + hh + 1.5 > p.y) { ok = false; break; } }
      if (Math.hypot(x + hw / 2 - 30, y + hh / 2 - 30) > 13) ok = false;
    }
    if (!ok) continue;
    placed.push({ x, y, w: hw, h: hh });
    const hv = [[x, y], [x, y + hh], [x + hw, y + hh], [x + hw, y]];
    holes.push({ vertices: hv, edges: randomEdges(rnd, 4, 0.1) });
  }
  return { name: 'fuzz' + seed, outer: { vertices: outer, edges: outerEdges }, holes };
}
function makeMaxDoc() {
  // 满额结构：外环 192 顶点 + 16 个 4 顶点庭院孔 = 256；权重取工程常见带 [0.5,3]
  const rnd = mulberry32(424242);
  const nOuter = 192;
  const outer = polarPolygon(rnd, nOuter, 120, 0.82);
  const outerEdges = randomEdges(rnd, nOuter, 0.06, [0.5, 3.0]);
  const holes = [];
  for (let gy = 0; gy < 4; gy++) for (let gx = 0; gx < 4; gx++) {
    const x = 70 + gx * 26, y = 70 + gy * 26;
    holes.push({ vertices: [[x, y], [x, y + 10], [x + 10, y + 10], [x + 10, y]], edges: randomEdges(rnd, 4, 0, [0.6, 2.5]) });
  }
  return { name: 'maxquota', outer: { vertices: outer, edges: outerEdges }, holes };
}
// 温和但仍富变化的随机案例（严格不变量套件使用）
function makeModerateFuzz(seed) {
  const doc = makeFuzzDoc(seed);
  const rnd = mulberry32(777 + seed);
  const reband = (eds, gc) => {
    let prev = false;
    return eds.map((e, i) => {
      let g = e.gable && !prev;
      if (i === eds.length - 1 && g && eds[0].gable) g = false;
      prev = g;
      return { slope: +(0.4 + rnd() * 5.6).toFixed(3), gable: g };
    });
  };
  doc.outer.edges = reband(doc.outer.edges);
  doc.holes.forEach(h => { h.edges = reband(h.edges); });
  return doc;
}
// 良态随机案例（严格不变量套件）：极坐标简单外环 + 0~2 个宽松布置的矩形孔，
// 权重取建筑常见带，山墙低密度且保证不相邻；仍覆盖分裂/并孔/并发聚类/山墙路径。
function makeCleanFuzz(seed) {
  const rnd = mulberry32(2000 + seed);
  const n = 6 + Math.floor(rnd() * 11); // 6..16
  const outer = polarPolygon(rnd, n, 34, 0.62);
  const outerEdges = randomEdges(rnd, n, 0.1, [0.5, 4.0]);
  const holes = [];
  const nHoles = rnd() < 0.45 ? 0 : 1 + Math.floor(rnd() * 2);
  const slots = [
    { x: 22, y: 22 }, { x: 37, y: 22 }, { x: 22, y: 37 }, { x: 37, y: 37 },
  ];
  const used = [];
  for (let h = 0; h < nHoles; h++) {
    let slot, tries = 0;
    do { slot = slots[Math.floor(rnd() * slots.length)]; tries++; }
    while (used.some(u => u.x === slot.x && u.y === slot.y) && tries < 10);
    used.push(slot);
    const hw = 3 + rnd() * 2.5, hh = 3 + rnd() * 2.5;
    const x = slot.x + rnd() * 2, y = slot.y + rnd() * 2;
    const hv = [[x, y], [x, y + hh], [x + hw, y + hh], [x + hw, y]]; // CW
    holes.push({ vertices: hv, edges: randomEdges(rnd, 4, 0.08, [0.6, 3.0]) });
  }
  return { name: 'clean' + seed, outer: { vertices: outer, edges: outerEdges }, holes };
}
module.exports = { mulberry32, S, polarPolygon, randomEdges, makeFuzzDoc, makeMaxDoc, makeModerateFuzz, makeCleanFuzz };
