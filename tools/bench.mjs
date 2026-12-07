// 满规模性能冒烟：N=1,200,000 帧、两条 257 抽头对称滤波器。
// 用法: node tools/bench.mjs [N]
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const Core = require(path.join(root, 'src/core.js'));

const N = Number(process.argv[2] || 1_200_000);
// 257 抽头对称：两端各 128 个 64，中心 16384；和 = 2*128*64 + 16384 = 32768。
const h257 = [];
for (let k = 0; k < 128; k++) h257.push(64);
h257.push(16384);
for (let k = 0; k < 128; k++) h257.push(64);
if (h257.length !== 257 || h257.reduce((a, b) => a + b, 0) !== 32768) throw new Error('bad bench filter');

// 确定性伪随机 PCM16 码
const samples = new Int16Array(N);
let seed = 20261208;
for (let i = 0; i < N; i++) {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  samples[i] = (seed % 65536) - 32768;
}

for (const boundary of ['zero', 'loop']) {
  const t0 = performance.now();
  let last = 0;
  const track = Core.computeTrack({
    samples, sampleRate: 48000, channels: 1,
    filters: { low: h257, high: h257 }, boundary,
  }, (done, total) => {
    if (done - last >= 200000 || done === total) { last = done; console.error(`  ${boundary} progress ${done}/${total}`); }
  });
  const ms = performance.now() - t0;
  const id = Core.identityCheck(track);
  const macs = N * (257 + 257);
  console.log(`${boundary}: N=${N} D=${track.D} ms=${ms.toFixed(0)} (${(macs / ms / 1e6).toFixed(0)} M MAC/s) identity=${id.ok} ` +
    `low[0..3]=${Array.from(track.low.subarray(0, 4))} ties=${track.stats.low.tieCount}/${track.stats.high.tieCount}`);
  if (!id.ok) process.exit(1);
}
