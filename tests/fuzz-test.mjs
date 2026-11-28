/*
 * 差分模糊测试：引擎 vs 独立暴力参考实现。
 * 参考实现不共享引擎任何代码——直接在字母表上枚举全部串、逐条 NFA 模拟、
 * String.includes 判禁串，排序后与引擎的 totalCount/unrank/rankOf/路径对比。
 * 运行：node tests/fuzz-test.mjs
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import pkg from '../engine.js';
const { analyze } = pkg;

function rng(seed) {
  let h = 0x811c9dc5;
  for (const b of createHash('sha256').update(String(seed)).digest()) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return function () {
    h += 0x6d2b79f5;
    let t = h;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CHARS = ['山', '川', '湖', '海', '湾', '洲', '青', '石', 'a', 'b', 'c', 'd'];
const BANNED_PARTS = ['山湖', '海湾', '青', '洲湾', '石', 'ab', '湖海', '川川', 'b', '青湖', '石湾', '川', '洲', 'a', '湖湾', '海湖'];

function randomGrammar(r) {
  const alphaN = 1 + Math.floor(r() * 5);
  const alphabet = CHARS.slice(0, alphaN);
  const nStates = 1 + Math.floor(r() * 5);
  const states = Array.from({ length: nStates }, (_, i) => i);
  const start = 0;
  // 每个状态有 0~2 个接受可能
  const accept = states.filter(() => r() < 0.45);
  const edges = [];
  const seen = new Set();
  const edgeCount = 1 + Math.floor(r() * (nStates * alphaN));
  for (let t = 0; t < edgeCount * 2 && edges.length < edgeCount; t++) {
    const from = Math.floor(r() * nStates);
    const to = Math.floor(r() * nStates);
    const ch = alphabet[Math.floor(r() * alphabet.length)];
    const sig = `${from}|${ch}|${to}`;
    if (!seen.has(sig)) {
      seen.add(sig);
      edges.push([from, ch, to]);
    }
  }
  // 禁串 0~3 条，长度 1~2（暴力规模控制）
  const banned = [];
  const bn = Math.floor(r() * 4);
  const bseen = new Set();
  for (let i = 0; i < bn; i++) {
    const w = BANNED_PARTS[Math.floor(r() * BANNED_PARTS.length)];
    if ([...w].every((c) => alphabet.includes(c)) && !bseen.has(w)) {
      bseen.add(w);
      banned.push(w);
    }
  }
  const maxLength = 1 + Math.floor(r() * 5);
  const minLength = Math.floor(r() * (maxLength + 1));
  // 前缀：随机 0~2 字
  let prefix = '';
  if (r() < 0.45) {
    const pl = 1 + Math.floor(r() * 2);
    prefix = Array.from({ length: pl }, () => alphabet[Math.floor(r() * alphabet.length)]).join('');
  }
  return { alphabet, states, start, accept, edges, banned, minLength, maxLength, prefix };
}

// ---------- 暴力参考实现 ----------
function bruteForce(g) {
  const sorted = [...g.alphabet].sort((a, b) => {
    const ca = a.codePointAt(0), cb = b.codePointAt(0);
    return ca < cb ? -1 : ca > cb ? 1 : 0;
  });
  const adj = new Map();
  for (const [from, ch, to] of g.edges) {
    const k = `${from}|${ch}`;
    if (!adj.has(k)) adj.set(k, new Set());
    adj.get(k).add(to);
  }
  function simulate(name) {
    let current = new Set([g.start]);
    for (const ch of name) {
      const nxt = new Set();
      for (const s of current) {
        const t = adj.get(`${s}|${ch}`);
        if (t) for (const x of t) nxt.add(x);
      }
      current = nxt;
      if (current.size === 0) return { dead: true, accept: false };
    }
    return { dead: false, accept: [...current].some((s) => g.accept.includes(s)) };
  }
  const all = [];
  function recurse(prefix) {
    if (prefix.length > g.maxLength) return;
    if (prefix.length >= g.minLength && prefix.startsWith(g.prefix)) {
      const bannedHit = g.banned.some((w) => prefix.includes(w));
      const sim = simulate(prefix);
      if (!bannedHit && !sim.dead && sim.accept) all.push(prefix);
    }
    if (prefix.length < g.maxLength) {
      for (const ch of sorted) recurse(prefix + ch);
    }
  }
  recurse('');
  all.sort((a, b) => (a.length === b.length ? (a < b ? -1 : a > b ? 1 : 0) : a.length - b.length));
  return all;
}

function codepointLt(a, b) {
  const la = [...a], lb = [...b];
  for (let i = 0; i < Math.min(la.length, lb.length); i++) {
    const ca = la[i].codePointAt(0), cb = lb[i].codePointAt(0);
    if (ca !== cb) return ca < cb;
  }
  return la.length < lb.length;
}

let tested = 0;
const seedStart = 20261129;
for (let seed = seedStart; seed < seedStart + 400; seed++) {
  const r = rng(seed);
  const g = randomGrammar(r);
  const expected = bruteForce(g);
  const res = analyze(g);

  // 前缀非法场景单独检查
  const prefixBanned = g.banned.some((w) => g.prefix.includes(w));
  const prefixSim = (() => {
    let current = new Set([g.start]);
    for (const ch of g.prefix) {
      const nxt = new Set();
      for (const s of current) {
        const t = new Map();
        for (const [from, c, to] of g.edges) if (from === s && c === ch) {
          if (!t.has(to)) t.set(to, 1);
        }
        for (const x of t.keys()) nxt.add(x);
      }
      current = nxt;
      if (current.size === 0) return { dead: true };
    }
    return { dead: false };
  })();

  if (prefixBanned || prefixSim.dead || g.prefix.length > g.maxLength) {
    assert.equal(res.ok, false, `seed ${seed}: 非法前缀应报错`);
    assert.ok(res.errors.join(' ').includes('前缀'), `seed ${seed}: 错误信息应说明前缀原因: ${res.errors}`);
    tested++;
    continue;
  }

  assert.equal(res.ok, true, `seed ${seed}: 应分析成功: ${JSON.stringify(res.errors)}`);
  const total = res.totalCount();
  assert.equal(total, BigInt(expected.length), `seed ${seed}: 总数不符 g=${JSON.stringify(g)} got ${total} want ${expected.length}`);

  // 逐层计数之和
  let layerSum = 0n;
  for (let k = res.layerRange[0]; k <= res.layerRange[1]; k++) layerSum += res.layerCount(k);
  assert.equal(layerSum, total, `seed ${seed}: 分层计数之和不等于总数`);

  // unrank 全覆盖
  const got = [];
  for (let i = 0n; i < total; i++) {
    const u = res.unrank(i);
    assert.equal(u.rank, i, `seed ${seed}: unrank rank 回带错误`);
    got.push(u.name);
    // 路径校验
    assert.ok(u.path, `seed ${seed}: ${u.name} 缺接受路径`);
    assert.equal(u.path.states[0], g.start, `seed ${seed}: 路径起点错误`);
    assert.ok(g.accept.includes(u.path.states.at(-1)), `seed ${seed}: 路径终点非接受态`);
    assert.equal(u.path.edges.length, u.name.length, `seed ${seed}: 路径边数错误`);
    let p = u.path.states[0];
    for (let j = 0; j < u.path.edges.length; j++) {
      const e = u.path.edges[j];
      assert.equal(e.from, p, `seed ${seed}: 路径不连续`);
      assert.ok(g.edges.some(([f, c, t]) => f === e.from && c === e.char && t === e.to), `seed ${seed}: 路径边不存在 ${JSON.stringify(e)}`);
      assert.equal(e.char, u.name[j], `seed ${seed}: 路径字符与名字不符`);
      p = e.to;
      assert.equal(p, u.path.states[j + 1], `seed ${seed}: 路径状态序列不一致`);
    }
  }
  assert.deepEqual(got, expected, `seed ${seed}: unrank 序列与暴力枚举不符 g=${JSON.stringify(g)}`);

  // 名次单调（已由 deepEqual 保证顺序），再查 rankOf 全部合法名
  for (let i = 0; i < expected.length; i++) {
    const rr = res.rankOf(expected[i]);
    assert.equal(rr.legal, true, `seed ${seed}: 合法名被判非法 ${expected[i]}: ${rr.reasons}`);
    assert.equal(rr.rank, BigInt(i), `seed ${seed}: rankOf 名次错误 ${expected[i]}`);
    assert.ok(rr.path, `seed ${seed}: rankOf 缺路径`);
  }

  // 非法名反查：随机抽若干串，与暴力判定对比
  const sorted = [...g.alphabet].sort((a, b) => a.codePointAt(0) - b.codePointAt(0));
  const probes = [];
  for (let len = 0; len <= g.maxLength + 1 && probes.length < 12; len++) {
    const name = Array.from({ length: len }, () => sorted[Math.floor(r() * sorted.length)]).join('');
    probes.push(name);
  }
  probes.push(g.prefix + sorted[0].repeat(g.maxLength + 1).slice(0, 1)); // 超长
  for (const name of probes) {
    const rr = res.rankOf(name);
    const legalExpected = expected.includes(name);
    assert.equal(rr.legal, legalExpected, `seed ${seed}: rankOf 合法性不一致 name=${JSON.stringify(name)} got=${rr.legal} reasons=${rr.reasons}`);
    if (rr.legal) {
      // 路径必须是状态编号序最小：暴力求所有接受路径取最小
      const minPath = bruteMinPath(g, name);
      assert.deepEqual(rr.path.states, minPath, `seed ${seed}: 路径非最小编号序 name=${name}`);
    } else {
      assert.ok(rr.reasons.length > 0, `seed ${seed}: 非法名未给原因`);
    }
  }

  // 越界名次
  assert.throws(() => res.unrank(total), RangeError, `seed ${seed}: 越界名次应抛错`);
  assert.throws(() => res.unrank(-1n), RangeError, `seed ${seed}: 负名次应抛错`);

  // 导出
  if (total > 0n) {
    const start = total > 3n ? total - 2n : 0n;
    const exp = res.exportFrom(start, 1000);
    assert.equal(BigInt(exp.length), total - start, `seed ${seed}: 导出数量错误`);
    for (const row of exp) {
      assert.ok(typeof row.rank === 'string', `seed ${seed}: 导出名次应为字符串`);
      assert.ok(row.path && row.path.edges.length === row.name.length, `seed ${seed}: 导出路径错误`);
    }
    const capped = res.exportFrom(0n, 2);
    assert.ok(capped.length <= 2, `seed ${seed}: 导出上限失效`);
  }
  tested++;
}

// 暴力求状态编号序最小的接受路径
function bruteMinPath(g, name) {
  const chars = [...name];
  const adj = new Map();
  for (const [from, ch, to] of g.edges) {
    const k = `${from}|${ch}`;
    if (!adj.has(k)) adj.set(k, new Set());
    adj.get(k).add(to);
  }
  let best = null;
  function dfs(i, state, path) {
    if (i === chars.length) {
      if (g.accept.includes(state) && (best === null || path.some((s, j) => s < (best[j] ?? Infinity)))) best = path.slice();
      return;
    }
    const t = adj.get(`${state}|${chars[i]}`);
    if (!t) return;
    for (const nxt of [...t].sort((a, b) => a - b)) dfs(i + 1, nxt, path.concat(nxt));
  }
  dfs(0, g.start, [g.start]);
  return best;
}

console.log(`全部通过：${tested} 个随机文法（含非法前缀用例），覆盖计数/unrank/rankOf/最小路径/导出/越界`);
