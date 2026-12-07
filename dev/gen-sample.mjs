import fs from 'node:fs';
import { normalizeDoc, solve } from './solver.mjs';

const W = 24, H = 16;
const clamp = (v) => Math.max(0, Math.min(255, v));
const scene = (x, y) => clamp(Math.round(30 + 5 * x + 4 * y + 5 * Math.sin((x + 2 * y) / 3.1) + ((x * y) % 11)));
const noise = (f, x, y) => ((x * 7 + y * 5 + f * 11) % 3) - 1;
const tint = { A: 0, B: 46 };

const frames = [];
function add(shot, offset, seed) {
  const gray = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    gray.push(clamp(scene(x + offset[0], y + offset[1]) + noise(seed, x, y) + tint[shot]));
  }
  frames.push({ shot, offset, gray, bad: [] });
  return frames.length - 1;
}
add('A', [0, 0], 0); // 0
add('A', [1, 0], 1); // 1
const T = add('A', [0, 0], 2); // 2 target
add('A', [1, 0], 3); // 3
add('A', [0, 0], 4); // 4
add('B', [0, 0], 5); // 5 other shot
add('B', [2, 1], 6); // 6 other shot
const t = frames[T];

const B1 = [[8, 4], [8, 5], [8, 6], [8, 7]];
const B2 = [[13, 9], [14, 9], [13, 10]];
const B3 = [[23, 11], [23, 12]];
const B4 = [[2, 13], [3, 13], [4, 13], [2, 14], [3, 14], [4, 14]];
const B5 = [[0, 6], [0, 7]];
const B6 = [[17, 2]];
for (const [x, y] of [...B1, ...B2, ...B3, ...B4, ...B5, ...B6]) {
  t.bad.push([x, y]);
  t.gray[y * W + x] = 250;
}

// frame 1: caption burn overlapping block 2 and its ring (raw coords under offset)
for (const [x, y] of [[12, 9], [11, 9], [12, 10]]) {
  frames[1].bad.push([x, y]);
  frames[1].gray[y * W + x] = 235;
}
// a bright caption band on every other frame at block 4's ring (row 15) — what the
// caption-burn error looks like when the ring is not covered by a clean frame
frames[3].gray[15 * W + 2] = 246;
frames[3].gray[15 * W + 3] = 246;
frames[3].gray[15 * W + 4] = 246;
// frame 0: caption stroke appearing at block 5, not marked bad
frames[0].gray[6 * W + 0] = 246;
frames[0].gray[7 * W + 0] = 246;
// scattered chips on other frames, away from target blocks
frames[0].bad.push([19, 2]); frames[0].gray[2 * W + 19] = 10;
frames[3].bad.push([5, 1]); frames[3].gray[1 * W + 5] = 12;
frames[4].bad.push([21, 14], [21, 13]); frames[4].gray[14 * W + 21] = 8; frames[4].gray[13 * W + 21] = 9;
// shot B frame: a scratch at the left edge that the next frame (offset 2,1) can never cover
frames[5].bad.push([0, 3], [0, 4]);
frames[5].gray[3 * W + 0] = 250; frames[5].gray[4 * W + 0] = 250;

const raw = {
  width: W, height: H, ringLimit: 4, blockTolerance: 2, frames,
  '说明': '演示样本：合成场景，帧 2 为本帧，块 4 无覆盖来源、块 5 有候选但互不支持。' +
    'frames按时间排序，数组下标为帧号。连续同一shot形成镜头。像素坐标从左上(0,0)起，gray按行存0至255，bad为原图坏点坐标。原图坐标加offset得配准坐标。外圈取图内与块四邻接触的去重原始好点，空外圈的绝对差总和与平均差均按0计。两项容差是0到255的整数，均含上限。导出当前帧采用8位P5 PGM。',
};
fs.writeFileSync(process.argv[2], JSON.stringify(raw));

const { doc, errors } = normalizeDoc(raw);
if (errors.length) { console.error(errors); process.exit(1); }
for (const ti of [0, 1, 2, 3, 4, 5, 6]) {
  const r = solve(doc, ti, doc.ringLimit, doc.blockTolerance);
  console.log(`target ${ti}: ${r.stats.patchedBlocks}/${r.stats.blocks} blocks patched, ${r.stats.patchedPixels}/${r.stats.badPixels} px`);
  if (ti === 2) for (const b of r.results) {
    console.log(`  block ${b.pts.length}px ring ${b.ring.length} selected ${b.selected}`);
    for (const c of b.candidates) console.log(`    F${c.index}: cov=${c.coverageOk} oob=${c.oob} bad=${c.hitBad} ring=${c.ringSum} pass=${c.ringPass} sup=${c.supportCount} rank=${c.rank} ${c.selected?'SEL':''} ${c.reason||''}`);
  }
}
