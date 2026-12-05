// tools/crosscheck.mjs —— 随机配置对拍：src/core.js（JS）vs tools/oracle.py（独立 Python）。
// 逐像素比较 RGB、分段结构（kind/layer/t0/t1）与每个高斯点的两程光学厚度、贡献、遮挡标志。
// 运行: node tools/crosscheck.mjs [cases=24]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { analyzePixel } from '../src/core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const N = Number(process.argv[2] || 24);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haze-cross-'));

function mulberry32(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const norm = (v) => {
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
};

function makeCase(seed) {
  const r = mulberry32(seed);
  const R = (a, b) => a + r() * (b - a);
  const W = 1 + Math.floor(r() * 6);
  const H = 1 + Math.floor(r() * 4);
  const nShell = 1 + Math.floor(r() * 4);
  const radii = [R(0.6, 1.6)];
  for (let i = 0; i < nShell; i++) radii.push(radii.at(-1) + R(0.4, 1.6));
  const layers = radii.slice(1).map(() => [R(0, 0.8), R(0, 0.3), R(0, 0.3), R(0, 0.3)]);

  const sunMode = Math.floor(r() * 5);
  let sun;
  if (sunMode === 0) sun = [0, 0, r() < 0.5 ? 1 : -1];
  else if (sunMode === 1) sun = [r() < 0.5 ? 1 : -1, 0, 0];
  else if (sunMode === 2) sun = [0, r() < 0.5 ? 1 : -1, 0];
  else sun = norm([R(-1, 1), R(-1, 1), R(-1, 1)]);

  const rm = radii.at(-1);
  const rp = radii[0];
  const rays = [];
  for (let i = 0; i < W * H; i++) {
    const d = norm([R(-1, 1), R(-1, 1), R(-1, 1)]);
    let o;
    const startMode = Math.floor(r() * 4);
    if (startMode === 0) {
      o = d.map((x) => -x * R(rm + 1, rm + 6)).map((x) => x + R(-1, 1));
    } else if (startMode === 1) {
      // 光线从大气壳内起步
      const dir = norm([R(-1, 1), R(-1, 1), R(-1, 1)]);
      o = dir.map((x) => x * R(rp + 0.05, rm - 0.05));
    } else if (startMode === 2) {
      // 刻意对准行星（必截断）或构造掠切
      const target = [R(-0.2, 0.2), R(-0.2, 0.2), R(-0.2, 0.2)];
      const dist = R(rm + 1, rm + 5);
      o = target.map((x, k) => x - d[k] * dist);
    } else {
      // 轴对齐规则射线（类似样例扫描）
      const fixed = [R(-rm, rm), R(-rm, rm), R(-rm, rm)];
      const axis = Math.floor(r() * 3);
      const sgn = r() < 0.5 ? 1 : -1;
      const dd = [0, 0, 0];
      dd[axis] = sgn;
      o = fixed.map((x, k) => (k === axis ? -dd[k] * R(rm + 1, rm + 4) : x));
      if (Math.hypot(...o) <= rp) o[axis] = -dd[axis] * (rp + R(0.5, 3));
    }
    if (Math.hypot(...o) <= rp + 1e-9) {
      o = norm(o).map((x) => x * (rp + 0.5));
    }
    rays.push([o, d]);
  }
  return {
    spec: ['crosscheck'],
    gaussNodes: [-0.8611363115940526, -0.3399810435848563, 0.3399810435848563, 0.8611363115940526],
    gaussWeights: [0.3478548451374538, 0.6521451548625461, 0.6521451548625461, 0.3478548451374538],
    width: W, height: H, radii, layers, sun, rays,
  };
}

let failures = 0;
let checks = 0;
const fail = (m) => { failures++; console.error('  ✗ ' + m); };
const ok = (cond, msg) => { checks++; if (!cond) fail(msg); };
const approx = (a, b, tol) => Math.abs(a - b) <= tol;

for (let ci = 0; ci < N; ci++) {
  const cfg = makeCase(1000 + ci * 77);
  const casePath = path.join(tmp, `case-${ci}.json`);
  const tracePath = path.join(tmp, `trace-${ci}.json`);
  fs.writeFileSync(casePath, JSON.stringify(cfg));
  // 每 3 个用例换一个非单位太阳覆盖归一化路径
  const sunOverride = ci % 3 === 0 ? norm([(Math.random() - 0.5) * 3, (Math.random() - 0.5) * 3, (Math.random() - 0.5) * 3]) : null;
  const sunUsed = sunOverride || cfg.sun;
  const pyArgs = ['-I', path.join(ROOT, 'tools/oracle.py'), casePath, '--trace', tracePath];
  if (sunOverride) pyArgs.push(`--sun=${sunOverride.join(',')}`);
  const py = spawnSync('python3', pyArgs, { encoding: 'utf8' });
  if (py.status !== 0) { fail(`case ${ci}: oracle 崩溃: ${py.stderr.slice(0, 400)}`); continue; }
  const ref = JSON.parse(fs.readFileSync(tracePath, 'utf8'));

  for (let pi = 0; pi < cfg.rays.length; pi++) {
    const js = analyzePixel(cfg, cfg.rays[pi], sunUsed);
    const pyTr = ref.traces[pi];
    const tag = `case${ci} pix${pi}`;
    for (let c = 0; c < 3; c++) {
      checks++;
      if (!approx(js.rgb[c], pyTr.rgb[c], 1e-11))
        fail(`${tag} rgb[${c}] js=${js.rgb[c]} py=${pyTr.rgb[c]} d=${Math.abs(js.rgb[c] - pyTr.rgb[c])}`);
    }
    ok(js.segments.length === pyTr.segments.length,
      `${tag} 段数 js=${js.segments.length} py=${pyTr.segments.length}`);
    for (let si = 0; si < Math.min(js.segments.length, pyTr.segments.length); si++) {
      const a = js.segments[si];
      const b = pyTr.segments[si];
      ok(a.kind === b.kind, `${tag} seg${si} kind ${a.kind}!=${b.kind}`);
      ok(a.layer === b.layer, `${tag} seg${si} layer ${a.layer}!=${b.layer}`);
      for (const [k, av, bv] of [['t0', a.t0, b.t0], ['t1', a.t1, b.t1], ['length', a.length, b.length],
        ['tauLOSStart', a.tauLOSStart, b.tauLOSStart], ['tauLOSEnd', a.tauLOSEnd, b.tauLOSEnd]]) {
        checks++;
        if (!approx(av, bv, 1e-10)) fail(`${tag} seg${si} ${k} js=${av} py=${bv}`);
      }
      ok(a.nodes.length === b.nodes.length, `${tag} seg${si} 节点数`);
      for (let ni = 0; ni < Math.min(a.nodes.length, b.nodes.length); ni++) {
        const an = a.nodes[ni];
        const bn = b.nodes[ni];
        for (const [k, av, bv] of [['t', an.t, bn.t], ['tauLOS', an.tauLOS, bn.tauLOS],
          ['tauSun', an.tauSun, bn.tauSun], ['attenuation', an.attenuation, bn.attenuation]]) {
          checks++;
          if (!approx(av, bv, 1e-10)) fail(`${tag} seg${si} node${ni} ${k} js=${av} py=${bv} d=${Math.abs(av - bv)}`);
        }
        for (let c = 0; c < 3; c++) {
          checks++;
          if (!approx(an.contribution[c], bn.contribution[c], 1e-11))
            fail(`${tag} seg${si} node${ni} contrib[${c}] js=${an.contribution[c]} py=${bn.contribution[c]}`);
        }
        ok(an.blocked === bn.blocked, `${tag} seg${si} node${ni} blocked ${an.blocked}!=${bn.blocked}`);
      }
    }
  }
  if (ci % 4 === 0)
    console.log(`  case ${ci}/${N} ok (${cfg.width}x${cfg.height}, ${cfg.radii.length - 1} shells, sun=${sunUsed.map((x) => x.toFixed(2)).join(',')})`);
}

console.log(`\ncrosscheck: ${checks} checks, ${failures} failures`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
