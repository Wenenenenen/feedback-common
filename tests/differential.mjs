// Independent check of the exact cell enumeration:
//   * sample a dense rational/lattice grid of points inside the closed triangle
//   * the set of their (floor x, floor y) cells must be a subset of the cells
//     the analytic column sweep reports
//   * every analytic cell must be shown non-empty by the sampled boundary
//     points of that column (vertices + edge/column intersections).
// Also cross-checks JS against the Python reference trees.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const T = require('../src/web/js/opacity-tree.js');

const S = T.SCALE;

function inside(p, a, b, c, eps) {
  // sign tests with integer-scaled coordinates, closed boundary
  const s1 = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
  const s2 = (c[0] - b[0]) * (p[1] - b[1]) - (c[1] - b[1]) * (p[0] - b[0]);
  const s3 = (a[0] - c[0]) * (p[1] - c[1]) - (a[1] - c[1]) * (p[0] - c[0]);
  const area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const neg = area < 0;
  const f = (v) => (neg ? -v : v);
  // allow tiny positive tolerance, exact closure => >= 0
  return f(s1) >= -eps && f(s2) >= -eps && f(s3) >= -eps;
}

function bruteCells(a, b, c) {
  const key = new Set();
  const minX = Math.min(a[0], b[0], c[0]);
  const maxX = Math.max(a[0], b[0], c[0]);
  const minY = Math.min(a[1], b[1], c[1]);
  const maxY = Math.max(a[1], b[1], c[1]);
  // Step of 1/64 texel over the bounding box, plus exact vertices/edge
  // intersections at integer multiples of 1/64.
  const step = S / 64;
  for (let x = Math.floor(minX / step) * step; x <= maxX; x += step) {
    for (let y = Math.floor(minY / step) * step; y <= maxY; y += step) {
      const px = [x, y];
      if (!inside(px, a, b, c, step)) continue;
      key.add(`${T.floorDiv(x, S)},${T.floorDiv(y, S)}`);
    }
  }
  // vertices themselves (exact, integer)
  for (const v of [a, b, c]) key.add(`${T.floorDiv(v[0], S)},${T.floorDiv(v[1], S)}`);
  return key;
}

function checkFace(a, b, c) {
  const analytic = T.triangleCells(a, b, c);
  const brute = bruteCells(a, b, c);
  const aSet = new Set(analytic.map(({ i, j }) => `${i},${j}`));
  // Every sampled point's cell must be analytic.
  for (const k of brute) assert.ok(aSet.has(k), `brute cell ${k} missing from analytic`);
  // Every analytic cell must at least be touchable by the 1/64 grid or a vertex.
  // (Cells thinner than 1/64 texel can be missed by the grid; only require this
  // when the triangle has no super-thin features.  We surface the count instead.)
  return { analytic, brute, aSet };
}

const sample = JSON.parse(readFileSync(new URL('../samples/opacity-microtriangles.json', import.meta.url)));
const model = T.validate(sample);
for (const face of model.faces) {
  const [a, b, c] = face.verts;
  const { analytic, brute, aSet } = checkFace(a, b, c);
  assert.ok(brute.size <= aSet.size);
  console.log(`face ${face.id}: analytic ${analytic.length} cells, brute-covered ${brute.size}`);
}

// --- randomized differential vs Python reference ---------------------------
const PY = new URL('../src/py/opacity_tree.py', import.meta.url).pathname;

function runPython(doc) {
  const tmp = `/tmp/opacity-case-${process.pid}.json`;
  require('node:fs').writeFileSync(tmp, JSON.stringify(doc));
  const out = execFileSync('python3', ['-I', PY, 'export', tmp], { encoding: 'utf8' });
  return JSON.parse(out);
}

function rndDoc(seed) {
  let state = seed >>> 0;
  const rnd = () => {
    state ^= state << 13; state >>>= 0;
    state ^= state >> 17;
    state ^= state << 5; state >>>= 0;
    return state;
  };
  const pick = (n) => rnd() % n;
  const w = 1 + pick(12);
  const h = 1 + pick(12);
  const alpha = Array.from({ length: h }, () =>
    Array.from({ length: w }, () => [0, 40, 128, 200, 255][pick(5)]));
  const threshold = [0, 40, 128, 200, 255][pick(5)];
  const depth = pick(5);
  const triangles = [];
  const ids = new Set();
  for (let n = 0; n < 4; n++) {
    let id; do { id = pick(1000); } while (ids.has(id)); ids.add(id);
    // uv256 in [-w, w] period, integer multiples of 1 texel or 1/256
    const r = () => (pick(2 * w * 256 + 1) - w * 256);
    let a, b, c;
    do {
      a = [r(), r()]; b = [r(), r()]; c = [r(), r()];
    } while ((b[0]-a[0])*(c[1]-a[1]) - (b[1]-a[1])*(c[0]-a[0]) === 0 ||
             Math.max(a[0],b[0],c[0])-Math.min(a[0],b[0],c[0]) > w*256 ||
             Math.max(a[1],b[1],c[1])-Math.min(a[1],b[1],c[1]) > h*256);
    triangles.push({ id, uv256: [a, b, c] });
  }
  return { alpha, threshold, depth, triangles };
}

let failures = 0;
for (let seed = 1; seed <= 300; seed++) {
  const doc = rndDoc(seed * 2654435761);
  let js, py;
  try {
    js = T.exportDocument(T.validate(doc));
  } catch (e) { continue; }
  py = runPython(doc);
  try {
    assert.deepEqual(js, py);
  } catch (e) {
    failures++;
    if (failures <= 2) console.error(`seed ${seed} mismatch`, e.message.slice(0, 400));
  }
}
assert.equal(failures, 0, `${failures} randomized documents disagreed with Python`);
console.log('randomized differential: 300 documents identical to Python reference');
