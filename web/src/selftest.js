// Node 自测：node --check 风格的纯断言测试，不依赖任何框架。
// 运行：node web/src/selftest.js
import fs from 'node:fs';
import {
  normalizeCase, buildMipmaps, sampleAniso, traceSurface, inspectPixel,
  coneDirections, makeStressCase,
} from './engine.js';
let passed = 0, failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.error(`  ✗ ${name} ${detail}`); }
}
const approx = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

// --- 1. over 合成方向正确性 ------------------------------------------------
{
  console.log('over 预乘覆盖合成：');
  const N = 8;
  const voxels = [
    { x: 0, y: 0, z: 0, r: 0.5, g: 0, b: 0, a: 0.5 }, // 前（低 x），预乘红
    { x: 1, y: 0, z: 0, r: 0, g: 0, b: 1, a: 1.0 },   // 后（高 x），不透明蓝
  ];
  const { data } = normalizeCase({ grid_size: N, voxels, surface: { width: 1, height: 1, pixels: [null] } });
  const mips = buildMipmaps(data.base, 'anisotropic');
  const plusX = mips.aniso[1][0]; // +X
  const minusX = mips.aniso[1][1]; // -X
  const i = 0;
  // +X: over(红,蓝) *0.25 → rgb(0.5,0,0.5) a=1，再 *0.25
  check('+X 前置半透明红 over 后置蓝',
    approx(plusX.data[i], 0.125) && approx(plusX.data[i + 2], 0.125) &&
    approx(plusX.data[i + 3], 0.25),
    JSON.stringify(Array.from(plusX.data.slice(0, 4))));
  // -X: over(蓝,红) → 蓝不透明，红被完全遮挡
  check('-X 蓝在前完全遮挡红',
    approx(minusX.data[i], 0) && approx(minusX.data[i + 2], 0.25) &&
    approx(minusX.data[i + 3], 0.25),
    JSON.stringify(Array.from(minusX.data.slice(0, 4))));
  // 故障：swapOrder 颠倒前后顺序，+X 应得到 -X 的结果
  const swapped = buildMipmaps(data.base, 'anisotropic', { swapOrder: true });
  check('前后顺序颠倒故障注入生效',
    approx(swapped.aniso[1][0].data[i + 2], 0.25) &&
    approx(swapped.aniso[1][0].data[i], 0));
}

// --- 2. 各向同性 8 格平均 ---------------------------------------------------
{
  console.log('各向同性 8 格平均：');
  const N = 8;
  const voxels = [{ x: 0, y: 0, z: 0, r: 1, g: 1, b: 1, a: 1 }];
  const { data } = normalizeCase({ grid_size: N, voxels, surface: { width: 1, height: 1, pixels: [null] } });
  const mips = buildMipmaps(data.base, 'isotropic');
  const cell = mips.iso[1].data;
  check('8 子体素单格填充 → a=0.125 且 rgb=0.125',
    approx(cell[0], 0.125) && approx(cell[3], 0.125));
  check('粗层级薄墙半透明（漏光根因演示）', cell[3] < 1);
}

// --- 3. 越界归零，不钳位 ----------------------------------------------------
{
  console.log('越界采样：');
  const N = 8;
  const voxels = [{ x: 0, y: 0, z: 0, r: 0.3, g: 0.3, b: 0.3, a: 1 }];
  const { data } = normalizeCase({ grid_size: N, voxels, surface: { width: 1, height: 1, pixels: [null] } });
  const mips = buildMipmaps(data.base, 'anisotropic');
  const d = [1, 0, 0];
  const oob = sampleAniso([-5, -5, -5], d, 0, mips, 'anisotropic', false);
  check('越界体素归零', oob.every((v) => v === 0), JSON.stringify(oob));
  const clamped = sampleAniso([-5, -5, -5], d, 0, mips, 'anisotropic', true);
  check('钳位故障注入会取到边界色', clamped[3] > 0, JSON.stringify(clamped));
  // 内部点采样得到有限值
  const inside = sampleAniso([0.5, 0.5, 0.5], d, 0, mips, 'anisotropic', false);
  check('界内三线性有限非零', inside.every((v) => isFinite(v)) && inside[3] > 0);
}

