/* 场景测试：样例文法、空名、上限校验、8000 组合超限、禁串跨边界 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import pkg from '../engine.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const { analyze, LIMITS } = pkg;

let passed = 0;
function ok(name, fn) {
  fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

console.log('1) 样例文法');
const sample = JSON.parse(readFileSync(join(__dirname, '../samples/place-name-grammar.json'), 'utf8'));
const r = analyze(sample);
assert.equal(r.ok, true, JSON.stringify(r.errors));
// 手工推导：2字 {青湾,石湾,青洲}，3字 {青洲湾}；码点序 洲<湾<石<青
assert.equal(r.totalCount(), 4n);
const names = [0n, 1n, 2n, 3n].map((i) => r.unrank(i).name);
assert.deepEqual(names, ['石湾', '青洲', '青湾', '青洲湾']);
ok('精确总数=4，名次顺序 石湾/青洲/青湾/青洲湾', () => {});
ok('分层计数 2字=3、3字=1', () => {
  assert.equal(r.layerCount(2), 3n);
  assert.equal(r.layerCount(3), 1n);
  assert.equal(r.layerCount(0), 0n);
});
ok('反查名次', () => {
  assert.equal(r.rankOf('青洲湾').rank, 3n);
  assert.equal(r.rankOf('石湾').rank, 0n);
});
ok('非法名给出原因（含禁串 石洲，跨 石/洲 词根边界）', () => {
  const x = r.rankOf('石洲湾');
  assert.equal(x.legal, false);
  assert.ok(x.reasons.some((m) => m.includes('石洲')), JSON.stringify(x.reasons));
});
ok('死路名原因', () => {
  const x = r.rankOf('洲洲');
  assert.equal(x.legal, false);
  assert.ok(x.reasons.join(' ').includes('无任何后继') || x.reasons.join(' ').includes('非接受态'));
});
ok('接受路径存在且终点为接受态', () => {
  const u = r.unrank(3n);
  assert.deepEqual(u.path.states, [0, 2, 4, 3]); // 青:0->2, 洲:2->4, 湾:4->3
});
ok('最小状态编号路径：青湾 走 0->1->3 而非 0->2->3', () => {
  const x = r.rankOf('青湾');
  assert.deepEqual(x.path.states, [0, 1, 3]);
});
ok('统计组合数（不超8000场景给出数字）', () => {
  assert.ok(r.stats.reachableComboCount > 0 && r.stats.reachableComboCount <= 8000);
  console.log(`    stats=${JSON.stringify(r.stats)}`);
});

console.log('2) 空名：minLength=0 且初态即接受态时合法且名次为0');
{
  const g = {
    alphabet: ['a', 'b'], states: [0, 1], start: 0, accept: [0, 1],
    edges: [[0, 'a', 1]], banned: [], minLength: 0, maxLength: 1, prefix: '',
  };
  const rr = analyze(g);
  assert.equal(rr.ok, true, JSON.stringify(rr.errors));
  assert.deepEqual([0n, 1n].map((i) => rr.unrank(i).name), ['', 'a']);
  assert.equal(rr.rankOf('').legal, true);
  assert.equal(rr.rankOf('').rank, 0n);
}
ok('空名排第0，长度条件与初态接受同时满足', () => {});

console.log('3) 空名不满足条件时被剔除');
{
  const g = {
    alphabet: ['a'], states: [0, 1], start: 0, accept: [1],
    edges: [[0, 'a', 1]], banned: [], minLength: 0, maxLength: 1, prefix: '',
  };
  const rr = analyze(g);
  assert.equal(rr.totalCount(), 1n);
  assert.equal(rr.unrank(0n).name, 'a');
  const x = rr.rankOf('');
  assert.equal(x.legal, false);
  assert.ok(x.reasons.join(' ').includes('非接受态'));
}
ok('初态非接受态 → 空名非法并说明原因', () => {});
{
  const g = {
    alphabet: ['a'], states: [0, 1], start: 0, accept: [0],
    edges: [[0, 'a', 0]], banned: [], minLength: 1, maxLength: 1, prefix: '',
  };
  const rr = analyze(g);
  const x = rr.rankOf('');
  assert.equal(x.legal, false);
  assert.ok(x.reasons.join(' ').includes('长度'));
}
ok('长度不允许 → 空名非法并说明原因', () => {});

console.log('4) 上限校验（12字/24状态/16禁串/120长度）');
ok('字母表超12', () => {
  const g = { alphabet: 'abcdefghijkmn'.split(''), states: [0], start: 0, accept: [0], edges: [], banned: [], minLength: 0, maxLength: 1 };
  const rr = analyze(g);
  assert.equal(rr.ok, false);
  assert.ok(rr.caps.includes(pkg.CAP.ALPHABET));
  assert.ok(rr.errors.join(' ').includes('12'));
});
ok('状态超24', () => {
  const states = Array.from({ length: 25 }, (_, i) => i);
  const rr = analyze({ alphabet: ['a'], states, start: 0, accept: [0], edges: [], banned: [], minLength: 0, maxLength: 1 });
  assert.equal(rr.ok, false);
  assert.ok(rr.caps.includes(pkg.CAP.STATES));
});
ok('禁串超16', () => {
  const banned = Array.from({ length: 17 }, (_, i) => 'a' + 'b'.repeat(i));
  const rr = analyze({ alphabet: ['a', 'b'], states: [0], start: 0, accept: [0], edges: [], banned, minLength: 0, maxLength: 20 });
  assert.equal(rr.ok, false);
  assert.ok(rr.caps.includes(pkg.CAP.BANNED));
});
ok('maxLength超120', () => {
  const rr = analyze({ alphabet: ['a'], states: [0], start: 0, accept: [0], edges: [[0, 'a', 0]], banned: [], minLength: 0, maxLength: 121 });
  assert.equal(rr.ok, false);
  assert.ok(rr.caps.includes(pkg.CAP.LENGTH));
});
ok('禁串单条超8字', () => {
  const rr = analyze({ alphabet: ['a'], states: [0], start: 0, accept: [0], edges: [], banned: ['aaaaaaaaa'], minLength: 0, maxLength: 9 });
  assert.equal(rr.ok, false);
  assert.ok(rr.errors.join(' ').includes('8'));
});
ok('非单码点字母被拒（emoji 组合序列）', () => {
  const rr = analyze({ alphabet: ['a', 'ab'], states: [0], start: 0, accept: [0], edges: [], banned: [], minLength: 0, maxLength: 1 });
  assert.equal(rr.ok, false);
  assert.ok(rr.errors.join(' ').includes('码点'));
});

console.log('5) 8000 状态组合超限：不报零结果，说明哪项超限');
{
  // 24 状态、每条边尽量发散，制造大量不同子集；禁串为空使 AC 不分裂
  const states = Array.from({ length: 24 }, (_, i) => i);
  const alphabet = ['a', 'b', 'c', 'd', 'e', 'f'];
  const edges = [];
  // 自环保位 + 稀疏随机加边：子集缓慢多样化，确定性种子下必然越过 8000
  let seed = 3;
  const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (const s of states) {
    for (const ch of alphabet) {
      edges.push([s, ch, s]);
      if (rand() < 0.5) edges.push([s, ch, Math.floor(rand() * 24)]);
    }
  }
  const rr = analyze({ alphabet, states, start: 0, accept: [23], edges, banned: [], minLength: 0, maxLength: 120 });
  assert.equal(rr.ok, false);
  assert.ok(rr.caps.includes(pkg.CAP.COMBOS), '应标记组合上限');
  const msg = rr.errors.join(' ');
  assert.ok(msg.includes('8000'), msg);
  assert.ok(msg.includes('状态组合'), msg);
  assert.ok(msg.includes('不是零结果'), msg);
  console.log(`    超限信息: ${msg}`);
}
ok('超限返回明确的组合数与上限', () => {});

console.log('6) 禁串跨词根边界：两条命名分支拼合处命中');
{
  // 分支1产 "x"，分支2产 "y"，禁串 "xy"；合法名 xy 必须被剔除，xx/yy 等保留
  const g = {
    alphabet: ['x', 'y'], states: [0, 1, 2], start: 0, accept: [2],
    edges: [[0, 'x', 1], [1, 'y', 2], [1, 'x', 1]], banned: ['xy'],
    minLength: 2, maxLength: 2, prefix: '',
  };
  const rr = analyze(g);
  assert.equal(rr.ok, true, JSON.stringify(rr.errors));
  // 2字可拼: xy(禁), xx（0->1->1，非接受）, yx/yy 首字 y 死路 → 0 个
  assert.equal(rr.totalCount(), 0n);
  const x = rr.rankOf('xy');
  assert.equal(x.legal, false);
  assert.ok(x.reasons.some((m) => m.includes('xy')));
}
ok('跨边界禁串剔除且零结果时区分于超限', () => {});

console.log('7) 前缀：消费后在剩余长度内统计；前缀非法给原因');
{
  const g = {
    alphabet: ['a', 'b'], states: [0, 1], start: 0, accept: [1],
    edges: [[0, 'a', 1], [1, 'b', 1], [1, 'a', 1]], banned: ['ab'],
    minLength: 1, maxLength: 3, prefix: 'a',
  };
  const rr = analyze(g);
  assert.equal(rr.ok, true, JSON.stringify(rr.errors));
  // 前缀 a 后状态1（接受），后缀只能 a*（ab 命中禁串）：a, aa, aaa
  const got = [];
  for (let i = 0n; i < rr.totalCount(); i++) got.push(rr.unrank(i).name);
  assert.deepEqual(got, ['a', 'aa', 'aaa']);
}
ok('合法前缀过滤生效', () => {});
{
  const g = {
    alphabet: ['a', 'b'], states: [0, 1], start: 0, accept: [1],
    edges: [[0, 'a', 1]], banned: ['ab'], minLength: 1, maxLength: 3, prefix: 'ab',
  };
  const rr = analyze(g);
  assert.equal(rr.ok, false);
  assert.equal(rr.prefixIllegal, true);
  assert.ok(rr.errors.join(' ').includes('前缀'));
}
ok('前缀含禁串 → prefixIllegal', () => {});
{
  const g = {
    alphabet: ['a'], states: [0, 1], start: 0, accept: [1],
    edges: [[0, 'a', 1]], banned: [], minLength: 1, maxLength: 2, prefix: 'aaa',
  };
  const rr = analyze(g);
  assert.equal(rr.ok, false);
  assert.ok(rr.errors.join(' ').includes('maxLength'));
}
ok('前缀超长被拒', () => {});

console.log('8) 大计数 BigInt 正确性（无禁串全通路，与 |Σ|^L 闭式对比）');
{
  const alphabet = ['a', 'b', 'c'];
  const g = {
    alphabet, states: [0], start: 0, accept: [0],
    edges: alphabet.map((ch) => [0, ch, 0]), banned: [], minLength: 0, maxLength: 40, prefix: '',
  };
  const rr = analyze(g);
  let expected = 0n;
  for (let L = 0; L <= 40; L++) expected += 3n ** BigInt(L);
  assert.equal(rr.totalCount(), expected);
  // 抽验 unrank/rankOf 往返
  for (const rank of [0n, 1n, expected - 1n, expected / 2n]) {
    const u = rr.unrank(rank);
    assert.equal(rr.rankOf(u.name).rank, rank);
  }
}
ok('3^0+...+3^40 精确一致，unrank/rankOf 往返', () => {});

console.log('9) 导出最多1000，且从指定名次开始');
{
  const alphabet = ['a', 'b'];
  const g = {
    alphabet, states: [0], start: 0, accept: [0],
    edges: alphabet.map((ch) => [0, ch, 0]), banned: [], minLength: 0, maxLength: 15, prefix: '',
  };
  const rr = analyze(g);
  const total = rr.totalCount();
  assert.ok(total > 1000n);
  const exp = rr.exportFrom(500n, 1000);
  assert.equal(exp.length, 1000);
  assert.equal(BigInt(exp[0].rank), 500n);
  assert.equal(BigInt(exp.at(-1).rank), 1499n);
  const capped = rr.exportFrom(0n, 5000);
  assert.equal(capped.length, 1000);
  // 尾部不足1000
  const tail = rr.exportFrom(total - 3n, 1000);
  assert.equal(tail.length, 3);
}
ok('导出窗口与上限正确', () => {});

console.log(`\n场景测试全部通过：${passed} 组断言`);
