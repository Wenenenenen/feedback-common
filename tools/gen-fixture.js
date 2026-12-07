/*!
 * 生成符合 samples/venue-pages.json 约定的大规模仿真记录（自测 / 压测 / 浏览器 E2E）。
 * 用法：
 *   node tools/gen-fixture.js [输出路径] [记录数=120000] [种子=20261208]
 * 作为模块：
 *   const { generateFixture, CANONICAL_CODEBOOK } = require('./gen-fixture.js');
 *   const data = generateFixture({ count: 120000, seed: 1 });
 *
 * 注入的异常类别：
 *   - 地址码字单比特翻转（码表可纠正）
 *   - 地址码字双比特/随机损坏（不可纠正 -> 整包丢弃）
 *   - 行 hex 单比特翻转（奇校验失败 -> 该格不覆盖，保留旧字）
 *   - 行 hex 双比特翻转（奇校验仍过 -> 按低 7 位写入，符合规格机械语义）
 *   - 非法频道、越界行号、畸形 hex、同毫秒批量
 */
'use strict';

const CANONICAL_CODEBOOK = [21, 2, 73, 94, 100, 115, 56, 47, 208, 199, 140, 155, 161, 182, 253, 234];

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function popcount8(x) {
  x = x & 0xff; let n = 0;
  while (x) { n += x & 1; x >>>= 1; }
  return n;
}

/** 把 32..126 的字符码编码为奇校验字节（校验位放在最高位） */
function encodeCharByte(v) {
  return (popcount8(v) & 1) === 1 ? v : (v | 0x80);
}

function encodeNibbleWord(cb, nibble, rng, corrupt) {
  const clean = cb[nibble & 0x0f];
  if (!corrupt) return clean;
  if (corrupt === 'single') return clean ^ (1 << Math.floor(rng() * 8));
  if (corrupt === 'double') {
    let b1 = Math.floor(rng() * 8);
    let b2 = Math.floor(rng() * 8);
    while (b2 === b1) b2 = Math.floor(rng() * 8);
    return clean ^ (1 << b1) ^ (1 << b2);
  }
  if (corrupt === 'random') return Math.floor(rng() * 256);
  return clean;
}

/** 编码一个两 nibble 地址；corrupt: null | 'single' | 'hard'，作用于随机一个码字 */
function encodeAddress(cb, hi, lo, rng, corrupt) {
  let ch = null, cl = null;
  if (corrupt === 'single') {
    if (rng() < 0.5) ch = 'single'; else cl = 'single';
  } else if (corrupt === 'hard') {
    if (rng() < 0.5) ch = rng() < 0.6 ? 'double' : 'random';
    else cl = rng() < 0.6 ? 'double' : 'random';
  }
  return [
    encodeNibbleWord(cb, hi, rng, ch),
    encodeNibbleWord(cb, lo, rng, cl)
  ];
}

function makeRowHex(text40, rng, byteCorrupt) {
  // text40: 长度 40 的字符串（超出截断/不足补空格）
  const chars = (text40 + ' '.repeat(40)).slice(0, 40);
  const bytes = [];
  for (let i = 0; i < 40; i++) bytes.push(encodeCharByte(chars.charCodeAt(i) & 0x7f));
  if (byteCorrupt === 'single') {
    const k = 1 + Math.floor(rng() * 3);
    for (let t = 0; t < k; t++) {
      const pos = Math.floor(rng() * 40);
      bytes[pos] = bytes[pos] ^ (1 << Math.floor(rng() * 8));
    }
  } else if (byteCorrupt === 'double') {
    const pos = Math.floor(rng() * 40);
    let b1 = Math.floor(rng() * 8), b2 = Math.floor(rng() * 8);
    while (b2 === b1) b2 = Math.floor(rng() * 8);
    bytes[pos] = bytes[pos] ^ (1 << b1) ^ (1 << b2);
  }
  return bytes.map(b => b.toString(16).padStart(2, '0')).join('');
}

const SCRIPT_LINES = [
  'WELCOME TO VENUE ARENA    ',
  'TONIGHT 19:30  HOME VS GUEST',
  'SECTION A  ROW 12  SEAT 08 ',
  'PLEASE KEEP AISLES CLEAR  ',
  'HALFTIME SHOW STARTS SOON ',
  'CONCESSION  OPEN  UNTIL 22 ',
  'LOST AND FOUND  AT GATE 3  ',
  'THANK YOU FOR YOUR VISIT  ',
  'SCORE  HOME 2  -  1 GUEST  ',
  'NEXT MATCH  SAT  20:00    ',
  'EMERGENCY EXITS  EVERY GATE',
  'FREE WI-FI  VENUE-GUEST   '
];

