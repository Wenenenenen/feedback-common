// tests/fuzz.js — 独立 Python 参考实现模糊对照
// 用法：node tests/fuzz.js [轮数]
const { spawnSync } = require('child_process');
const path = require('path');
const assert = require('assert');
const E = require(path.join(__dirname, '..', 'src', 'engine.js'));

const REF = path.join(__dirname, 'reference.py');
const COLORS = ['#f00', '#0f0', '#00f', '#aa3377', '#123456', '#abcdef', '#000000'];
const rnd = (n) => Math.floor(Math.random() * n);
const pick = (a) => a[rnd(a.length)];
if (process.env.SEED) {
  let s = Number(process.env.SEED);
  const orig = Math.random;
  Math.random = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x80000000; };
}

function callPython(req) {
  const r = spawnSync('python3', ['-I', REF], {
    input: JSON.stringify(req), encoding: 'utf8'
  });
  if (r.status !== 0) throw new Error('python 参考实现失败: ' + r.stderr);
  return JSON.parse(r.stdout);
}

// 生成保证引用在 bounds 内的随机合法结构（可能含环）
function genValidCase() {
  const n = 2 + rnd(7);
  const ids = Array.from({ length: n }, (_, i) => 'r' + i);
  const sizes = new Map(ids.map(id => [id, [2 + rnd(6), 2 + rnd(6)]]));
  const rooms = ids.map(id => {
    const [W, H] = sizes.get(id);
    const records = [];
    const k = rnd(9);
    for (let i = 0; i < k; i++) {
      const op = pick(['paint', 'paint', 'erase', 'erase', 'ref']);
      if (op === 'paint' || op === 'erase') {
        const w = 1 + rnd(W), h = 1 + rnd(H);
        records.push({ op, x: rnd(W - w + 1), y: rnd(H - h + 1),
          ...(w > 1 ? { w } : {}), ...(h > 1 ? { h } : {}),
          ...(op === 'paint' ? { color: pick(COLORS) } : {}) });
      } else {
        const tid = pick(ids);
        const [cw, ch] = sizes.get(tid);
        const mirror = rnd(2) === 0;
        const q = rnd(4);
        // 用引擎同款系数表预测变换后裁框尺寸，随机落在 bounds 内
        const [a, b, c, d] = E._internals.MAP[mirror ? 1 : 0][q];
        const boxW = Math.abs(a) * cw + Math.abs(b) * ch;
        const boxH = Math.abs(c) * cw + Math.abs(d) * ch;
        if (boxW > W || boxH > H) continue;
        // 直接生成变换记录，再用 mapBox 反推安全 origin：取原点候选并校验
        const rec = { op: 'ref', room: tid, mirrorX: mirror, quarterTurns: q, origin: [0, 0] };
        const M = [...E._internals.MAP[mirror ? 1 : 0][q], 0, 0];
        const rel = E._internals.mapBox(M, [0, 0, cw, ch]);
        const ox = rnd(W - (rel[2] - rel[0]) + 1) - rel[0];
        const oy = rnd(H - (rel[3] - rel[1]) + 1) - rel[1];
        rec.origin = [ox, oy];
        records.push(rec);
      }
    }
    return { id, bounds: [0, 0, W, H], records };
  });
  return { root: ids[0], rooms };
}

// 故意制造结构错误的用例（只比校验码集合）
function genMalformedCase() {
  const c = genValidCase();
  const kind = rnd(5);
  if (kind === 0) c.root = 'ghost';
  if (kind === 1) { const r = pick(c.rooms); r.records.push({ op: 'ref', room: 'ghost', origin: [0, 0] }); }
  if (kind === 2) {
    const r = pick(c.rooms);
    r.records.push({ op: 'paint', x: r.bounds[2], y: 0, color: '#fff' });
  }
  if (kind === 3) {
    const r = pick(c.rooms);
    r.records.push({ op: 'paint', x: 0, y: 0, color: 'not-a-color' });
  }
  if (kind === 4) {
    // 两个必重叠的同尺寸引用
    const r = c.rooms[0];
    r.records.push({ op: 'ref', room: c.rooms[0].id, origin: [0, 0] });
    r.records.push({ op: 'ref', room: c.rooms[0].id, origin: [0, 0] });
  }
  return c;
}

