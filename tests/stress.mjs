// 压力测试：生成最多 2 万条混合指令，验证性能、引擎不变量与回放确定性。
// 用法：node tests/stress.mjs [条数]
import { AtlasEngine, replay, stateAt } from '../src/engine.mjs';

const N = Math.min(20000, Number(process.argv[2]) || 20000);

// 确定性伪随机（mulberry32），保证每次压测可复现
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(20261206);
const ri = (n) => Math.floor(rand() * n);

const W = 64, H = 64;
const ops = [];
const live = []; // 当前在图中的 id
let nextId = 1;

function randomSize() {
  // 偏向小块，偶尔大块，制造碎片与淘汰压力
  const roll = rand();
  if (roll < 0.6) return { w: 1 + ri(4), h: 1 + ri(4) };
  if (roll < 0.9) return { w: 2 + ri(10), h: 2 + ri(10) };
  return { w: 8 + ri(20), h: 8 + ri(20) };
}

for (let i = 0; i < N; i++) {
  const r = rand();
  if (r < 0.55 || live.length === 0) {
    const { w, h } = randomSize();
    ops.push({ op: 'load', id: nextId, w, h });
    live.push(nextId);
    nextId++;
  } else if (r < 0.75) {
    ops.push({ op: 'touch', id: live[ri(live.length)] });
  } else if (r < 0.88) {
    const id = live[ri(live.length)];
    ops.push({ op: 'lock', id, on: rand() < 0.7 });
  } else {
    const idx = ri(live.length);
    const id = live.splice(idx, 1)[0];
    ops.push({ op: 'remove', id });
  }
}

const t0 = performance.now();
const result = replay({ width: W, height: H, ops }, { checkpointEvery: 256 });
const t1 = performance.now();

// 1) 最终引擎不变量
const errors = result.engine.verify();
if (errors.length) {
  console.error('不变量校验失败：', errors);
  process.exit(1);
}

// 2) 每个检查点处也校验一遍
let cpChecked = 0;
for (const [key, engine] of result.checkpoints) {
  const errs = engine.verify();
  if (errs.length) {
    console.error(`检查点 ${key} 不变量失败：`, errs);
    process.exit(1);
  }
  cpChecked++;
}

// 3) 随机抽 30 个位置，stateAt 与纯顺序执行结果一致
const probe = new Set([0, N - 1]);
while (probe.size < 30) probe.add(ri(N));
let maxReplayMs = 0;
for (const i of [...probe].sort((a, b) => a - b)) {
  const e2 = new AtlasEngine(W, H);
  const s = performance.now();
  for (let j = 0; j <= i; j++) e2.applyOp(ops[j], j);
  maxReplayMs = Math.max(maxReplayMs, performance.now() - s);
  const a = JSON.stringify(stateAt(result, i).snapshot());
  const b = JSON.stringify(e2.snapshot());
  if (a !== b) {
    console.error(`位置 ${i} 的快照与顺序执行不一致`);
    process.exit(1);
  }
}

// 4) 统计
const counts = { direct: 0, repack: 0, 'evict-direct': 0, 'evict-repack': 0, failed: 0, other: 0 };
let evictions = 0, moved = 0;
for (const rec of result.records) {
  if (!rec.ok) { counts.failed++; continue; }
  if (rec.mode) counts[rec.mode]++; else counts.other++;
  if (rec.evicted) evictions += rec.evicted.length;
  if (rec.moved) moved += Object.keys(rec.moved).length;
}

const mb = (v) => (v / 1024 / 1024).toFixed(2);
const mem = process.memoryUsage();
console.log(`指令条数        : ${N}（生成 ${ops.length}）`);
console.log(`回放耗时        : ${(t1 - t0).toFixed(1)} ms`);
console.log(`单条平均        : ${((t1 - t0) / N).toFixed(3)} ms`);
console.log(`检查点          : ${result.checkpoints.size} 个，抽检 ${cpChecked}`);
console.log(`stateAt 最慢    : ${maxReplayMs.toFixed(1)} ms（纯顺序重算参考值）`);
console.log(`最终驻留块      : ${result.engine.blocks.size}，占用 ${result.engine.usedArea}/${W * H} 格`);
console.log('模式分布        :', counts);
console.log(`累计淘汰块      : ${evictions}，累计移动块: ${moved}`);
console.log(`淘汰日志条目    : ${result.evictionLog.length}`);
console.log(`堆内存          : ${mb(mem.heapUsed)} MB / ${mb(mem.heapTotal)} MB`);
console.log('\n✓ 压力测试通过：不变量成立、快照一致、确定性可复现');