function generateFixture(opts) {
  opts = opts || {};
  const count = opts.count || 120000;
  const seed = opts.seed || 20261208;
  const cb = opts.codebook || CANONICAL_CODEBOOK;
  const rng = mulberry32(seed);
  const records = [];

  // 0) 与 samples/venue-pages.json 完全一致的两条锚点记录
  records.push({ ms: 0, m: 0, page: [100, 2], erase: true });
  records.push({
    ms: 20, m: 0, row: [21, 21],
    hex: 'c1c24320202020202020202020202020202020202020202020202020202020202020202020202020'
  });

  let ms = 20;
  // 每频道的脚本状态
  const channels = [];
  for (let m = 0; m < 8; m++) {
    channels.push({
      pagePool: [
        (0x40 + m) & 0xff,        // P40..P47
        (0x10 + m) & 0xff,
        (0x20 + ((m * 7) % 16)) & 0xff,
        [0x5a, 0x33, 0x7e, 0x0f, 0xa0, 0xc8, 0xf0, 0xff][m]
      ],
      pageIdx: 0,
      row: 0,
      lineIdx: m % SCRIPT_LINES.length
    });
  }

  function advanceMs(batch) {
    ms += 1 + Math.floor(rng() * 37);
    return ms;
  }

  let guard = 0;
  while (records.length < count && guard++ < count * 5 + 1000) {
    const m = Math.floor(rng() * 8);
    const ch = channels[m];
    const roll = rng();
    const sameMsBatch = rng() < 0.06;
    const batchSize = sameMsBatch ? 2 + Math.floor(rng() * 2) : 1;

    for (let b = 0; b < batchSize && records.length < count; b++) {
      const t = b === 0 ? advanceMs() : ms; // 同毫秒批量

      // 少量确定性结构异常
      const anomaly = rng();
      if (anomaly < 0.004) {
        // 非法频道
        records.push({ ms: t, m: 8 + Math.floor(rng() * 3), page: encodeAddress(cb, 1, 0, rng, null) });
        continue;
      }
      if (anomaly >= 0.004 && anomaly < 0.008) {
        // 畸形 hex（长度不对）
        const good = makeRowHex(SCRIPT_LINES[ch.lineIdx], rng, null);
        records.push({ ms: t, m: m, row: encodeAddress(cb, 0, 0, rng, null), hex: good.slice(0, 76) });
        continue;
      }
      if (anomaly >= 0.008 && anomaly < 0.014) {
        // 越界行号 24（nibble 1,8 -> 码表 [2,208]）
        records.push({ ms: t, m: m, row: [cb[1], cb[8]], hex: makeRowHex('OUT OF RANGE ROW TEST', rng, null) });
        continue;
      }

      if (roll < 0.22) {
        // 页地址包：约一半带 erase（清目标页）；地址可能单比特纠正或硬损坏
        ch.pageIdx = Math.floor(rng() * ch.pagePool.length);
        const pageId = ch.pagePool[ch.pageIdx];
        const hi = (pageId >> 4) & 0x0f, lo = pageId & 0x0f;
        const corrRoll = rng();
        const corrupt = corrRoll < 0.05 ? 'single' : (corrRoll < 0.075 ? 'hard' : null);
        const pageAddr = encodeAddress(cb, hi, lo, rng, corrupt);
        const rec = { ms: t, m: m, page: pageAddr };
        if (rng() < 0.45) rec.erase = true;
        records.push(rec);
        ch.row = 0;
      } else {
        // 行包：写一行脚本内容
        const row = ch.row % ROWS_COUNT();
        ch.row++;
        const line = SCRIPT_LINES[ch.lineIdx % SCRIPT_LINES.length];
        ch.lineIdx++;
        const addrCorr = rng();
        const rowCorrupt = addrCorr < 0.04 ? 'single' : (addrCorr < 0.065 ? 'hard' : null);
        const rowAddr = encodeAddress(cb, (row >> 4) & 0x0f, row & 0x0f, rng, rowCorrupt);
        const byteRoll = rng();
        const byteCorrupt = byteRoll < 0.32 ? 'single' : (byteRoll < 0.34 ? 'double' : null);
        const hex = makeRowHex(line + ' ' + String(records.length % 1000).padStart(3, '0'), rng, byteCorrupt);
        records.push({ ms: t, m: m, row: rowAddr, hex: hex });
      }
    }
  }

  // 若因 guard 未满（不应发生），用空行包补齐
  while (records.length < count) {
    records.push({ ms: ms + records.length, m: records.length % 8, row: [cb[0], cb[0]], hex: makeRowHex(' ', rng, null) });
  }
  if (records.length > count) records.length = count;

  return { codebook: cb, records: records };
}

function ROWS_COUNT() { return 24; }

// CLI
if (require.main === module) {
  const outPath = process.argv[2] || '/tmp/venue-pages-generated.json';
  const count = Number(process.argv[3] || 120000);
  const seed = Number(process.argv[4] || 20261208);
  const fs = require('fs');
  const data = generateFixture({ count: count, seed: seed });
  fs.writeFileSync(outPath, JSON.stringify(data));
  const bytes = fs.statSync(outPath).size;
  console.log(`wrote ${data.records.length} records (${(bytes / 1024 / 1024).toFixed(2)} MB) -> ${outPath}`);
}

module.exports = { generateFixture: generateFixture, CANONICAL_CODEBOOK: CANONICAL_CODEBOOK };