function jsGrid(v, win) {
  const r = E.renderWindow(v.model, v.model.rootId, win);
  return Array.from(r.kinds).map((k, i) =>
    k === E.KIND.BLANK ? [0] : k === E.KIND.ERASE ? [2] : [1, r.palette[r.colorIdx[i]]]);
}
function jsCycleEdges(v) {
  const out = [];
  for (const room of v.model.rooms.values()) {
    room.records.forEach((rec, i) => { if (rec.op === 'ref' && rec.cyclic) out.push([room.id, rec.index]); });
  }
  return out.map(JSON.stringify).sort();
}

let fails = 0;
const ROUNDS = Number(process.argv[2] || 300);
for (let round = 0; round < ROUNDS; round++) {
  const malformed = rnd(3) === 0;
  const data = malformed ? genMalformedCase() : genValidCase();

  // ---------- 校验对照
  const v = E.normalize(data);
  const pyV = callPython({ cmd: 'validate', case: data });
  const jsCodes = new Set(v.errors.map(e => e.code));
  // 结构坏用例可能连 model 都没有；只比双方都能判定的码
  const pyCodes = new Set(pyV.codes);
  for (const code of ['cycle', 'overlap', 'missing-ref', 'missing-root', 'out-of-bounds', 'schema']) {
    if (jsCodes.has(code) !== pyCodes.has(code)) {
      console.error('校验码不一致', { code, js: [...jsCodes], py: pyV.codes, case: JSON.stringify(data) });
      process.exit(1);
    }
  }
  // 回路边集合
  if (v.model) {
    const jsEdges = jsCycleEdges(v);
    const pyEdges = pyV.cycle_edges.map(JSON.stringify).sort();
    if (JSON.stringify(jsEdges) !== JSON.stringify(pyEdges)) {
      console.error('回路边不一致\nJS :', jsEdges, '\nPY :', pyEdges, '\nCASE:', JSON.stringify(data));
      process.exit(1);
    }
  }

  // ---------- 渲染对照（需要有效根）
  if (v.model && v.model.rootId && !jsCodes.has('missing-root')) {
    const root = v.model.rooms.get(v.model.rootId);
    const W = Math.min(1 + rnd(12), root.bounds[2]);
    const H = Math.min(1 + rnd(12), root.bounds[3]);
    const ox = rnd(root.bounds[2] - W + 1);
    const oy = rnd(root.bounds[3] - H + 1);
    const win = [ox, oy, ox + W, oy + H];

    const pyR = callPython({ cmd: 'render', case: data, win });
    const got = jsGrid(v, win);
    assert.deepStrictEqual(got, pyR.grid,
      '渲染不一致: ' + JSON.stringify({ data, win, got: got.slice(0, 20), want: pyR.grid.slice(0, 20) }));

    // ---------- 随机抽 3 格做 trace 对照
    for (let t = 0; t < 3; t++) {
      const gx = ox + rnd(W), gy = oy + rnd(H);
      const tr = E.tracePoint(v.model, v.model.rootId, gx, gy);
      const idx = (gy - oy) * W + (gx - ox);
      const cell = pyR.grid[idx];
      const wantKind = cell[0] === 0 ? 'blank' : cell[0] === 2 ? 'erase' : 'color';
      assert.strictEqual(tr.outcome.kind, wantKind);
      if (wantKind === 'color') assert.strictEqual(tr.outcome.color, cell[1]);
    }
  }
}
console.log(`fuzz 完成：${ROUNDS} 轮随机用例，校验码 / 回路边 / 栅格化 / 来源追踪全部一致`);
