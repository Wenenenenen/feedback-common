// tests/test-core.mjs —— 核心逻辑回归（零依赖，Node >= 20）
// 运行: node tests/test-core.mjs   （或 npm test）
// 覆盖：包内样例黄金值（1e-7 验收限，内部按 1e-12 对齐预言机）、
//       任务约定的五组刁钻几何/阴影/积分锚点、分段与两程光厚结构、
//       太阳方向归一化与切换、输入校验、导出结构、160×96 满规模性能。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeRGB, analyzePixel, renderImage, validateConfig, buildExportJSON,
  GAUSS_NODES, GAUSS_WEIGHTS,
} from '../src/core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));

let failures = 0;
let checks = 0;
function ok(cond, msg) {
  checks++;
  if (!cond) { failures++; console.error('  ✗ FAIL:', msg); }
}
function approx(a, b, eps = 1e-12) { return typeof a === 'number' && Math.abs(a - b) <= eps; }
function section(name) { console.log(`\n— ${name}`); }

const cfg = load('samples/shell-scatter.json');
const golden = load('tests/expected-sample.json');

// ============================================================ 1. 黄金样例
section('1. 包内样例黄金数值');
const result = computeRGB(cfg);
ok(result.width === 3 && result.height === 2, '导出尺寸 3×2');
ok(result.rgb.length === 6 && result.rgb.every((p) => Array.isArray(p) && p.length === 3), 'rgb 为 6 个三元组（逐行行优先）');
let maxDiff = 0;
for (let i = 0; i < 6; i++) for (let c = 0; c < 3; c++)
  maxDiff = Math.max(maxDiff, Math.abs(result.rgb[i][c] - golden.rgb[i][c]));
ok(maxDiff < 1e-12, `样例 RGB 与独立 Python 预言机最大差 ${maxDiff.toExponential(2)}（验收限 1e-7）`);
ok(result.rgb[2].every((x) => x === 0), '像素 #2（射线 impact 3.5 > 外壳 3，不穿大气）全黑');
ok(result.rgb[3][2] > result.rgb[3][0], '夜侧阴影邻接像素 #3 以蓝色外层壳贡献为主（B>R）');

// ============================================================ 2. 刁钻锚点（任务验收要点）
section('2. 约定刁钻用例（含公开期望数值）');

// 2a. 大气内起步 / 行星截断 / 掠切不挡（radii=[1,3]，单壳 σ=0 源红=1，sun=+Y）
const geo = (ray, sun = [0, 1, 0], layers = [[0, 1, 0, 0]], radii = [1, 3]) =>
  analyzePixel({ width: 1, height: 1, radii, layers, sun, rays: [ray] }, ray, sun);

const tTangent = geo([[-3, 1, 0], [1, 0, 0]]);
ok(approx(tTangent.rgb[0], 2 * Math.sqrt(8), 1e-10),
  `掠切行星（零弦长）不截断，红值=2√8=${(2 * Math.sqrt(8)).toFixed(10)}，实得 ${tTangent.rgb[0].toFixed(10)}`);
ok(!tTangent.occludedByPlanet, '掠切射线 occludedByPlanet=false');

const tHead = geo([[-3, 0, 0], [1, 0, 0]]);
ok(tHead.occludedByPlanet && approx(tHead.tEnd, 2, 1e-12), '正对行星在 x=-1（t=2）截断');
ok(approx(tHead.rgb[0], 2, 1e-12), `截断前可见长度 2，红值=2（实得 ${tHead.rgb[0]}）`);

const tInside = geo([[1.5, 0, 0], [1, 0, 0]]);
ok(approx(tInside.rgb[0], 1.5, 1e-12) && approx(tInside.tEnd, 1.5, 1e-12),
  `起点在大气内（r=1.5）从 t=0 累加，红值=1.5（实得 ${tInside.rgb[0]}）`);

// 2b. 阴影切段 + 阴影段跳过散射但累计视线消光（radii=[1,3]，sun=+Z，射线 (-3,0,-1.5)+X）
const shadowRay = [[-3, 0, -1.5], [1, 0, 0]];
const tSh0 = geo(shadowRay, [0, 0, 1], [[0, 1, 0, 0]]);
const shSegs = tSh0.segments.filter((s) => s.kind === 'shadow');
ok(shSegs.length === 1, `恰有 1 个阴影段（实得 ${shSegs.length}）`);
ok(approx(shSegs[0].t0, 2, 1e-10) && approx(shSegs[0].t1, 4, 1e-10),
  `阴影段在 x=±1 处切开：t∈[2,4]（实得 [${shSegs[0]?.t0}, ${shSegs[0]?.t1}]）`);
