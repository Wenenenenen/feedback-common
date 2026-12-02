// 从 samples 解压目录生成内嵌样例数据（由 tools/gen-sample-data.mjs 维护）
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = join(here, '..', '..', 'work', 'samples-extracted');

function b64(path) {
  return readFileSync(path).toString('base64');
}

const out = `// 自动生成：内嵌任务样例字体（来源 samples/truetype-raster-cases.zip）
// 两个样例字形集相同：compact_short 用短 loca(format 0)，bench_sans 用长 loca(format 1)
export const SAMPLE_FONTS = [
  {
    id: 'compact_short',
    name: 'compact_short.ttf（短 loca / cmap4 非零 idRangeOffset）',
    fileName: 'compact_short.ttf',
    base64: ${JSON.stringify(b64(join(srcDir, 'compact_short.ttf')))},
  },
  {
    id: 'bench_sans',
    name: 'bench_sans.ttf（长 loca / Format12 辅助平面 U+1F700）',
    fileName: 'bench_sans.ttf',
    base64: ${JSON.stringify(b64(join(srcDir, 'bench_sans.ttf')))},
  },
];

export function base64ToBytes(b64) {
  const bin = atob(b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}
`;

import { writeFileSync } from 'node:fs';
writeFileSync(join(here, '..', '..', 'src', 'core', 'sample-data.js'), out);
console.log('wrote src/core/sample-data.js', out.length, 'chars');