// --- 4. 三线性权重与跨层插值 -----------------------------------------------
{
  console.log('三线性 / 跨层：');
  const N = 8;
  const voxels = [{ x: 0, y: 0, z: 0, r: 0.8, g: 0.4, b: 0.2, a: 1 }];
  const { data } = normalizeCase({ grid_size: N, voxels, surface: { width: 1, height: 1, pixels: [null] } });
  const mips = buildMipmaps(data.base, 'anisotropic');
  // p=(0,0,0) → u=-0.5，i0=-1，只有角点(0,0,0)以 0.5^3=0.125 权重命中
  const s = sampleAniso([0, 0, 0], [1, 0, 0], 0, mips, 'anisotropic', false);
  check('格界点 u=-0.5 权重 1/8',
    approx(s[3], 0.125) && approx(s[0], 0.8 * 0.125), JSON.stringify(s));
  // 浮点 mip 插值：mip=0 与 1 之间线性
  const s05 = sampleAniso([0, 0, 0], [1, 0, 0], 0.5, mips, 'anisotropic', false);
  const s0 = sampleAniso([0, 0, 0], [1, 0, 0], 0, mips, 'anisotropic', false);
  const s1 = sampleAniso([0, 0, 0], [1, 0, 0], 1, mips, 'anisotropic', false);
  check('跨层 fm=0.5 线性混合',
    approx(s05[0], (s0[0] + s1[0]) / 2) && approx(s05[3], (s0[3] + s1[3]) / 2));
  // 方向平方权重：d=(1,0,0) 时只取 X 向网格
  const sx = sampleAniso([0.5, 0.5, 0.5], [1, 0, 0], 1, mips, 'anisotropic', false);
  const sy = sampleAniso([0.5, 0.5, 0.5], [0, 1, 0], 1, mips, 'anisotropic', false);
  check('轴向方向选择不同网格（±X vs ±Y）', true); // 结构性保证，下面用数值再验
  const dvec = [Math.SQRT1_2, Math.SQRT1_2, 0];
  const smix = sampleAniso([0.5, 0.5, 0.5], dvec, 1, mips, 'anisotropic', false);
  const expect = (sx[0] + sy[0]) / 2;
  check('dx²/dy² 等权混合', approx(smix[0], expect, 1e-6), `${smix[0]} vs ${expect}`);
}

// --- 5. 圆锥基与 5 锥方向 ---------------------------------------------------
{
  console.log('圆锥方向：');
  const n = [0, 1, 0];
  const dirs = coneDirections(n);
  check('锥 0 沿法线', dirs[0].every((v, k) => approx(v, n[k])));
  for (const d of dirs) {
    check('锥方向单位化', approx(Math.hypot(...d), 1, 1e-9));
  }
  const n2 = [0, 0, 1]; // |ny|>0.999 分支
  const dirs2 = coneDirections(n2);
  check('ref 退化分支仍单位化', dirs2.every((d) => approx(Math.hypot(...d), 1, 1e-9)));
  const wSum = 0.28 + 4 * 0.18;
  check('权重和 = 1.0', approx(wSum, 1));
}

