// 生成 18 片 / 26 候选的满额样例（3×6 共面网格去掉一条竖边），供压力测试与演示。
import { writeFileSync } from 'node:fs';
const R = 3, C = 6;
const faces = {};
const id = (r, c) => 'F' + String(r * C + c).padStart(2, '0');
for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) faces[id(r, c)] = [[c, r, 0], [c + 1, r, 0], [c + 1, r + 1, 0], [c, r + 1, 0]];
const cand = [];
for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) {
  if (c + 1 < C) cand.push([id(r, c), 1, id(r, c + 1), 3]);
  if (r + 1 < R) cand.push([id(r, c), 2, id(r + 1, c), 0]);
}
const drop = cand.findIndex((v) => v[0] === id(1, 2) && v[1] === 2);
if (cand.length > 26 && drop >= 0) cand.splice(drop, 1);
const hinges = cand.slice(0, 26).map((v, i) => [`H${String(i).padStart(2, '0')}`, ...v, (i * 5) % 4, 'free']);
const out = { root: id(0, 0), faces, hinges, note: '18 片 / 26 候选的满额压力样例。' };
writeFileSync(new URL('../samples/hinged-panel-net-full.json', import.meta.url), JSON.stringify(out));
console.log('wrote samples/hinged-panel-net-full.json', Object.keys(faces).length, 'faces', hinges.length, 'hinges');
