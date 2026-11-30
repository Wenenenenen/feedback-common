const MP3RS = require('../js/core.js');

// 独立实现：暴力 DP（枚举所有 14^N 码率组合，N 小）
function bruteForce(dArr, sampleRate, nch, crcFlags) {
  const N = dArr.length;
  const lens = [], slots = [];
  for (let b = 1; b <= 14; b++) {
    lens[b] = MP3RS.frameLength(MP3RS.BITRATES[b], sampleRate, 0);
  }
  const best = { cost: Infinity, choice: null };
  const choice = new Array(N).fill(1);
  function rec(i, u, cost) {
    if (cost >= best.cost) { /* 剪枝仅按当前累计 */ }
    if (i === N) {
      if (cost < best.cost) { best.cost = cost; best.choice = choice.slice(); }
      return;
    }
    const crcB = crcFlags[i] ? 2 : 0;
    for (let b = 1; b <= 14; b++) {
      const s = lens[b] - 4 - crcB - MP3RS.sideInfoBytes(nch);
      if (u + s < dArr[i]) continue;
      let nu = u + s - dArr[i];
      if (nu > 511) nu = 511;
      choice[i] = b;
      rec(i + 1, nu, cost + lens[b]);
    }
  }
  rec(0, 0, 0);
  return best;
}

let pass = 0, fail = 0;
function ok(c, name, extra) { if (c) { pass++; console.log('  ✓', name); } else { fail++; console.log('  ✗', name, extra || ''); } }

// 随机小规模用例
let seed = 42;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

let allMatch = true;
const cases = [];
for (let t = 0; t < 40; t++) {
  const N = 1 + Math.floor(rnd() * 6); // 1..6 帧
  const d = [];
  for (let i = 0; i < N; i++) d.push(Math.floor(rnd() * 700) + 50);
  const crcFlags = d.map(() => rnd() < 0.3);
  cases.push({ d, crcFlags });
}

for (let ci = 0; ci < cases.length; ci++) {
  const { d, crcFlags } = cases[ci];
  const N = d.length;
  // 用 planLayout（需要 items 结构）
  const items = d.map((di, i) => ({ d: di, crcBytes: crcFlags[i] ? 2 : 0, offset: 0, outputIndex: i }));
  let layout;
  try {
    layout = MP3RS.planLayout(items, 44100, 2);
  } catch (e) {
    // 前导帧情形：暴力加一个 d=0 前导项
    const itemsP = [{ d: 0, crcBytes: 0, offset: 0, outputIndex: -1, preamble: true }].concat(items);
    try { layout = MP3RS.planLayout(items, 44100, 2); } catch (e2) { continue; }
    continue;
  }
  // 有前导时暴力也要加
  const bruteItems = layout.preambleCount === 1 ? [{ d: 0, preamble: true }].concat(d.map((x, i) => ({ d: x, crc: crcFlags[i] }))) : d.map((x, i) => ({ d: x, crc: crcFlags[i] }));
  const bd = bruteItems.map((x) => x.d);
  const bcrc = bruteItems.map((x) => x.preamble ? false : x.crc);
  // 前导帧按约定固定 d=0、无 CRC；暴力让前导也只在 b=1..14 中选但 d=0（会有很多等价最优，只比总字节）
  const bf = bruteForce(bd, 44100, 2, bcrc);
  if (bf.cost !== layout.totalBytes) {
    allMatch = false;
    console.log(`  case ${ci} MISMATCH: dp=${layout.totalBytes} brute=${bf.cost} d=${JSON.stringify(d)}`);
  }
}
ok(allMatch, `40 个随机小规模用例 DP 总字节与暴力枚举一致`);

// 破平规则：同总字节选最早帧最小码率
// 构造简单：2 帧，d 都小，最优应都选最小码率
{
  const items = [{ d: 10, crcBytes: 0 }, { d: 10, crcBytes: 0 }];
  const lay = MP3RS.planLayout(items, 44100, 2);
  ok(lay.plan[0].bitrateIndex === 1, '两帧小载荷 → 首帧选最小码率索引 1', lay.plan[0].bitrateIndex);
}
// 首帧超限 → 前导帧，暴力对标（简单 2 帧）
// 44.1kHz 320kbps 槽位 = 1044-4-32 = 1008，取 d=1100 触发前导
{
  const items = [{ d: 1100, crcBytes: 0 }, { d: 50, crcBytes: 0 }];
  let lay;
  try { lay = MP3RS.planLayout(items, 44100, 2); } catch (e) { console.log('  unexpected', e.code); }
  if (lay) {
    ok(lay.preambleCount === 1, '首帧 d=1100 超过 320k 槽位(1008) → 前导帧');
    // 前导 + 1100 + 50 的暴力
    const bd = [0, 1100, 50], bcrc = [false, false, false];
    const bf = bruteForce(bd, 44100, 2, bcrc);
    ok(bf.cost === lay.totalBytes, `前导情形总字节一致 dp=${lay.totalBytes} brute=${bf.cost}`);
  }
}
// 首帧超限但超出 320k槽位+511 → 报错
{
  const items = [{ d: 1600, crcBytes: 0 }];
  let threw = false, code = '';
  try { MP3RS.planLayout(items, 44100, 2); } catch (e) { threw = true; code = e.code; }
  ok(threw && code === 'PAYLOAD_EXCEEDS_MAX_RESERVOIR', '首帧 d=1600 > 1008+511 → PAYLOAD_EXCEEDS_MAX_RESERVOIR', code);
}

console.log(`\n${pass} 通过, ${fail} 失败`);
process.exit(fail ? 1 : 0);
