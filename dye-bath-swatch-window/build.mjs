import fs from 'node:fs';
import path from 'node:path';

fs.mkdirSync('dist/data', { recursive: true });
for (const f of ['index.html', 'app.js']) fs.copyFileSync('src/' + f, 'dist/' + f);

const rows = (n, fn) => Array.from({ length: n }, (_, j) => fn(j + 1));
const write = (key, value) => fs.writeFileSync(
  path.join('dist/data', String(key) + (String(key).includes('.') ? '' : '.json')),
  Buffer.isBuffer(value) || typeof value === 'string' ? value : JSON.stringify(value),
);
const max = 3200;

/* 每缸 8 个色阶：色号固定为 1..3200 的带内序号（不随筛选/排序变化），
 * 缸号由色号推出，位置是缸内第 1..8 位。检验标记是固定样本，
 * 用户新增的标记在浏览器里另行持久化，二者合并后显示。 */
const PER_VAT = 8;
const MARK_RULES = [
  [37, '色差'],
  [53, '纬斜'],
  [101, '克重'],
  [211, '沾色'],
  [367, '花痕'],
];
const seedMarks = (color) => MARK_RULES.filter(([every]) => color % every === 0).map(([, mark]) => mark);

const swatches = rows(max, (color) => ({
  color,
  vat: Math.ceil(color / PER_VAT),
  slot: ((color - 1) % PER_VAT) + 1,
  marks: seedMarks(color),
}));

write('swatches', { perVat: PER_VAT, swatches });
