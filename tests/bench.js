/* 4 万面规模性能基准：node tests/bench.js */
const Solver = require('../js/solver.js');

function rngFactory(seed) {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s / 0x7fffffff;
  };
}

// 目标面数约 2*(nx-1)*(ny-1)，控制在 4 万以内
const TARGET = 39000;
const side = Math.ceil(Math.sqrt(TARGET / 2)) + 1;
const nx = side;
const ny = side;
const rng = rngFactory(20261207);
const ri = (n) => Math.floor(rng() * n);

const tBuild0 = Date.now();
const vertices = [];
for (let y = 0; y < ny; y++) {
  for (let x = 0; x < nx; x++) vertices.push([x, y, (Math.sin(x) + Math.cos(y)) * 0.5]);
}
const faces = [];
let id = 1;
const pick = () => {
  const r = rng();
  if (r < 0.08) return [null, null];
  if (r < 0.2) return [ri(1000000), null];
  if (r < 0.32) return [null, ri(1000000)];
  return [ri(1000000), ri(1000000)];
};
for (let y = 0; y < ny - 1; y++) {
  for (let x = 0; x < nx - 1; x++) {
    const a = y * nx + x;
    const b = y * nx + x + 1;
    const d = (y + 1) * nx + x;
    const c = (y + 1) * nx + x + 1;
    faces.push({ id: id++, v: [a, b, c], cost: pick() });
    faces.push({ id: id++, v: [a, c, d], cost: pick() });
  }
}
const V = vertices.length;
const seams = [];
const used = new Set();
for (const f of faces) {
  for (let k = 0; k < 3; k++) {
    const u = Math.min(f.v[k], f.v[(k + 1) % 3]);
    const v = Math.max(f.v[k], f.v[(k + 1) % 3]);
    const key = u * V + v;
    if (used.has(key)) continue;
    used.add(key);
    seams.push([u, v, ri(1000), ri(1000)]);
  }
}
// 随机锁 200 个可见面
const locks = new Map();
for (let k = 0; k < 200; k++) {
  const f = faces[ri(faces.length)];
  const cam = rng() < 0.5 ? 'A' : 'B';
  if (cam === 'A' && f.cost[0] !== null) locks.set(f.id, 'A');
  else if (cam === 'B' && f.cost[1] !== null) locks.set(f.id, 'B');
}
const data = { vertices, faces, seams, locks: [...locks] };
const tBuild1 = Date.now();

const validation = Solver.validateCase(data);
if (!validation.ok) {
  console.error('校验失败', validation.errors.slice(0, 5));
  process.exit(1);
}
const tModel0 = Date.now();
const model = Solver.buildModel(data);
const tModel1 = Date.now();

const tSolve0 = Date.now();
const res = Solver.solve(model, locks);
const tSolve1 = Date.now();

const tExp0 = Date.now();
const exp = Solver.buildExport(model, res);
const tExp1 = Date.now();

const mem = process.memoryUsage();
const labelable = model.faces.filter((f) => f.labelable).length;
const switchable = exp.faces.filter((r) => r.canSwitch).length;
const blanks = exp.faces.filter((r) => r.camera === null).length;
const countA = exp.faces.filter((r) => r.camera === 'A').length;
const countB = exp.faces.filter((r) => r.camera === 'B').length;

console.log(JSON.stringify({
  faces: faces.length,
  vertices: vertices.length,
  labelable,
  blanks,
  seamEdges: model.seamEdges.length,
  counts: { A: countA, B: countB, switchable },
  ok: res.ok,
  flow: res.flow,
  totals: res.totals,
  flowMatchesTotal: res.flow === res.totals.total,
  timing_ms: {
    generate: tBuild1 - tBuild0,
    buildModel: tModel1 - tModel0,
    solve: tSolve1 - tSolve0,
    export: tExp1 - tExp0,
  },
  heap_mb: Math.round(mem.heapUsed / 1048576),
  rss_mb: Math.round(mem.rss / 1048576),
  exportRows: exp.faces.length,
}, null, 2));

// 二次求解（模拟用户改锁），确认可重复且无状态残留
const res2 = Solver.solve(model, new Map());
console.log('re-solve (no locks) total =', res2.totals.total, 'flow =', res2.flow,
  'match =', res2.flow === res2.totals.total);
