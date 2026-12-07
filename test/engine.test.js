'use strict';
/**
 * 引擎语义测试：
 *  - samples/venue-pages.json 规格锚点
 *  - codebook 单比特纠正穷举 / 不可纠正判定
 *  - 地址错误整包丢弃、奇校验逐字节门控、清页范围、频道/页隔离
 *  - 同毫秒文件顺序与“含等时刻”查询
 *  - 随机大数据集上 Session 跳看 vs replayTo 前缀严格一致
 *  - 12 万条规模与性能
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const E = require('../js/engine.js');
const { generateFixture, CANONICAL_CODEBOOK: CB } = require('../tools/gen-fixture.js');

const SAMPLE = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', 'venue-pages.json'), 'utf8'));

// 用码表构造一条奇校验行 hex：text 长度 <=40，其余补空格
function rowHex(text, mutate) {
  const s = (text + ' '.repeat(40)).slice(0, 40);
  const bytes = [];
  for (let i = 0; i < 40; i++) {
    const v = s.charCodeAt(i) & 0x7f;
    const ones = E.popcount8(v);
    bytes.push((ones & 1) === 1 ? v : (v | 0x80));
  }
  if (mutate) mutate(bytes);
  return bytes.map(b => b.toString(16).padStart(2, '0')).join('');
}

function prepare(records, codebook) {
  return E.prepareDataset({ codebook: codebook || CB, records });
}
function endSnapshot(ds, m, page) {
  const s = E.createSession(ds);
  s.seekEnd();
  return E.resolveView(s.state, m, page == null ? null : page);
}
function textAt(ds, t, m, page) {
  const s = E.createSession(ds);
  s.seekTime(t);
  return E.pageToText(E.resolveView(s.state, m, page == null ? null : page).chars);
}

test('样例文件：页 0x41=65、行 0、ABC+37 空格、包号归属与清页空包号', () => {
  const ds = E.prepareDataset(SAMPLE);
  assert.equal(ds.count, 2);
  assert.deepEqual(ds.order, [0, 1]);
  assert.deepEqual(ds.stats.dropped, 0);

  // T=0：仅清页包生效 -> 页 65 存在但全空格、所有包号为空
  const s0 = E.createSession(ds);
  s0.seekTime(0);
  const v0 = E.resolveView(s0.state, 0, null);
  assert.equal(v0.id, 65);
  assert.equal(E.pageToText(v0.chars).split('\n')[0], ' '.repeat(40));
  assert.equal(v0.pkts[0], -1);
  assert.equal(E.cellInfo(v0, 0, 0).pkt, null);

  // T=20：行包写入 ABC
  const s1 = E.createSession(ds);
  s1.seekTime(20);
  const v1 = E.resolveView(s1.state, 0, null);
  const rows = E.pageToText(v1.chars).split('\n');
  assert.equal(rows.length, 24);
  assert.equal(rows[0], 'ABC' + ' '.repeat(37));
  assert.equal(rows[1], ' '.repeat(40));
  assert.equal(E.cellInfo(v1, 0, 0).ch, 'A');
  assert.equal(E.cellInfo(v1, 0, 0).pkt, 1);
  assert.equal(E.cellInfo(v1, 0, 2).ch, 'C');
  assert.equal(E.cellInfo(v1, 0, 2).pkt, 1);
  // 0x20 字节通过奇校验并写成空格，同样是本包写入 -> 包号 1
  assert.equal(E.cellInfo(v1, 0, 3).pkt, 1);
  assert.equal(E.cellInfo(v1, 0, 3).ch, ' ');
  // 未写行的包号为空
  assert.equal(E.cellInfo(v1, 5, 0).pkt, null);
});

test('codebook：16 项 × 8 种单比特翻转全部唯一纠正回原下标', () => {
  for (let n = 0; n < 16; n++) {
    for (let bit = 0; bit < 8; bit++) {
      const w = CB[n] ^ (1 << bit);
      const r = E.decodeNibble(CB, w);
      assert.ok(r.ok, `n=${n} bit=${bit} word=${w} 应可纠正`);
      assert.equal(r.nibble, n);
      assert.equal(r.corrected, true);
      assert.equal(r.distance, 1);
    }
    const exact = E.decodeNibble(CB, CB[n]);
    assert.ok(exact.ok);
    assert.equal(exact.nibble, n);
    assert.equal(exact.corrected, false);
  }
  // 双比特损坏（距真码表项 2，且码表最小间距 4）-> 不可纠正
  for (let n = 0; n < 16; n++) {
    const w = CB[n] ^ 0x03; // 翻转 bit0+bit1
    const r = E.decodeNibble(CB, w);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'address-uncorrectable');
  }
  assert.equal(E.decodeNibble(CB, 256).ok, false);
  assert.equal(E.decodeNibble(CB, -1).ok, false);
});

test('地址单比特纠正后写入正确页/行；不可纠正地址整包丢弃且无副作用', () => {
  const records = [
    { ms: 0, m: 0, page: [CB[4], CB[1]], erase: true },            // 页 0x41=65 清页
    { ms: 10, m: 0, row: [CB[0] ^ 0x08, CB[0]], hex: rowHex('') }, // 行0 高码字翻 bit3 -> 纠正为 0；全空格写入
    { ms: 20, m: 0, row: [CB[0] ^ 0x03, CB[0]], hex: rowHex('SHOULD_NOT_APPEAR') }, // 双比特 -> 整包丢
    { ms: 30, m: 0, row: [CB[0], CB[0]], hex: rowHex('HELLO') }      // 行0 写 HELLO
  ];
  const ds = prepare(records);
  const drops = E.allDrops(ds);
  assert.equal(drops.length, 1);
  assert.equal(drops[0].pkt, 2);
  assert.equal(drops[0].reason, 'address-uncorrectable');
  // pkt1 发生过一次单比特纠正
  const corrPkts = ds.corrected.map(c => c.pkt);
  assert.ok(corrPkts.includes(1));
  assert.equal(ds.stats.correctedNibbles, 1);

  const v = endSnapshot(ds, 0, 65);
  const rows = E.pageToText(v.chars).split('\n');
  assert.equal(rows[0], 'HELLO' + ' '.repeat(35));
  assert.equal(E.cellInfo(v, 0, 0).pkt, 3); // 被 pkt3 覆盖，pkt2 从未生效
  // 丢弃包的内容没有留下任何痕迹（S 不在页上）
  assert.ok(!E.pageToText(v.chars).includes('SHOULD_NOT_APPEAR'));
});

test('行包仅覆盖通过奇校验的字节：坏字节保留旧字与旧包号', () => {
  const records = [
    { ms: 0, m: 0, page: [CB[0], CB[0]], erase: true },                 // 页 0
    { ms: 1, m: 0, row: [CB[0], CB[0]], hex: rowHex('Q') },             // col0 = Q (0x51 奇)
    { ms: 2, m: 0, row: [CB[0], CB[0]], hex: rowHex('', bytes => {
        bytes[0] = 0x50; // Q(0x51) 翻最低位 -> 偶校验失败；低7位虽为 P，但不得覆盖
      }) },
    { ms: 3, m: 0, row: [CB[0], CB[0]], hex: rowHex('', bytes => {
        bytes[0] = 0x01; // 奇校验通过、低7位=1 (<32) -> 归一写空格（本包确实覆盖）
      }) }
  ];
  const ds = prepare(records);
  assert.equal(ds.stats.dropped, 0);
  let v = endSnapshot(ds, 0, 0);
  // pkt2 后 Q 仍在（这里直接检查最终：pkt3 把 col0 写成空格）
  assert.equal(E.cellInfo(v, 0, 0).ch, ' ');
  assert.equal(E.cellInfo(v, 0, 0).pkt, 3);

  // 单独验证 pkt2 时刻（T=2）：col0 保留 pkt1 的 Q
  const s2 = E.createSession(ds); s2.seekTime(2);
  const v2 = E.resolveView(s2.state, 0, 0);
  assert.equal(E.cellInfo(v2, 0, 0).ch, 'Q');
  assert.equal(E.cellInfo(v2, 0, 0).pkt, 1);
  assert.equal(E.cellInfo(v2, 0, 1).pkt, 2); // 其余列通过校验被 pkt2 覆盖
  // 引擎统计到 1 个奇校验失败字节（pkt2 col0；pkt3 的 0x01 通过）
  assert.equal(ds.stats.parityFailedBytes, 1);
});

test('清页标记只清本频道目标页；频道间同页号互不影响；旧页内容保留', () => {
  // 页号：16 = 0x10 -> [CB[1], CB[0]]；32 = 0x20 -> [CB[2], CB[0]]
  const P16 = [CB[1], CB[0]];
  const P32 = [CB[2], CB[0]];
  const records = [
    { ms: 0, m: 0, page: P16 },                                              // ch0 选页16（不清）
    { ms: 1, m: 0, row: [CB[0], CB[0]], hex: rowHex('AAA') },               // ch0 页16 行0 AAA (#1)
    { ms: 2, m: 0, page: P32 },                                              // ch0 切到页32
    { ms: 3, m: 0, row: [CB[0], CB[5]], hex: rowHex('OLD') },                // ch0 页32 行5 OLD (#3)
    { ms: 4, m: 0, row: [CB[0], CB[5]], hex: rowHex('OLD') },                // 同内容再写一次 (#4)
    { ms: 5, m: 1, page: P16, erase: true },                                // ch1 清自己的页16
    { ms: 6, m: 1, row: [CB[0], CB[0]], hex: rowHex('BBB') },                // ch1 页16 BBB (#6)
    { ms: 7, m: 0, page: P16, erase: true }                                 // ch0 清自己的页16（不碰页32/ch1）
  ];
  const ds = prepare(records);
  assert.equal(ds.stats.dropped, 0, '不应有丢包: ' + JSON.stringify(E.allDrops(ds)));

  const s = E.createSession(ds); s.seekEnd();
  const ch0p16 = E.resolveView(s.state, 0, 16);
  const ch0p32 = E.resolveView(s.state, 0, 32);
  const ch1p16 = E.resolveView(s.state, 1, 16);

  // ch0 页16 被 pkt7 清空
  assert.equal(E.pageToText(ch0p16.chars).split('\n')[0], ' '.repeat(40));
  assert.equal(ch0p16.pkts[0], -1);
  // ch0 页32 旧内容仍在（切回旧页保留）
  const p32rows = E.pageToText(ch0p32.chars).split('\n');
  assert.equal(p32rows[5], 'OLD' + ' '.repeat(37));
  assert.equal(E.cellInfo(ch0p32, 5, 0).pkt, 4);
  // ch1 的页16 不受 ch0 清页影响
  const ch1rows = E.pageToText(ch1p16.chars).split('\n');
  assert.equal(ch1rows[0], 'BBB' + ' '.repeat(37));
  assert.equal(E.cellInfo(ch1p16, 0, 0).pkt, 6);
});

test('同毫秒记录按文件顺序；查询含等时刻；跳看边界正确', () => {
  const records = [
    { ms: 0, m: 0, page: [CB[0], CB[0]], erase: true },
    { ms: 100, m: 0, row: [CB[0], CB[0]], hex: rowHex('A') },               // pkt1
    { ms: 100, m: 0, row: [CB[0], CB[0]], hex: rowHex('B') },               // pkt2 同毫秒在后
    { ms: 100, m: 0, row: [CB[0], CB[0]], hex: rowHex('C') }                 // pkt3
  ];
  const ds = prepare(records);
  assert.deepEqual(ds.order.slice(1), [1, 2, 3]);
  assert.equal(E.boundaryAtTime(ds.msSorted, 99), 1);   // 只有 ms0
  assert.equal(E.boundaryAtTime(ds.msSorted, 100), 4);  // 含全部等时刻

  assert.equal(textAt(ds, 99, 0, 0).split('\n')[0], ' '.repeat(40));
  const t100 = textAt(ds, 100, 0, 0).split('\n')[0];
  assert.equal(t100[0], 'C'); // 文件顺序最后一条生效
  const v = endSnapshot(ds, 0, 0);
  assert.equal(E.cellInfo(v, 0, 0).pkt, 3);
});

test('非法频道 / 越界行号 / 畸形 hex 都整包丢弃并给出原因', () => {
  const records = [
    { ms: 0, m: 8, page: [CB[0], CB[0]] },
    { ms: 1, m: 0, row: [CB[1], CB[8]], hex: rowHex('X') }, // 行 24 越界
    { ms: 2, m: 0, row: [CB[0], CB[0]], hex: 'abcd' },      // hex 太短
    { ms: 3, m: 0, row: [CB[0], CB[0]] }                    // 行包缺 hex
  ];
  const ds = prepare(records);
  const codes = E.allDrops(ds).map(d => d.reason).sort();
  assert.deepEqual(codes, ['bad-channel', 'bad-hex', 'bad-hex', 'row-out-of-range']);
  // 没有任何有效行写入 -> 页 0 即便不存在也按空页处理
  const v = endSnapshot(ds, 0, 0);
  assert.equal(E.pageToText(v.chars), Array(24).fill(' '.repeat(40)).join('\n'));
});

test('随机 3000 条夹具：Session 任意跳看与 replayTo 前缀逐格一致（含后退/前进复用）', () => {
  const data = generateFixture({ count: 3000, seed: 20261208 });
  const ds = E.prepareDataset(data);
  assert.ok(ds.stats.total === 3000);
  assert.ok(ds.stats.dropped > 0, '生成器应注入丢包');
  assert.ok(ds.stats.correctedPackets > 0, '生成器应注入可纠正地址');
  assert.ok(ds.stats.parityFailedBytes > 0, '生成器应注入校验失败字节');

  const session = E.createSession(ds);
  const times = new Set();
  for (let i = 0; i < 40; i++) {
    times.add(ds.uniqueMs[Math.floor(Math.random() * ds.uniqueMs.length)]);
    times.add(Math.floor(Math.random() * ds.uniqueMs[ds.uniqueMs.length - 1]));
  }
  times.add(ds.uniqueMs[0]);
  times.add(ds.uniqueMs[ds.uniqueMs.length - 1]);

  for (const t of times) {
    const k = E.boundaryAtTime(ds.msSorted, t);
    session.seekTime(t); // 随机方向：Session 内部可能重建或增量
    const fresh = E.replayTo(ds, k);
    for (let m = 0; m < E.CHANNEL_COUNT; m++) {
      const a = session.state.channels[m], b = fresh.channels[m];
      assert.equal(a.currentPage, b.currentPage, `t=${t} m=${m} currentPage`);
      assert.equal(a.pages.size, b.pages.size, `t=${t} m=${m} pages.size`);
      for (const [id, pa] of a.pages) {
        const pb = b.pages.get(id);
        assert.ok(pb, `t=${t} m=${m} page=${id} 缺失`);
        assert.deepEqual(Array.from(pa.ch), Array.from(pb.ch), `t=${t} m=${m} page=${id} chars`);
        assert.deepEqual(Array.from(pa.pkt), Array.from(pb.pkt), `t=${t} m=${m} page=${id} pkt`);
      }
    }
  }

  // 顺播路径：从 0 逐条 seekK 到结尾，状态与 replayTo 全量一致
  const play = E.createSession(ds);
  play.seekK(ds.order.length);
  const full = E.replayTo(ds, ds.order.length);
  for (let m = 0; m < E.CHANNEL_COUNT; m++) {
    assert.equal(play.state.channels[m].currentPage, full.channels[m].currentPage);
    for (const [id, pa] of play.state.channels[m].pages) {
      const pb = full.channels[m].pages.get(id);
      assert.deepEqual(Array.from(pa.ch), Array.from(pb.ch));
      assert.deepEqual(Array.from(pa.pkt), Array.from(pb.pkt));
    }
  }
});

test('12 万条规模：编译+全量演算与 30 次随机跳看在预算内', () => {
  const data = generateFixture({ count: 120000, seed: 99 });
  const t0 = Date.now();
  const ds = E.prepareDataset(data);
  const prepareMs = Date.now() - t0;
  assert.equal(ds.count, 120000);
  assert.ok(ds.stats.dropped > 500, '应注入数百以上异常包，实际 ' + ds.stats.dropped);

  const session = E.createSession(ds);
  const t1 = Date.now();
  for (let i = 0; i < 30; i++) {
    const t = ds.uniqueMs[Math.floor(Math.random() * ds.uniqueMs.length)];
    session.seekTime(t);
    // 触及网格，确保状态可用
    const v = E.resolveView(session.state, i % 8, null);
    assert.equal(E.pageToText(v.chars).split('\n').length, 24);
  }
  const seekMs = Date.now() - t1;
  console.log(`[bench] prepare+full-fold=${prepareMs}ms, 30 seeks=${seekMs}ms, drops=${ds.stats.dropped}, corr=${ds.stats.correctedPackets}, parityFailBytes=${ds.stats.parityFailedBytes}`);
  assert.ok(prepareMs < 15000, '编译过慢: ' + prepareMs + 'ms');
  assert.ok(seekMs < 10000, '跳看过慢: ' + seekMs + 'ms');
});

test('下载文本形状：24 行、每行 40 字符、仅含 32–126 或空格', () => {
  const ds = E.prepareDataset(SAMPLE);
  const v = endSnapshot(ds, 0, 65);
  const text = E.pageToText(v.chars);
  const lines = text.split('\n');
  assert.equal(lines.length, 24);
  lines.forEach(line => {
    assert.equal(line.length, 40);
    for (const ch of line) {
      const code = ch.charCodeAt(0);
      assert.ok(code === 32 || (code >= 32 && code <= 126));
    }
  });
  assert.equal(E.formatPageHex(65), '41');
  assert.equal(E.formatPageHex(0), '00');
  assert.equal(E.formatPageHex(255), 'FF');
});