ok(approx(tSh0.rgb[0], 3.1961524227, 1e-9),
  `σ=0 时两侧亮段总长 2(√6.75−1)，红值=3.1961524227（实得 ${tSh0.rgb[0].toFixed(10)}）`);
ok(shSegs[0].rgb.every((x) => x === 0), '阴影段散射贡献严格为 0');

const tSh1 = geo(shadowRay, [0, 0, 1], [[1, 1, 0, 0]]);
const sh1 = tSh1.segments.find((s) => s.kind === 'shadow');
ok(approx(sh1.tauLOSEnd, Math.sqrt(6.75) + 1, 1e-12),
  `σ=1 时出影处累计视线 τ=√6.75+1=${(Math.sqrt(6.75) + 1).toFixed(10)}（实得 ${sh1.tauLOSEnd.toFixed(10)}，未扣阴影段）`);
const afterShadow = tSh1.segments.find((s) => s.kind === 'lit' && s.t0 >= 4 - 1e-9);
ok(afterShadow && afterShadow.nodes.every((n) => n.tauLOS > sh1.tauLOSEnd),
  '出影后亮节点的 τ视 在阴影段累计值之上继续增加');

// 2c. 两层分别消光、两程光厚分别算（radii=[1,2,3]；L0 σ=1 纯红源；L1 σ=2 纯绿源；O=(1.5,0,0)+X；sun=+X）
const c3 = { width: 1, height: 1, radii: [1, 2, 3], layers: [[1, 1, 0, 0], [2, 0, 1, 0]], sun: [1, 0, 0], rays: [[[1.5, 0, 0], [1, 0, 0]]] };
const t3 = analyzePixel(c3, c3.rays[0], [1, 0, 0]);
ok(approx(t3.rgb[0], 0.0410424993, 1e-9) && approx(t3.rgb[1], 0.0820849986, 1e-9) && t3.rgb[2] === 0,
  `两程分别累计的双层结果 RGB=(0.0410424993, 0.0820849986, 0)（实得 (${t3.rgb.map((x) => x.toFixed(10)).join(', ')})）`);
const sums = t3.segments.flatMap((s) => s.nodes.map((n) => n.tauLOS + n.tauSun));
ok(sums.length === 8 && sums.every((v) => approx(v, 2.5, 1e-10)),
  '每个采样点 τ视+τ日=2.5（两项随位置反向变化，和恒定）');
const nL0 = t3.segments.find((s) => s.layer === 0).nodes[0];
ok(nL0.tauLOS < nL0.tauSun, `L0 首节点 τ视=${nL0.tauLOS.toFixed(4)}（起点就在壳内）< τ日=${nL0.tauSun.toFixed(4)}（穿两壳到壳外）`);

// 2d. 四点积分锚点（radii=[1,2] 单壳 σ=1 纯红；O=(-3,0,0)+X；sun=-X）
const c4 = { width: 1, height: 1, radii: [1, 2], layers: [[1, 1, 0, 0]], sun: [-1, 0, 0], rays: [[[-3, 0, 0], [1, 0, 0]]] };
const t4a = analyzePixel(c4, c4.rays[0], [-1, 0, 0]);
ok(approx(t4a.rgb[0], 0.4323323041, 1e-9), `sun=-X 四点积分红值=0.4323323041（实得 ${t4a.rgb[0].toFixed(10)}）`);
const lit4 = t4a.segments.find((s) => s.kind === 'lit');
ok(approx(lit4.nodes[0].tauLOS, 0.06943184420297377, 1e-12) &&
   approx(lit4.nodes[0].tauSun, 0.06943184420297377, 1e-12),
  '首高斯点两程 τ 均等于到 x=-2 壳界的距离 0.0694318442');
const t4b = analyzePixel(c4, c4.rays[0], [1, 0, 0]);
ok(t4b.rgb.every((x) => x === 0) && t4b.segments.filter((s) => s.layer >= 0).every((s) => s.kind === 'shadow'),
  '太阳反转为 +X 后有效段全在行星本影，红值=0');

