// 性能基准：node tests/bench.js
// 目标：载入后满额（10 万次编辑/查询）回放 15 秒内完成
import { loadSession } from '../src/engine.js';

function mulberry(seed) {
  let a = seed;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildCase(W, H, nEvents, seed) {
  const rand = mulberry(seed);
  const cells = [];
  for (let i = 0; i < Math.min(W * H, 20000); i++) {
    const x = Math.floor(rand() * W), y = Math.floor(rand() * H);
    const b = Math.floor(rand() * 9) - 4;
    const v = {
      w: Math.floor(rand() * 256),
      mean: [Math.floor(rand() * 2000) - 1000, Math.floor(rand() * 2000) - 1000],
      cov: [Math.abs(b) + 1 + Math.floor(rand() * 100), b, Math.abs(b) + 1 + Math.floor(rand() * 100)],
      turn: Math.floor(rand() * 4), mirror: rand() < 0.5,
    };
    cells.push({ at: [x, y], value: v });
  }
  const events = [];
  for (let i = 0; i < nEvents; i++) {
    if (rand() < 0.4) {
      const b = Math.floor(rand() * 9) - 4;
      events.push({
        type: 'edit', at: [Math.floor(rand() * W), Math.floor(rand() * H)],
        value: {
          w: Math.floor(rand() * 256),
          mean: [Math.floor(rand() * 2000) - 1000, Math.floor(rand() * 2000) - 1000],
          cov: [Math.abs(b) + 1, b, Math.abs(b) + 1], turn: 0, mirror: false,
        },
      });
    } else {
      const x0 = Math.floor(rand() * 2000) - 1000;
      const y0 = Math.floor(rand() * 2000) - 1000;
      events.push({
        type: 'query',
        rect: [x0, y0, x0 + Math.floor(rand() * 2000) + 1, y0 + Math.floor(rand() * 2000) + 1],
      });
    }
  }
  return {
    width: W, height: H,
    default: { w: 1, mean: [0, 0], cov: [1, 0, 1], turn: 0, mirror: false },
    cells, events,
  };
}

function bench(label, W, H, nEvents, seed) {
  const obj = buildCase(W, H, nEvents, seed);
  const t0 = performance.now();
  const { session, loadErrors } = loadSession(obj);
  const t1 = performance.now();
  const rep = session.replay();
  const t2 = performance.now();
  const mb = (session.trees.reduce((a, t) => a + t.length, 0) * 16 / 1048576).toFixed(1);
  console.log(
    `${label}: 网格 ${W}x${H}, 事件 ${nEvents}（编辑${rep.stats.edits}/查询${rep.stats.queries}，` +
    `失败编辑${rep.stats.failedEdits}，载入错误${loadErrors.length}）\n` +
    `  载入+建树 ${(t1 - t0).toFixed(0)}ms，回放 ${(t2 - t1).toFixed(0)}ms，` +
    `树估算内存 ${mb} MiB`);
  return t2 - t1;
}

const r1 = bench('中小网格', 128, 128, 100000, 1);
const r2 = bench('最大网格', 1024, 1024, 100000, 2);
const r3 = bench('最大网格全查询', 1024, 1024, 100000, 3);
console.log(`\n15 秒预算: ${r1 < 15000 && r2 < 15000 && r3 < 15000 ? '达标 ✅' : '未达标 ❌'}`);
