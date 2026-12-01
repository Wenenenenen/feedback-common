// 生成“满额重复双层”压力场景：256×256 柱，架空步道与桥下通道投影到同一格，
// 周期性桥墩把两层在个别格上合并（验证不会因桥墩把两层一起堵死），
// 并加入若干斜坡让两层在边缘互相可达。
//
// 段数预算（上限 130000）：
//   普通柱 2 段，桥墩柱 1 段。total = 2*N*N - pierCount。

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const W = 256;
const H = 256;
const CEILING = 24;
const GROUND_TOP = 2;     // 地面层实心段 [0,2)
const WALK_LO = 10;       // 架空步道厚度 [10,12)
const WALK_HI = 12;
const PIER_STRIDE = 5;    // 桥墩间距（兼作段数预算的调节手段）
const RAMP_PERIOD = 64;   // 每 64 列一条踏步带（受 13 万段上限约束）

// 中央高台岛：主体顶面 16，外圈边框顶面 14，与步道顶 12 高差 2 = climb，
// 形成“步道矩形 ↔ 边框矩形 ↔ 岛心矩形”的真实跨矩形单位连边。
const ISLAND = { x0: 125, y0: 125, size: 6, rimTop: 14, coreTop: 16 };

function islandLevel(x, y) {
  const { x0, y0, size } = ISLAND;
  const onBorder = x === x0 || x === x0 + size - 1 || y === y0 || y === y0 + size - 1;
  return onBorder ? ISLAND.rimTop : ISLAND.coreTop;
}

function inIsland(x, y) {
  return x >= ISLAND.x0 && x < ISLAND.x0 + ISLAND.size &&
         y >= ISLAND.y0 && y < ISLAND.y0 + ISLAND.size;
}

function build() {
  const columns = [];
  let pierCount = 0;
  let rampCount = 0;
  let islandCount = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (inIsland(x, y)) {
        // 岛柱：地面段 + 高台段，段数与普通柱相同（2 段），不冲击预算
        const top = islandLevel(x, y);
        columns.push([[0, GROUND_TOP], [WALK_LO, top]]);
        islandCount++;
        continue;
      }
      const isPier = (x % PIER_STRIDE === 0) && (y % PIER_STRIDE === 0) && (x % RAMP_PERIOD !== 1);
      const band = x % RAMP_PERIOD === 1;
      if (isPier) {
        // 桥墩：[0,12) 一整根，只留步道顶面一个站位；桥下通道在该格被占，
        // 但四邻仍是双层——桥墩不可能把两层一起堵死。
        columns.push([[0, WALK_HI]]);
        pierCount++;
      } else if (band) {
        if (y % 2 === 0) {
          // 两踏步：2 → 6 → 10 → 12，每个顶面净高 >= 4、相邻高差 <= 2(climb)
          columns.push([[0, GROUND_TOP], [2, 6], [6, 10], [WALK_LO, WALK_HI]]);
        } else {
          // 单踏步（与邻行错开踏步位置，纵向仍可经普通列衔接）
          columns.push([[0, GROUND_TOP], [2, 6], [WALK_LO, WALK_HI]]);
        }
        rampCount++;
      } else {
        columns.push([[0, GROUND_TOP], [WALK_LO, WALK_HI]]);
      }
    }
  }
  const total = columns.reduce((n, c) => n + c.length, 0);
  const scene = {
    width: W,
    height: H,
    ceiling: CEILING,
    agent: { height: 4, climb: 2, radius: 2 },
    columns,
  };
  return { scene, pierCount, rampCount, islandCount, totalSegments: total };
}

const { scene, pierCount, rampCount, islandCount, totalSegments } = build();
const here = dirname(fileURLToPath(import.meta.url));
const outPath = join(here, '..', 'samples', 'walkmesh-full-256.json');
writeFileSync(outPath, JSON.stringify(scene));
console.log(JSON.stringify({
  outPath,
  width: scene.width,
  height: scene.height,
  pierCount,
  rampCount,
  islandCount,
  totalSegments,
  limit: 130000,
}, null, 2));
