import fs from 'node:fs';
import path from 'node:path';

// 每格原始密度图：64 × 64 灰度字节（4096 字节）。
// 接触印样缩图：16 × 16 灰度字节（256 字节/格），64 格共 16384 字节。
const MAX = 64;
const SIDE = 64;
const THUMB = 16;
const BLOCK = SIDE / THUMB; // 4
const THUMB_BYTES = THUMB * THUMB;
const HEADER_BYTES = MAX * 2; // 每格：方向码 1 字节 + 划痕起始列 1 字节

fs.rmSync('dist', { recursive: true, force: true });
fs.mkdirSync('dist/data', { recursive: true });
for (const f of ['index.html', 'app.js']) fs.copyFileSync(path.join('src', f), path.join('dist', f));

const orientation = (i) => (i - 1) % 4;
// 划痕对齐到 4 像素块，缩图上一格对应一整列，缩图与原格的划痕列严格对应。
// 每四格共用同一划痕列、只改方向，让邻格看起来足够相似；划痕避开四角方向标。
const scratchX = (i) => 8 + (Math.floor((i - 1) / 4) % 10) * BLOCK;

function density(i, x, y) {
  // 基础密度：横向渐变，相邻格只差一点点，刻意让邻格看起来相似。
  let v = 110 + y + (i % 50);
  const sx = scratchX(i);
  if (x >= sx && x < sx + BLOCK) v = 18; // 划痕：4 像素宽的暗竖线
  const o = orientation(i);
  // 方向角标：8 × 8 的亮块，按方向落在四个角之一。
  const corner =
    (o === 0 && x < 8 && y < 8) ||
    (o === 1 && x >= SIDE - 8 && y < 8) ||
    (o === 2 && x >= SIDE - 8 && y >= SIDE - 8) ||
    (o === 3 && x < 8 && y >= SIDE - 8);
  if (corner) v = 240;
  return v;
}

function frameBytes(i) {
  const out = new Uint8Array(SIDE * SIDE);
  for (let y = 0; y < SIDE; y++) {
    for (let x = 0; x < SIDE; x++) out[y * SIDE + x] = density(i, x, y);
  }
  return out;
}

function thumbBytes(frame) {
  const out = new Uint8Array(THUMB_BYTES);
  for (let ty = 0; ty < THUMB; ty++) {
    for (let tx = 0; tx < THUMB; tx++) {
      let sum = 0;
      for (let y = 0; y < BLOCK; y++) {
        for (let x = 0; x < BLOCK; x++) {
          sum += frame[(ty * BLOCK + y) * SIDE + (tx * BLOCK + x)];
        }
      }
      // 4 × 4 区域平均，缩图仍保留细窄的划痕与角标。
      out[ty * THUMB + tx] = Math.round(sum / (BLOCK * BLOCK));
    }
  }
  return out;
}

const sheet = Buffer.alloc(HEADER_BYTES + MAX * THUMB_BYTES);
for (let i = 1; i <= MAX; i++) {
  const frame = frameBytes(i);
  fs.writeFileSync(path.join('dist/data', `${i}.bin`), Buffer.from(frame));

  sheet[(i - 1) * 2] = orientation(i);
  sheet[(i - 1) * 2 + 1] = scratchX(i);
  Buffer.from(thumbBytes(frame)).copy(sheet, HEADER_BYTES + (i - 1) * THUMB_BYTES);
}
fs.writeFileSync(path.join('dist/data', 'sheet.bin'), sheet);

console.log(`sheet.bin ${sheet.length} 字节（${(sheet.length / 1024).toFixed(2)} KiB）`);
