/*
 * TileEngine 测试：独立暴力实现与引擎交叉验证。
 * 运行：node --test tests/engine.test.js
 * 性能/内存：node tests/perf.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const E = require('../src/engine.js');
const { parsePGM, parseMask, TileIndex, PGMError } = E;

function makePGM(width, height, vals, maxval) {
  maxval = maxval || 255;
  const head = Buffer.from('P5\n' + width + ' ' + height + '\n' + maxval + '\n');
  if (maxval > 255) {
    const body = Buffer.alloc(width * height * 2);
    vals.forEach((v, i) => body.writeUInt16BE(v, i * 2));
    return Buffer.concat([head, body]);
  }
  return Buffer.concat([head, Buffer.from(vals)]);
}

function makeMask(width, height, bools) {
  return makePGM(width, height, bools.map((b) => (b ? 255 : 0)), 255);
}

// 暴力：提取 s×s 块并减最小值
function extractBlock(pixels, W, x, y, s) {
  const out = [];
  for (let j = 0; j < s; j++)
    for (let i = 0; i < s; i++) out.push(pixels[(y + j) * W + (x + i)]);
  const mn = Math.min.apply(null, out);
  return out.map((v) => v - mn);
}

function rotCW(b, s) {
  const out = new Array(s * s);
  for (let y = 0; y < s; y++)
    for (let x = 0; x < s; x++) out[x * s + (s - 1 - y)] = b[y * s + x];
  return out;
}

// 暴力分组：四块旋转任一精确相等即同组（等价关系由引擎内部传递闭包保证）
function bruteGroups(pixels, W, H, s, valid) {
  const nx = W - s + 1, ny = H - s + 1;
  const pos = [];
  for (let y = 0; y < ny; y++)
    for (let x = 0; x < nx; x++)
      if (valid(x, y)) pos.push([x, y]);
  const canon = pos.map(([x, y]) => {
    let b = extractBlock(pixels, W, x, y, s);
    let best = b;
    for (let r = 1; r < 4; r++) {
      b = rotCW(b, s);
      const lt = (() => {
        for (let k = 0; k < b.length; k++) if (b[k] !== best[k]) return b[k] < best[k];
        return false;
      })();
      if (lt) best = b.slice();
    }
    return best;
  });
  const id = new Map();
  const groups = [];
  pos.forEach((xy, i) => {
    const key = canon[i].join(',');
    if (!id.has(key)) {
      id.set(key, groups.length);
      groups.push([xy]);
    } else groups[id.get(key)].push(xy);
  });
  return groups;
}

function blockMin(pixels, W, x, y, s) {
  let m = Infinity;
  for (let j = 0; j < s; j++)
    for (let i = 0; i < s; i++) m = Math.min(m, pixels[(y + j) * W + x + i]);
  return m;
}

test('PGM 解析：8 位/16 位/注释/错误', () => {
  const a = parsePGM(makePGM(3, 2, [1, 2, 3, 4, 5, 6]));
  assert.equal(a.width, 3);
  assert.deepEqual(Array.from(a.pixels), [1, 2, 3, 4, 5, 6]);
  assert.equal(a.bytesPerSample, 1);

  const b16 = parsePGM(makePGM(2, 1, [6000, 11590], 65535));
  assert.equal(b16.bytesPerSample, 2);
  assert.deepEqual(Array.from(b16.pixels), [6000, 11590]);

  const commented = Buffer.from('P5\n# 注释行\n2 1\n# 另一个注释\n255\n\x10\x20');
  assert.deepEqual(Array.from(parsePGM(commented).pixels), [16, 32]);

  // 浏览器路径：Uint8Array 包裹独立 ArrayBuffer（parseInt 不得误读数组下标）
  const buf16 = makePGM(3, 2, [6000, 1, 2, 3, 65535, 0], 65535);
  const ab = buf16.buffer.slice(buf16.byteOffset, buf16.byteOffset + buf16.length);
  const viaU8 = parsePGM(new Uint8Array(ab));
  assert.equal(viaU8.width, 3);
  assert.equal(viaU8.height, 2);
  assert.equal(viaU8.maxval, 65535);
  assert.deepEqual(Array.from(viaU8.pixels), [6000, 1, 2, 3, 65535, 0]);

  // 样图经 ArrayBuffer 路径仍解析为 48x32
  const sampleBuf = fs.readFileSync(path.join(__dirname, '..', 'samples', 'isometric-copies.pgm'));
  const sab = sampleBuf.buffer.slice(sampleBuf.byteOffset, sampleBuf.byteOffset + sampleBuf.length);
  const sampleU8 = parsePGM(new Uint8Array(sab));
  assert.equal(sampleU8.width, 48);
  assert.equal(sampleU8.height, 32);
  assert.equal(sampleU8.pixels.length, 48 * 32);

  assert.throws(() => parsePGM(Buffer.from('P2\n1 1\n255\n0')), PGMError);
  assert.throws(() => parsePGM(makePGM(1537, 1, [0])), PGMError);
  assert.throws(() => parsePGM(Buffer.from('P5\n2 1\n255\n\x00')), PGMError);
});

test('样图可解析为 16 位 48x32', () => {
  const buf = fs.readFileSync(path.join(__dirname, '..', 'samples', 'isometric-copies.pgm'));
  const img = parsePGM(buf);
  assert.equal(img.width, 48);
  assert.equal(img.height, 32);
  assert.equal(img.maxval, 65535);
  assert.equal(img.pixels.length, 48 * 32);
});

test('减最小值 + 四旋转的分组与暴力实现一致（含旋转副本与整体亮度差）', () => {
  const W = 16, H = 16, s = 4;
  const rnd = mulberry(42);
  const pixels = Array.from({ length: W * H }, () => (rnd() * 40) | 0);

  // 把 (1,1) 的图案旋转 90° 贴到 (10,2)，整体再加亮度 17
  const src = extractBlock(pixels, W, 1, 1, s);
  const r90 = rotCW(src, s);
  for (let j = 0; j < s; j++)
    for (let i = 0; i < s; i++)
      pixels[(2 + j) * W + (10 + i)] = r90[j * s + i] + 17;

  // 再在 (6,10) 放一份 270°、亮度 -5
  let r270 = src;
  r270 = rotCW(rotCW(rotCW(r270, s), s), s);
  for (let j = 0; j < s; j++)
    for (let i = 0; i < s; i++)
      pixels[(10 + j) * W + (6 + i)] = r270[j * s + i] + 5;

  const px = Uint16Array.from(pixels);
  const idx = new TileIndex().build({ width: W, height: H, size: s, pixels: px });
  const expect = bruteGroups(pixels, W, H, s, () => true);
  const gotMap = new Map();
  for (let y = 0; y < H - s + 1; y++)
    for (let x = 0; x < W - s + 1; x++) {
      const g = idx.posGroup[y * W + x];
      if (!gotMap.has(g)) gotMap.set(g, []);
      gotMap.get(g).push([x, y]);
    }
  const keyOf = (arr) => arr.map((p) => p.join(',')).sort().join('|');
  const gotSets = new Set(Array.from(gotMap.values()).map(keyOf));
  const expectSets = new Set(expect.map(keyOf));
  assert.deepEqual(gotSets, expectSets);

  // 三个位置必须同组
  const g1 = idx.posGroup[1 * W + 1];
  assert.equal(idx.posGroup[2 * W + 10], g1);
  assert.equal(idx.posGroup[10 * W + 6], g1);
  assert.equal(idx.groupSize[g1], 3);

  // 查询 (1,1)：另外两个都不重叠；旋转角度与亮度差正确
  const q = idx.query(1, 1);
  assert.equal(q.totalMatches, 2);
  const byPos = new Map(q.matches.map((m) => [m.x + ',' + m.y, m]));
  const m90 = byPos.get('10,2');
  assert.deepEqual(m90.rotations.map((r) => r.rotation), [90]);
  assert.equal(m90.rotations[0].delta, blockMin(pixels, W, 1, 1, s) - blockMin(pixels, W, 10, 2, s));
  const m270 = byPos.get('6,10');
  assert.deepEqual(m270.rotations.map((r) => r.rotation), [270]);
});

test('重叠窗口不计入查询结果，刚好共边算不重叠', () => {
  // 全平图像：所有块同组。s=4 的图 8x8
  const W = 8, H = 8, s = 4;
  const pixels = new Uint16Array(W * H).fill(100);
  const idx = new TileIndex().build({ width: W, height: H, size: s, pixels });
  assert.equal(idx.dupGroups, 1);
  assert.equal(idx.groupCount, 1);

  const q = idx.query(0, 0);
  // 候选位置 5x5=25；与 (0,0) 重叠（dx<4 且 dy<4，含自身）共 16 个
  assert.equal(q.overlapCount, 16);
  assert.equal(q.totalMatches, 9);
  const coords = q.matches.map((m) => m.x + ',' + m.y).sort();
  // 共边位置 (4,0) 与 (0,4) 必须在列
  assert.ok(coords.includes('4,0'));
  assert.ok(coords.includes('0,4'));
  for (const m of q.matches) {
    assert.ok(Math.abs(m.x) >= s || Math.abs(m.y) >= s);
    assert.equal(m.rotations.length, 4); // 常量块四种旋转全部对齐
    assert.equal(m.rotations[0].delta, 0);
  }

  // 中心块 (2,2)：重叠区域 4x4=16（部分落在合法范围内），其余不重叠
  const q2 = idx.query(2, 2);
  assert.equal(q2.totalMatches + q2.overlapCount, 25);
});

test('掩膜：覆盖无效像素的整块剔除，掩膜尺寸不符报错', () => {
  const W = 10, H = 10, s = 4;
  const pixels = new Uint16Array(W * H).fill(7);
  // 让 (5,5) 处一个像素无效
  const maskVals = new Uint8Array(W * H).fill(1);
  maskVals[5 * W + 5] = 0;
  const mask = parseMask(makeMask(W, H, Array.from(maskVals)), W, H);
  const idx = new TileIndex().build({ width: W, height: H, size: s, pixels, mask });

  for (let y = 0; y < H - s + 1; y++)
    for (let x = 0; x < W - s + 1; x++) {
      const covers = x <= 5 && 5 < x + s && y <= 5 && 5 < y + s;
      assert.equal(idx.isValidPos(x, y), !covers);
    }
  // 无效块查询
  const qBad = idx.query(2, 2);
  assert.equal(qBad.invalid, true);
  // 有效块查询正常
  const qOk = idx.query(6, 6);
  assert.equal(qOk.invalid, false);
  assert.ok(qOk.totalMatches > 0);

  assert.throws(() => parseMask(makeMask(9, 10, new Array(90).fill(255)), W, H), PGMError);
});

test('多种对齐旋转与对称块：可对齐的全部旋转都列出', () => {
  const W = 12, H = 12, s = 4;
  const pixels = new Uint16Array(W * H).fill(0);
  // 两块对称条纹：竖条旋转 90° 成横条，两种旋转都能对齐
  for (let j = 0; j < s; j++)
    for (let i = 0; i < s; i++) {
      pixels[j * W + i] = i % 2 === 0 ? 10 : 30;                       // 竖条 @ (0,0)
      pixels[(6 + j) * W + (6 + i)] = j % 2 === 0 ? 10 : 30;           // 横条 @ (6,6)
    }
  const idx = new TileIndex().build({ width: W, height: H, size: s, pixels });
  const g = idx.posGroup[0];
  assert.equal(g, idx.posGroup[6 * W + 6]);
  const q = idx.query(0, 0);
  const m = q.matches.find((m) => m.x === 6 && m.y === 6);
  const rots = m.rotations.map((r) => r.rotation).sort((a, b) => a - b);
  // 竖条 (10,30 交替) 顺时针 90° 与横条 (行 10、行 30 交替) 精确对齐；
  // 270° 得到的是 (30,10) 交替横条，与目标错位，不应列入
  assert.deepEqual(rots, [90]);
  assert.equal(m.rotations[0].delta, 0);
});

test('对称块多旋转可对齐（棋盘格 0°/180°；同心方块四旋转全等）', () => {
  const W = 16, H = 16, s = 4;
  const pixels = new Uint16Array(W * H).fill(0);
  // 偶数阶棋盘格：0°/180° 不变，90°/270° 明暗整体反转
  for (let j = 0; j < s; j++)
    for (let i = 0; i < s; i++) {
      const v = (i + j) % 2 === 0 ? 10 : 40;
      pixels[j * W + i] = v;
      pixels[(6 + j) * W + (6 + i)] = v + 25;
    }
  // 同心方块：到中心距离决定值，四旋转严格不变
  const ring = [
    1, 1, 1, 1,
    1, 2, 2, 1,
    1, 2, 2, 1,
    1, 1, 1, 1,
  ];
  for (let k = 0; k < 16; k++) {
    const rj = (k / 4) | 0, ri = k % 4;
    pixels[(10 + rj) * W + ri] = ring[k];            // A 块 @ (0,10)
    pixels[(10 + rj) * W + (10 + ri)] = ring[k] + 9; // B 块 @ (10,10)
  }
  const idx = new TileIndex().build({ width: W, height: H, size: s, pixels });

  // 棋盘格两块同组
  assert.equal(idx.posGroup[0], idx.posGroup[6 * W + 6]);
  const q = idx.query(0, 0);
  const m = q.matches.find((m) => m.x === 6 && m.y === 6);
  assert.deepEqual(m.rotations.map((r) => r.rotation).sort(), [0, 180]);
  for (const r of m.rotations) assert.equal(r.delta, -25);

  // 同心方块两块同组且四旋转全部对齐
  const pA = 10 * W, pB = 10 * W + 10;
  assert.equal(idx.posGroup[pA], idx.posGroup[pB]);
  const q2 = idx.query(0, 10);
  const m2 = q2.matches.find((m) => m.x === 10 && m.y === 10);
  assert.deepEqual(m2.rotations.map((r) => r.rotation).sort((a, b) => a - b), [0, 90, 180, 270]);
  assert.ok(m2.rotations.every((r) => r.delta === -9));
});

test('哈希碰撞不产生错误合并（同桶不同内容必须逐值复核后拒绝）', () => {
  // 两个无法通过任何旋转互相得到的非对称图案，放在不重叠位置；
  // 逐值复核必须把它们判为不同组，即使哈希落到同一条探测链
  const W = 12, H = 12, s = 4;
  const pixels = new Uint16Array(W * H).fill(200);
  const patA = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
  const patB = [1, 1, 2, 3, 5, 8, 13, 2, 7, 4, 6, 11, 9, 14, 15, 16];
  for (let k = 0; k < 16; k++) pixels[((k / 4) | 0) * W + (k % 4)] = patA[k];
  for (let k = 0; k < 16; k++) pixels[(6 + ((k / 4) | 0)) * W + (6 + (k % 4))] = patB[k];
  // 先确认暴力旋转集合也不相交
  let anyEq = false;
  let blk = patA.slice();
  for (let r = 0; r < 4; r++) {
    if (blk.every((v, i) => v - 1 === patB[i] - 1)) anyEq = true;
    blk = rotCW(blk, s);
  }
  assert.equal(anyEq, false);
  const idx = new TileIndex().build({ width: W, height: H, size: s, pixels });
  const gA = idx.posGroup[0];
  const gB = idx.posGroup[6 * W + 6];
  assert.notEqual(gA, gB);
  assert.equal(idx.groupSize[gA], 1);
  assert.equal(idx.groupSize[gB], 1);
});

test('随机图全量交叉验证：引擎分组 == 暴力分组', () => {
  const W = 24, H = 20;
  for (const s of [4, 7, 11]) {
    const rnd = mulberry(100 + s);
    const pixels = Array.from({ length: W * H }, () => (rnd() * 200) | 0);
    // 随机植入若干旋转副本
    for (let t = 0; t < 6; t++) {
      const sx = (rnd() * (W - s - 2)) | 0;
      const sy = (rnd() * (H - s - 2)) | 0;
      const dx = (rnd() * (W - s)) | 0;
      const dy = (rnd() * (H - s)) | 0;
      const r = (rnd() * 4) | 0;
      let blk = extractBlock(pixels, W, sx, sy, s);
      for (let k = 0; k < r; k++) blk = rotCW(blk, s);
      const lift = ((rnd() * 30) | 0) - 15;
      for (let j = 0; j < s; j++)
        for (let i = 0; i < s; i++)
          pixels[(dy + j) * W + (dx + i)] = Math.max(0, blk[j * s + i] + lift);
    }
    const px = Uint16Array.from(pixels);
    const idx = new TileIndex().build({ width: W, height: H, size: s, pixels: px });
    const expect = bruteGroups(pixels, W, H, s, () => true);
    const gotMap = new Map();
    for (let y = 0; y < H - s + 1; y++)
      for (let x = 0; x < W - s + 1; x++) {
        const g = idx.posGroup[y * W + x];
        if (!gotMap.has(g)) gotMap.set(g, []);
        gotMap.get(g).push([x, y]);
      }
    const keyOf = (arr) => arr.map((p) => p.join(',')).sort().join('|');
    assert.deepEqual(
      new Set(Array.from(gotMap.values()).map(keyOf)),
      new Set(expect.map(keyOf)),
      's=' + s + ' 分组不一致'
    );
    // 每个重复组的任意成员查询都能找回其余不重叠成员，且旋转声明通过暴力校验
    for (const grp of expect) {
      if (grp.length < 2) continue;
      const [x0, y0] = grp[0];
      const q = idx.query(x0, y0, 0, 100000);
      const base = extractBlock(pixels, W, x0, y0, s); // 已减最小值
      const mn0 = blockMin(pixels, W, x0, y0, s);
      for (const m of q.matches) {
        const other = extractBlock(pixels, W, m.x, m.y, s); // 已减最小值
        const mn1 = blockMin(pixels, W, m.x, m.y, s);
        const expectRots = [];
        let b = base;
        for (let r = 0; r < 4; r++) {
          let eq = true;
          for (let k = 0; k < b.length; k++)
            if (b[k] !== other[k]) { eq = false; break; }
          if (eq) expectRots.push(r * 90);
          b = rotCW(b, s);
        }
        assert.deepEqual(m.rotations.map((r) => r.rotation).sort(), expectRots.sort());
        for (const rr of m.rotations) assert.equal(rr.delta, mn0 - mn1);
      }
    }
  }
});

test('导出：每组只列一次、成员坐标不重复', () => {
  const W = 10, H = 10, s = 4;
  const pixels = new Uint16Array(W * H).fill(3);
  const idx = new TileIndex().build({ width: W, height: H, size: s, pixels });
  let txt = '';
  for (const c of idx.exportChunks({ format: 'txt' })) txt += c;
  const memberLines = txt.split('\n').filter((l) => /^\(\d+, \d+\)$/.test(l));
  assert.equal(memberLines.length, 7 * 7);
  assert.equal(new Set(memberLines).size, memberLines.length);
  assert.match(txt, /成员数=49/);

  let csv = '';
  for (const c of idx.exportChunks({ format: 'csv' })) csv += c;
  const dataRows = csv.trim().split('\n').slice(1);
  assert.equal(dataRows.length, 49);
});

test('分页与总览排序', () => {
  const W = 12, H = 12, s = 4;
  const rnd = mulberry(7);
  const pixels = Uint16Array.from({ length: W * H }, () => (rnd() * 100) | 0);
  const idx = new TileIndex().build({ width: W, height: H, size: s, pixels });
  const ov = idx.overview(0, 10);
  for (let i = 1; i < ov.rows.length; i++)
    assert.ok(ov.rows[i - 1].size >= ov.rows[i].size);
  const p1 = idx.overview(0, 5);
  const p2 = idx.overview(5, 5);
  const all = p1.rows.concat(p2.rows);
  const ids = all.map((r) => r.groupId);
  assert.equal(new Set(ids).size, ids.length);
});

test('取消索引抛 CancelledError', () => {
  const W = 32, H = 32, s = 8;
  const pixels = new Uint16Array(W * H).fill(1);
  assert.throws(
    () => new TileIndex().build({
      width: W, height: H, size: s, pixels,
      shouldCancel: () => true,
    }),
    (e) => e.cancelled === true
  );
});

function mulberry(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
