/*
 * tools/fuzz.mjs —— 随机化强化测试：
 *  1. 大量随机双值图的 P4→FBR1→P4 往返
 *  2. 暴力枚举小规模行，验证编码器输出确实是最短且字典序最小的合法指令串
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const FBR1 = require('../src/fbr1.js');

// ---------- 暴力参考实现：枚举一行所有合法指令串，取最短+字典序最小 ----------
function bruteEncodeRow(segs, isAnchor, prevSegs, width) {
  const n = segs.length;
  let best = null; // Uint8Array
  const consider = (bytes) => {
    if (best === null || bytes.length < best.length ||
        (bytes.length === best.length && lexLess(bytes, best))) best = bytes;
  };
  const lexLess = (a, b) => {
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return a[i] < b[i];
    }
    return false;
  };
  const wr = (arr) => new Uint8Array(arr);
  // DFS 枚举：从第 i 段开始，尝试每种能产生下一段（或连续段）的指令
  const dfs = (i, prefix) => {
    if (i === n) { consider(prefix); return; }
    const s = segs[i];
    // cmd00（u16 小端：低字节在前）
    const e0 = wr([...prefix, 0, s[0] & 0xFF, (s[0] >> 8) & 0xFF, s[1] & 0xFF, (s[1] >> 8) & 0xFF]);
    dfs(i + 1, e0);
    if (isAnchor) return;
    // cmd01
    for (let idx = 0; idx < prevSegs.length; idx++) {
      if (prevSegs[idx][0] === s[0] && prevSegs[idx][1] === s[1]) {
        dfs(i + 1, wr([...prefix, 1, idx & 0xFF, idx >> 8]));
      }
    }
    // cmd02
    for (let idx = 0; idx < prevSegs.length; idx++) {
      const p = prevSegs[idx];
      const d = s[0] - p[0];
      if (p[1] - p[0] === s[1] - s[0] && d >= -128 && d <= 127 && d !== 0 &&
          s[0] >= 0 && s[1] <= width) {
        dfs(i + 1, wr([...prefix, 2, idx & 0xFF, idx >> 8, d & 0xFF]));
      }
    }
    // cmd03：枚举所有连续长度
    for (let idx = 0; idx < prevSegs.length; idx++) {
      for (let cnt = 1; cnt <= prevSegs.length - idx; cnt++) {
        if (i + cnt > n) break;
        let match = true;
        for (let k = 0; k < cnt; k++) {
          if (prevSegs[idx + k][0] !== segs[i + k][0] ||
              prevSegs[idx + k][1] !== segs[i + k][1]) { match = false; break; }
        }
        if (match) {
          dfs(i + cnt, wr([...prefix, 3, idx & 0xFF, idx >> 8, cnt & 0xFF, cnt >> 8]));
        }
      }
    }
  };
  dfs(0, new Uint8Array(0));
  return best;
}

// 用解码器验证载荷合法且还原出目标段
function decodePayload(bytes, isAnchor, prevSegs, width) {
  // 构造两行 FBR：行0 为锚行（承载 prevSegs），行1 为被测载荷
  const K = 2;
  const anchorBytes = FBR1.encodeRow(prevSegs, true, []);
  const dirEnd = 10 + 12 * 2;
  const out = new Uint8Array(dirEnd + anchorBytes.length + bytes.length);
  out[0] = 0x46; out[1] = 0x42; out[2] = 0x52; out[3] = 0x31;
  const dv = new DataView(out.buffer);
  dv.setUint16(4, width, true); dv.setUint16(6, 2, true); dv.setUint16(8, K, true);
  const off0 = dirEnd, off1 = dirEnd + anchorBytes.length;
  dv.setUint32(10, off0, true); dv.setUint32(14, anchorBytes.length, true);
  dv.setUint32(18, FBR1.crc32(anchorBytes), true);
  dv.setUint32(22, off1, true); dv.setUint32(26, bytes.length, true);
  dv.setUint32(30, FBR1.crc32(bytes), true);
  out.set(anchorBytes, off0);
  out.set(bytes, off1);
  const d = FBR1.decodeFBR(out);
  return d.rows[1];
}

// ---------- 随机段生成 ----------
let seed = 123456789;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
function randomRows(width, height, maxSegs) {
  const rows = [];
  for (let r = 0; r < height; r++) {
    const segs = [];
    let x = Math.floor(rnd() * 3);
    while (x < width - 1 && segs.length < maxSegs) {
      const len = 1 + Math.floor(rnd() * 3);
      if (x + len <= width) segs.push([x, x + len]);
      x += len + 1 + Math.floor(rnd() * 3);
    }
    rows.push(segs);
  }
  return rows;
}

console.log('— 随机往返（100 张随机图，各种 K）—');
let totalSegs = 0;
for (let t = 0; t < 100; t++) {
  const width = 1 + Math.floor(rnd() * 80);
  const height = 1 + Math.floor(rnd() * 30);
  const K = 1 + Math.floor(rnd() * 8);
  const rows = randomRows(width, height, 8);
  totalSegs += rows.reduce((a, r) => a + r.length, 0);
  const fbr = FBR1.encodeFBR(width, height, K, rows);
  const d = FBR1.decodeFBR(fbr);
  assert.equal(d.rejected, false, `t=${t} 不应被拒绝`);
  assert.equal(d.badRows.length, 0, `t=${t} 不应有坏行: ${d.badRows}`);
  for (let r = 0; r < height; r++) {
    assert.deepEqual(d.rows[r].segments, rows[r], `t=${t} 行${r} 段不一致`);
  }
}
console.log('  ✓ 100 张随机图往返完全一致，累计', totalSegs, '段');

console.log('— 暴力枚举对照（200 个随机行）—');
let compared = 0;
for (let t = 0; t < 200; t++) {
  const width = 12;
  const twoRows = randomRows(width, 2, 4);
  const prevSegs = twoRows[0], segs = twoRows[1];
  const isAnchor = rnd() < 0.3;
  const got = FBR1.encodeRow(segs, isAnchor, prevSegs);
  const expect = bruteEncodeRow(segs, isAnchor, prevSegs, width);
  assert.ok(expect, `t=${t} 暴力参考应产出解`);
  // 长度一致
  assert.equal(got.length, expect.length,
    `t=${t} 长度不符 got=${got.length} expect=${expect.length} anchor=${isAnchor}`);
  // 字典序一致
  let eq = got.length === expect.length;
  if (eq) for (let i = 0; i < got.length; i++) if (got[i] !== expect[i]) { eq = false; break; }
  assert.ok(eq, `t=${t} 字典序不符 got=${[...got]} expect=${[...expect]}`);
  // 解码器认可且还原
  const decoded = decodePayload(got, isAnchor, prevSegs, width);
  assert.equal(decoded.bad, false, `t=${t} 解码产物不合法: ${decoded.reason}`);
  assert.deepEqual(decoded.segments, segs, `t=${t} 解码段不符`);
  compared++;
}
console.log('  ✓', compared, '个随机行的编码器输出与暴力最优解（最短+字典序）逐字节一致');

console.log('— P4 往返随机（30 张，含非 8 倍数宽度）—');
for (let t = 0; t < 30; t++) {
  const width = 1 + Math.floor(rnd() * 90);
  const height = 1 + Math.floor(rnd() * 20);
  const rows = randomRows(width, height, 10);
  const p4 = FBR1.buildP4(width, rows);
  const parsed = FBR1.parseP4(p4);
  assert.equal(parsed.width, width);
  assert.deepEqual(parsed.rows, rows, `P4 t=${t} 不一致`);
}
console.log('  ✓ 30 张随机 P4 构建/解析一致（含尾字节补零）');

console.log('\n模糊测试全部通过');
