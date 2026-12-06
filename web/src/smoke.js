// 浏览器端冒烟测试：覆盖引擎最容易写错的约定（无需文件系统）
import {
  normalizeCase, buildMipmaps, sampleAniso, coneDirections, traceSurface,
} from './engine.js';

function case16(voxels, surface = [{ pos: [8, 8, 8], normal: [0, 1, 0] }]) {
  return normalizeCase({
    grid_size: 16, voxels,
    surface: { width: 1, height: 1, pixels: surface },
  }).data;
}

export function runSmokeTests() {
  const checks = [];
  const t = (name, ok, detail = '') => checks.push({ name, ok, detail });

  // 1. over 方向：-X 时蓝（高 x 侧）在前，完全遮挡红
  {
    const d = case16([
      { x: 0, y: 0, z: 0, r: 0.5, g: 0, b: 0, a: 0.5 },
      { x: 1, y: 0, z: 0, r: 0, g: 0, b: 1, a: 1 },
    ]);
    const m = buildMipmaps(d.base, 'anisotropic');
    const minusX = m.aniso[1][1].data;
    t('over 合成方向（-X 蓝遮红）', minusX[0] === 0 && minusX[2] === 0.25,
      `r=${minusX[0]}, b=${minusX[2]}`);
  }

  // 2. 越界归零
  {
    const d = case16([{ x: 0, y: 0, z: 0, r: 0.3, g: 0.3, b: 0.3, a: 1 }]);
    const m = buildMipmaps(d.base, 'anisotropic');
    const s = sampleAniso([-9, -9, -9], [1, 0, 0], 0, m, 'anisotropic', false);
    t('越界采样归零不钳位', s.every((v) => v === 0), JSON.stringify(s));
  }

  // 3. 跨层插值不再被共享缓冲覆盖（fm=0.5 恰为两层均值）
  {
    const d = case16([{ x: 0, y: 0, z: 0, r: 0.8, g: 0.4, b: 0.2, a: 1 }]);
    const m = buildMipmaps(d.base, 'anisotropic');
    const p = [0, 0, 0], dv = [1, 0, 0];
    const s0 = sampleAniso(p, dv, 0, m, 'anisotropic', false);
    const s1 = sampleAniso(p, dv, 1, m, 'anisotropic', false);
    const sh = sampleAniso(p, dv, 0.5, m, 'anisotropic', false);
    t('跨层 fm=0.5 线性混合',
      Math.abs(sh[0] - (s0[0] + s1[0]) / 2) < 1e-9 &&
      Math.abs(sh[3] - (s0[3] + s1[3]) / 2) < 1e-9);
  }

  // 4. 5 锥方向单位化、权重和
  {
    const dirs = coneDirections([0, 1, 0]);
    const unit = dirs.every((d) => Math.abs(Math.hypot(...d) - 1) < 1e-9);
    t('5 锥方向均为单位向量', unit);
    t('锥 0 沿法线', dirs[0].every((v, k) => Math.abs(v - [0, 1, 0][k]) < 1e-12));
  }

  // 5. 单格墙遮挡率：各向异性 ≫ 各向同性
  {
    const mk = (wall) => {
      const voxels = [];
      if (wall) for (let y = 1; y <= 12; y++) for (let z = 1; z <= 14; z++)
        voxels.push({ x: 8, y, z, r: 0.7, g: 0.1, b: 0.1, a: 1 });
      for (let x = 2; x <= 4; x++) for (let y = 4; y <= 9; y++) for (let z = 5; z <= 10; z++)
        voxels.push({ x, y, z, r: 3, g: 2.6, b: 1.8, a: 1 });
      return case16(voxels, [{ pos: [12, 6, 8], normal: [-1, 0, 0] }]);
    };
    const lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    const occ = {};
    for (const mode of ['anisotropic', 'isotropic']) {
      const dW = mk(true), dN = mk(false);
      const lW = lum(traceSurface(dW, buildMipmaps(dW.base, mode), mode).pixels[0]);
      const lN = lum(traceSurface(dN, buildMipmaps(dN.base, mode), mode).pixels[0]);
      occ[mode] = 1 - lW / lN;
    }
    t('薄墙遮挡率 aniso > 3× iso',
      occ.anisotropic > occ.isotropic * 3,
      `aniso=${occ.anisotropic.toFixed(3)} iso=${occ.isotropic.toFixed(3)}`);
  }

  // 6. 起步偏移置零 → 自遮蔽更暗（贴墙点法线指向墙，bias=0 时起点在墙内被遮挡）
  {
    const lum2 = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    const voxels = [];
    for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++)
      voxels.push({ x: 7, y, z, r: 0.5, g: 0.5, b: 0.5, a: 1 });
    for (let y = 4; y <= 11; y++) for (let z = 4; z <= 11; z++)
      voxels.push({ x: 1, y, z, r: 3, g: 2.6, b: 1.8, a: 1 });
    const d = case16(voxels, [{ pos: [7.5, 8, 8], normal: [-1, 0, 0] }]);
    const m = buildMipmaps(d.base, 'anisotropic');
    const n = traceSurface(d, m, 'anisotropic').pixels[0];
    const z = traceSurface(d, m, 'anisotropic', { zeroBias: true }).pixels[0];
    t('零起步偏移自遮蔽更暗', lum2(z) < lum2(n), `${lum2(z)} < ${lum2(n)}`);
  }

  return checks;
}