// ============================================================ 3. 样例分段/阴影结构
section('3. 包内样例分段结构');
const tr3 = analyzePixel(cfg, cfg.rays[3], cfg.sun);
const shadow3 = tr3.segments.filter((s) => s.kind === 'shadow');
ok(shadow3.length === 1 && approx(shadow3[0].t0, 3) && approx(shadow3[0].t1, 5) && approx(shadow3[0].length, 2),
  `像素 #3 唯一阴影段 t∈[3,5] 长 2（实得 ${shadow3[0]?.t0},${shadow3[0]?.t1}）`);
ok(shadow3[0].nodes.every((n) => n.blocked), '阴影段 4 个节点太阳程均被行星遮挡');
const farLit3 = tr3.segments.find((s) => s.kind === 'lit' && s.t0 > 5);
ok(farLit3 && farLit3.nodes[0].tauLOS > 1.0, '阴影段之后亮节点 τ视 已累计阴影段消光');
for (const s of tr3.segments.filter((s) => s.kind === 'lit' && s.layer >= 0)) {
  ok(s.nodes.every((n) => !n.blocked), `亮段 [${s.t0.toFixed(3)},${s.t1.toFixed(3)}] 节点太阳程通畅`);
  ok(s.rgb.some((x) => x > 0), '亮段有正贡献');
}
const tr0 = analyzePixel(cfg, cfg.rays[0], cfg.sun);
ok(tr0.occludedByPlanet && approx(tr0.tEnd, 3), '像素 #0 被行星在 t=3 截断');
ok(tr0.segments.every((s) => s.t1 <= 3 + 1e-9), '像素 #0 所有段止于行星表面');
const segAt1 = tr0.segments.find((s) => approx(s.t0, 1, 1e-9));
ok(segAt1 && approx(segAt1.nodes.reduce((a, n) => a + n.weightMapped, 0), segAt1.length, 1e-12),
  '映射高斯权重之和 = 段长');
ok(GAUSS_NODES.length === 4 && approx(GAUSS_WEIGHTS.reduce((a, b) => a + b, 0), 2), '约定四点节点/权重完整且权重和为 2');
const n0 = segAt1.nodes[0];
ok(approx(n0.tauLOS, n0.tauLOSByLayer.reduce((a, b) => a + b, 0), 1e-14), 'τ视=各层之和');
ok(approx(n0.tauSun, n0.tauSunByLayer.reduce((a, b) => a + b, 0), 1e-14), 'τ日=各层之和');

// 昼侧镜像射线：圆柱穿越不改变状态，同层亮段合并为 3 个壳段
const trDay = analyzePixel(cfg, [[-4, 0, 1.5], [1, 0, 0]], [0, 0, 1]);
const dayShell = trDay.segments.filter((s) => s.layer >= 0);
ok(dayShell.length === 3, `昼侧圆柱穿越后壳段合并为 3 段（实得 ${dayShell.length}）`);
const midL0 = dayShell.find((s) => s.layer === 0);
ok(midL0 && approx(midL0.t0, 2.677124344467705, 1e-9) && approx(midL0.t1, 5.322875655532295, 1e-9) && midL0.kind === 'lit',
  '昼侧中间 L0 合并段为 [R2 近交, R2 远交]');
ok(trDay.segments.every((s) => s.kind !== 'shadow'), '昼侧射线无阴影段');

// ============================================================ 4. 太阳方向
section('4. 太阳方向编辑与归一化');
const sunZN = computeRGB(cfg, [0, 0, 5]);
const sunZ = computeRGB(cfg, [0, 0, 1]);
let dSun = 0;
for (let i = 0; i < 6; i++) for (let c = 0; c < 3; c++)
  dSun = Math.max(dSun, Math.abs(sunZN.rgb[i][c] - sunZ.rgb[i][c]));
ok(dSun < 1e-15, `非单位太阳方向归一化后结果一致（最大差 ${dSun}）`);
const sunX = computeRGB(cfg, [1, 0, 0]);
let changed = false;
for (let i = 0; i < 6; i++) for (let c = 0; c < 3; c++)
  if (Math.abs(sunX.rgb[i][c] - sunZ.rgb[i][c]) > 1e-6) changed = true;
ok(changed, '太阳转到 +X 后整图数值改变');
const tr0SunX = analyzePixel(cfg, cfg.rays[0], [1, 0, 0]);
ok(tr0SunX.segments.filter((s) => s.layer >= 0).every((s) => s.kind === 'shadow') && tr0SunX.rgb.every((x) => x === 0),
  '太阳 +X 时像素 #0 全部壳段落本影、导出全 0');
