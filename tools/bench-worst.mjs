// 最坏规模基准：18 片 / 26 候选、全部费用相等（费用剪枝失效，必须穷尽枚举）。
// 用法：node tools/bench-worst.mjs
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const H = require('../js/net-core.js');

const raw = JSON.parse(readFileSync(new URL('../samples/hinged-panel-net-full.json', import.meta.url), 'utf8'));
for (const h of raw.hinges) h[5] = 0; // 等费用 → 最坏
const p = H.parseModel(raw);
if (!p.ok) { console.error(p.error.message); process.exit(1); }
let worst = Infinity;
for (let r = 0; r < 5; r++) {
  const t = Date.now();
  const s = H.solve(p.model, { budgetMs: 11000 });
  const ms = Date.now() - t;
  worst = Math.min(worst, ms);
  console.log(`run ${r}: ${s.status} nodes=${s.search.nodes} leaves=${s.search.leaves} valid=${s.search.validLeaves} ${ms}ms`);
  if (s.status === 'timeout') process.exit(1);
}
console.log(`最快 ${worst}ms（预算 11000ms）`);
if (worst > 12000) process.exit(1);
