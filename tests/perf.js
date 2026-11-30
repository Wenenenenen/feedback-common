/*
 * 性能与内存基准：
 *  1) 1536x1536 全平图（最坏情况：所有块同组、每个位置都进精确复核路径的特例）
 *  2) 1536x1536 随机图（最坏情况：所有块彼此不同，哈希表负载最大）
 * 验收：全平图索引 <= 20s；峰值堆内存 <= 512MiB。
 * 运行：node --max-old-space-size=512 tests/perf.js
 */
const E = require('../src/engine.js');

function bench(name, makePixels, W, H, s) {
  const pixels = makePixels(W, H);
  global.gc && global.gc();
  const memBefore = process.memoryUsage().heapUsed;
  const t0 = process.hrtime.bigint();
  const idx = new E.TileIndex().build({ width: W, height: H, size: s, pixels });
  const t1 = process.hrtime.bigint();
  const memAfter = process.memoryUsage().heapUsed;
  const ms = Number(t1 - t0) / 1e6;
  const peakDelta = (memAfter - memBefore) / 1048576;
  const rss = process.memoryUsage.rss() / 1048576;
  const st = idx.stats();
  console.log(
    name.padEnd(18),
    ('size=' + s).padEnd(8),
    (ms.toFixed(0) + 'ms').padStart(8),
    'heapDelta=' + peakDelta.toFixed(1) + 'MiB',
    'rss=' + rss.toFixed(1) + 'MiB',
    'groups=' + st.groupCount, 'dup=' + st.dupGroups, 'valid=' + st.validBlocks
  );
  idx.dispose();
  return { ms: ms, heapDelta: peakDelta, rss: rss };
}

const W = 1536, H = 1536;
const flat = (w, h) => new Uint16Array(w * h).fill(30000);
let seed = 1234;
function rnd() {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
}
const random = (w, h) => Uint16Array.from({ length: w * h }, () => (rnd() * 65535) | 0);

const results = [];
results.push(['flat s=8', bench('flat 1536', flat, W, H, 8)]);
results.push(['flat s=32', bench('flat s=32', flat, W, H, 32)]);
seed = 1234;
results.push(['random s=8', bench('random 1536', random, W, H, 8)]);

let fail = false;
for (const [name, r] of results) {
  if (r.ms > 20000) { console.error('FAIL 时间超限: ' + name + ' ' + r.ms + 'ms'); fail = true; }
  if (r.rss > 512) { console.error('FAIL 内存超限: ' + name + ' rss=' + r.rss + 'MiB'); fail = true; }
}
if (fail) process.exit(1);
console.log('\n全部满足 <=20s 且 RSS <=512MiB');