const trMirror = analyzePixel(cfg, [[-4, 0, 1.5], [1, 0, 0]], [0, 0, -1]);
const mSh = trMirror.segments.filter((s) => s.kind === 'shadow');
ok(mSh.length === 1 && approx(mSh[0].t0, 3) && approx(mSh[0].t1, 5), '太阳 -Z 时 z=+1.5 镜像射线出现 [3,5] 阴影段');

// ============================================================ 5. 校验与导出
section('5. 输入校验与导出结构');
ok(validateConfig(cfg).ok, '包内样例通过校验');
ok(!validateConfig({ ...cfg, width: 161 }).ok, 'width=161 拒绝（上限 160）');
ok(!validateConfig({ ...cfg, height: 97 }).ok, 'height=97 拒绝（上限 96）');
ok(!validateConfig({ ...cfg, radii: [1, 2, 2], layers: [[0, 1, 0, 0], [0, 1, 0, 0]] }).ok, 'radii 非严格递增拒绝');
ok(!validateConfig({ ...cfg, rays: cfg.rays.slice(0, 5) }).ok, 'rays 数量与 W*H 不符拒绝');
ok(!validateConfig({ ...cfg, sun: [0, 0, 0] }).ok, '零太阳方向拒绝');
ok(!validateConfig({ ...cfg, layers: cfg.layers.map((l) => [l[0], -1, l[2], l[3]]) }).ok, '负源项拒绝');
let threw = false;
try { renderImage({ ...cfg, width: 161 }); } catch { threw = true; }
ok(threw, 'renderImage 对非法配置抛错');
const exported = JSON.parse(buildExportJSON(result));
ok(Object.keys(exported).join(',') === 'width,height,rgb', '导出恰含 width/height/rgb 三键');
ok(exported.rgb[0].length === 3 && typeof exported.rgb[0][0] === 'number', 'rgb 元素为数值三元组');

// ============================================================ 6. 满规模 160×96
section('6. 160×96 满规模与空射线');
function seeded(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
const rnd = seeded(42);
const W = 160, H = 96;
const radiiBig = [1];
for (let i = 0; i < 8; i++) radiiBig.push(radiiBig.at(-1) + 0.8 + rnd() * 0.6);
const layersBig = radiiBig.slice(1).map(() => [0.1 + rnd() * 0.5, rnd() * 0.2, rnd() * 0.2, rnd() * 0.2]);
const raysBig = [];
for (let i = 0; i < W * H; i++) {
  const d = [rnd() - 0.5, rnd() - 0.5, rnd() - 0.5];
  const n = Math.hypot(...d);
  d.forEach((x, k) => { d[k] = x / n; });
  const o = [d[0] * -6 - rnd() * 2, (rnd() - 0.5) * 12, (rnd() - 0.5) * 12];
  raysBig.push([o, d]);
}
const big = { width: W, height: H, radii: radiiBig, layers: layersBig, sun: [0.3, 0.2, 1], rays: raysBig };
const t0 = performance.now();
const bigRes = computeRGB(big);
const ms = performance.now() - t0;
ok(bigRes.rgb.length === W * H, `160×96 输出 ${W * H} 个三元组（逐行顺序）`);
ok(ms < 8000, `满规模 8 壳同步渲染 ${ms.toFixed(0)}ms < 8000ms`);
console.log(`  （满规模渲染 ${ms.toFixed(0)} ms）`);

// 扩充场景：预置样例射线 + 大量“背景空射线”（原点远离、方向背离大气），未进入大气必须全零且总数不变
const emptyRay = [[0, 0, 60], [0, 0, 1]]; // 沿 +Z 远离，永不返回
const paddedRays = [...cfg.rays, ...Array.from({ length: W * H - cfg.rays.length }, () => emptyRay)];
const padded = { ...cfg, width: W, height: H, rays: paddedRays };
const padRes = computeRGB(padded);
ok(padRes.rgb.length === W * H, '扩充到 160×96 后像素总数保持 15360');
ok(padRes.rgb.slice(cfg.rays.length).every((p) => p.every((x) => x === 0)), '重复背景空射线输出全零');
for (let i = 0; i < cfg.rays.length; i++)
  ok(approx(padRes.rgb[i][0], result.rgb[i][0], 1e-15), `扩充后前 6 条预置射线顺序与数值不变 (#${i})`);

console.log(`\ntest-core: ${checks} checks, ${failures} failures`);
process.exit(failures ? 1 : 0);