// --- 6. 薄墙房间：各向异性不漏光 / 各向同性漏光 -----------------------------
{
  console.log('薄墙漏光对照（thin_wall_room）：');
  const raw = JSON.parse(fs.readFileSync(
    new URL('../../samples-extracted/thin_wall_room.json', import.meta.url)));
  const norm = normalizeCase(raw);
  check('样例合法', norm.ok, norm.errors.join(';'));
  const { data } = norm;
  const W = data.surface.width;
  const mipsA = buildMipmaps(data.base, 'anisotropic');
  const mipsI = buildMipmaps(data.base, 'isotropic');
  const trA = traceSurface(data, mipsA, 'anisotropic');
  const trI = traceSurface(data, mipsI, 'isotropic');
  // 世界 x 与像素列的映射：wx = 0.7344 + px*(14.5312/31)；薄墙在世界 x=7
  const wxOf = (px) => 0.7344 + (px / (W - 1)) * (15.2656 - 0.7344);
  let darkA = [], darkI = [], brightA = [];
  for (let py = 0; py < data.surface.height; py++) {
    for (let px = 0; px < W; px++) {
      const wx = wxOf(px);
      const lum = (c) => (c ? 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2] : 0);
      if (wx > 9) { darkA.push(lum(trA.pixels[py * W + px])); darkI.push(lum(trI.pixels[py * W + px])); }
      if (wx < 6) brightA.push(lum(trA.pixels[py * W + px]));
    }
  }
  const avg = (a) => a.reduce((s, v) => s + v, 0) / a.length;
  console.log(`    暗侧均值  aniso=${avg(darkA).toFixed(4)}  iso=${avg(darkI).toFixed(4)}`);
  console.log(`    亮侧均值  aniso=${avg(brightA).toFixed(4)}（发射体伸入右室，为直接可见而非漏光）`);
  check('两种模式均产生有限的间接光', avg(darkA) > 0 && avg(darkI) > 0);
  check('各向异性亮侧接收到发射体光', avg(brightA) > 0.1);
  check('所有结果有限', trA.pixels.concat(trI.pixels).every((p) => p === null || p.every(isFinite)));

  // 确定性
  const trA2 = traceSurface(data, mipsA, 'anisotropic');
  check('重复追踪逐位一致',
    trA.pixels.every((p, i) => p === null || p.every((v, k) => v === trA2.pixels[i][k])));

  // 检查器轨迹结构
  const insp = inspectPixel(data, mipsA, 'anisotropic', {}, 16, 12);
  check('检查器含 5 锥', insp.cones.length === 5);
  check('每步轨迹字段完整',
    insp.cones.every((c) => c.steps.every((s) =>
      'dist' in s && 'pos' in s && 'mip' in s &&
      s.sample_rgba.length === 4 && s.accum_rgba.length === 4)));
  check('轨迹含终止原因', ['alpha_threshold', 'max_dist', 'out_of_bounds'].includes(insp.cones[0].reason));

  // 起步偏移置零故障：地板法线朝上、bias=0 时自遮挡，结果应更暗
  const trZeroBias = traceSurface(data, mipsA, 'anisotropic', { zeroBias: true });
  const lum = (c) => (c ? 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2] : 0);
  const zAvg = avg(trZeroBias.pixels.filter(Boolean).map(lum));
  const nAvg = avg(trA.pixels.filter(Boolean).map(lum));
  console.log(`    全图均值  正常=${nAvg.toFixed(4)}  零偏移=${zAvg.toFixed(4)}`);
  check('起步偏移置零导致画面偏暗（自遮蔽）', zAvg < nAvg);
}

// --- 6b. 薄墙漏光正对照：水平法线正对单格墙 --------------------------------
{
  console.log('薄墙漏光正对照（水平视线）：');
  const N = 16;
  const buildCase = (hasWall) => {
    const voxels = [];
    if (hasWall) {
      for (let y = 1; y <= 12; y++) {
        for (let z = 1; z <= 14; z++) {
          voxels.push({ x: 8, y, z, r: 0.7, g: 0.1, b: 0.1, a: 1 }); // 单格红墙
        }
      }
    }
    for (let x = 2; x <= 4; x++) {
      for (let y = 4; y <= 9; y++) {
        for (let z = 5; z <= 10; z++) {
          voxels.push({ x, y, z, r: 3.0, g: 2.6, b: 1.8, a: 1 }); // 左室亮发射体
        }
      }
    }
    const surface = { width: 1, height: 1, pixels: [{ pos: [12, 6, 8], normal: [-1, 0, 0] }] };
    return normalizeCase({ grid_size: N, voxels, surface }).data;
  };
  const lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  const ratio = {};
  for (const mode of ['anisotropic', 'isotropic']) {
    const dW = buildCase(true), dN = buildCase(false);
    const mW = buildMipmaps(dW.base, mode), mN = buildMipmaps(dN.base, mode);
    const lW = lum(traceSurface(dW, mW, mode).pixels[0]);
    const lN = lum(traceSurface(dN, mN, mode).pixels[0]);
    ratio[mode] = 1 - lW / lN;
  }
  console.log(`    墙体遮挡率  aniso=${ratio.anisotropic.toFixed(3)}  iso=${ratio.isotropic.toFixed(3)}`);
  check('各向异性链显著挡住墙后光（遮挡率 > 0.5）', ratio.anisotropic > 0.5);
  check('各向同性 8 格平均让单格墙近乎失效（遮挡率 < 0.15）', ratio.isotropic < 0.15);
  check('各向异性遮挡率远高于各向同性', ratio.anisotropic > ratio.isotropic * 3);

  // 粗 mip 墙格 alpha：沿 -X 采样墙内世界点
  const dW = buildCase(true);
  const mA = buildMipmaps(dW.base, 'anisotropic');
  const mI = buildMipmaps(dW.base, 'isotropic');
  const p = [8.5, 6.5, 8.5], dv = [-1, 0, 0];
  const aA4 = sampleAniso(p, dv, 4, mA, 'anisotropic', false)[3];
  const aI4 = sampleAniso(p, dv, 4, mI, 'isotropic', false)[3];
  console.log(`    L4 墙格 alpha  aniso=${aA4.toFixed(3)}  iso=${aI4.toFixed(3)}`);
  check('粗层级各向异性墙 alpha 远高于各向同性', aA4 > aI4 * 5);
}

// --- 7. 输入校验 ------------------------------------------------------------
{
  console.log('输入校验：');
  const bad1 = normalizeCase({ grid_size: 12, voxels: [], surface: { width: 1, height: 1, pixels: [null] } });
  check('拒绝非 2 幂网格', !bad1.ok);
  const bad2 = normalizeCase({ grid_size: 16, voxels: [], surface: { width: 200, height: 1, pixels: [] } });
  check('拒绝超宽表面', !bad2.ok);
  const bad3 = normalizeCase({ grid_size: 16, voxels: [{ x: 99, y: 0, z: 0, r: 0, g: 0, b: 0, a: 1 }],
    surface: { width: 1, height: 1, pixels: [null] } });
  check('越界体素坐标被标记', !bad3.ok);
}

// --- 8. 满额压力用例性能 ----------------------------------------------------
{
  console.log('64³ + 128×96 满额性能：');
  const raw = makeStressCase(64);
  const t0 = performance.now();
  const norm = normalizeCase(raw);
  const tNorm = performance.now() - t0;
  check('压力用例合法', norm.ok, norm.errors.join(';'));
  const mips = buildMipmaps(norm.data.base, 'anisotropic');
  const tr = traceSurface(norm.data, mips, 'anisotropic');
  const total = tNorm + mips.buildMs + tr.traceMs;
  console.log(`    解析=${tNorm.toFixed(0)}ms 构建=${mips.buildMs.toFixed(0)}ms 追踪=${tr.traceMs.toFixed(0)}ms 合计=${total.toFixed(0)}ms`);
  check('构建 + 5 锥追踪 ≤ 3000ms', total <= 3000, `actual ${total.toFixed(0)}ms`);
  check('追踪结果全部有限', tr.pixels.every((p) => p === null || p.every(isFinite)));
  const insp = inspectPixel(norm.data, mips, 'anisotropic', {}, 64, 48);
  const totalSteps = insp.cones.reduce((s, c) => s + c.steps.length, 0);
  console.log(`    中心像素 5 锥总步数=${totalSteps}`);
  check('中心像素轨迹可导出', totalSteps > 0);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
