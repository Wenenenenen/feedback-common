'use strict';
/*
 * 引擎测试：验收点黄金值 + 独立笛卡尔积暴力对拍 + 票号逐区间边界 + 导入校验 + 构建产物。
 * 运行：node --test tests/engine.test.js（npm test 会先构建）
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const E = require('../src/engine.js');

const ROOT = path.resolve(__dirname, '..');
const sampleRaw = JSON.parse(fs.readFileSync(path.join(ROOT, 'samples', 'relic-cache-odds.json'), 'utf8'));

function solveRaw(raw) {
  return E.solve(E.normalizeRaw(raw));
}

function fracText(num, den) {
  if (num === 0n) return '0';
  const g = E.gcdBig(num, den);
  const rn = num / g, rd = den / g;
  return rn === rd ? '1' : rn.toString() + '/' + rd.toString();
}

/* 独立参考实现：枚举全部 n! 排列，过滤无效摆法，按遗物编号字典序排区间。 */
function bruteReference(problem) {
  const n = problem.n;
  const w = problem.w;
  const lock = problem.lockByCache;
  const used = new Array(n).fill(false);
  const cur = [];
  const perms = [];
  (function rec(i) {
    if (i === n) { perms.push(cur.slice()); return; }
    for (let j = 0; j < n; j++) {
      if (used[j]) continue;
      used[j] = true; cur.push(j); rec(i + 1); cur.pop(); used[j] = false;
    }
  })(0);

  const placements = [];
  for (const p of perms) {
    let ok = true;
    let W = 1n;
    for (let i = 0; i < n; i++) {
      const j = p[i];
      if (w[i][j] === 0n) { ok = false; break; }
      W *= w[i][j];
      if (lock[i] !== -1 && lock[i] !== j) { ok = false; break; }
    }
    if (ok) placements.push({ p: p.slice(), W });
  }
  placements.sort((a, b) => {
    for (let i = 0; i < n; i++) {
      const ai = problem.relicIds[a.p[i]], bi = problem.relicIds[b.p[i]];
      if (ai < bi) return -1;
      if (ai > bi) return 1;
    }
    return 0;
  });

  const numer = Array.from({ length: n }, () => new Array(n).fill(0n));
  const intervals = [];
  let total = 0n, start = 0n;
  for (const pl of placements) {
    total += pl.W;
    for (let i = 0; i < n; i++) numer[i][pl.p[i]] += pl.W;
    intervals.push({ p: pl.p, W: pl.W, start, end: start + pl.W });
    start += pl.W;
  }
  return { total, numer, intervals, count: placements.length };
}

test('仓库样例黄金值：T=55，锁定旧库→#9，概率 8/11、3/11、1', () => {
  const L = solveRaw(sampleRaw);
  assert.equal(L.ok, true);
  assert.equal(L.total.toString(), '55');
  assert.equal(L.placementCount.toString(), '2');
  const texts = L.margins.map(row => row.map(m => m.text));
  assert.deepEqual(texts[0], ['8/11', '3/11', '0']); // 北岗：#2 #5 #9（列序）
  assert.deepEqual(texts[1], ['3/11', '8/11', '0']); // 水亭
  assert.deepEqual(texts[2], ['0', '0', '1']);       // 旧库（锁定 #9）
  // 分子
  assert.equal(L.margins[0][0].numerator, '40');
  assert.equal(L.margins[0][1].numerator, '15');
  assert.equal(L.margins[2][2].numerator, '55');
  // 票号区间
  const a = L.lookup(0n), b = L.lookup(39n), c = L.lookup(40n), d = L.lookup(54n);
  assert.deepEqual([a.intervalText, a.assignments.map(x => x.relicId)], ['[0, 40)', ['2', '5', '9']]);
  assert.equal(b.intervalText, '[0, 40)');
  assert.deepEqual([c.intervalText, c.assignments.map(x => x.relicId)], ['[40, 55)', ['5', '2', '9']]);
  assert.equal(d.intervalText, '[40, 55)');
  assert.equal(L.lookup(55n).state, 'out-of-range');
  assert.equal(L.lookup('abc').state, 'invalid');
});

test('验收点2：权重行 (2,3,0)(5,7,11)(0,13,17) → T=779，最小编号 524/779，最大编号 0', () => {
  const raw = { caches: ['甲', '乙', '丙'], relics: [1, 2, 3], weights: [[2, 3, 0], [5, 7, 11], [0, 13, 17]], locks: [] };
  const L = solveRaw(raw);
  assert.equal(L.total.toString(), '779');
  assert.equal(L.margins[0][0].text, '524/779');
  assert.equal(L.margins[0][0].numerator, '524');
  assert.equal(L.margins[0][2].text, '0');
  assert.equal(L.margins[0][2].numerator, '0');
});

test('验收点3：16×16 全权重 1e6 → T=16!·10^96，边缘概率全为 1/16，BigInt 不丢位', () => {
  const n = 16, W = 1000000;
  const raw = {
    caches: Array.from({ length: n }, (_, i) => 'C' + i),
    relics: Array.from({ length: n }, (_, i) => i + 1),
    weights: Array.from({ length: n }, () => Array(n).fill(W)),
    locks: []
  };
  const t0 = Date.now();
  const L = solveRaw(raw);
  const fact16 = Array.from({ length: 16 }, (_, i) => BigInt(i + 1)).reduce((a, b) => a * b, 1n);
  assert.equal(L.total, fact16 * 10n ** 96n);
  assert.ok(Date.now() - t0 < 8000, '16 点核算应在 8 秒内，实际 ' + (Date.now() - t0) + 'ms');
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) assert.equal(L.margins[i][j].text, '1/16');
  const first = L.lookup(0n);
  assert.equal(first.intervalText, '[0, ' + (10n ** 96n).toString() + ')');
  assert.equal(first.weight, (10n ** 96n).toString());
  assert.deepEqual(first.assignments.map(a => a.relicId), Array.from({ length: 16 }, (_, i) => String(i + 1)));
  const last = L.lookup(L.total - 1n);
  assert.equal(last.intervalText, '[' + (L.total - 10n ** 96n).toString() + ', ' + L.total.toString() + ')');
  assert.deepEqual(last.assignments.map(a => a.relicId), Array.from({ length: 16 }, (_, i) => String(16 - i)));
});

test('验收点4：藏点 Z,A 顺序、遗物列序 9,2 与编号序相反 → (2,9) [0,14)、(9,2) [14,29)、29 越界', () => {
  const raw = { caches: ['Z', 'A'], relics: [9, 2], weights: [[3, 2], [7, 5]], locks: [] };
  const L = solveRaw(raw);
  assert.equal(L.total.toString(), '29');
  const q = t => L.lookup(t);
  assert.deepEqual([q(0).intervalText, q(0).assignments.map(a => a.relicId)], ['[0, 14)', ['2', '9']]);
  assert.equal(q(13).intervalText, '[0, 14)');
  assert.deepEqual([q(14).intervalText, q(14).assignments.map(a => a.relicId)], ['[14, 29)', ['9', '2']]);
  assert.equal(q(28).intervalText, '[14, 29)');
  assert.equal(q(29).found, false);
  assert.equal(q(29).state, 'out-of-range');
  assert.ok(q(29).message.includes('[0, 28]') && q(29).message.includes('[0, 29)'));
});

test('验收点5：前三点只能共享两件遗物、第四点两选项 → 全局无解且原因指向 Hall 冲突', () => {
  const raw = {
    caches: ['C0', 'C1', 'C2', 'C3'], relics: [1, 2, 3, 4],
    weights: [[1, 1, 0, 0], [1, 1, 0, 0], [1, 1, 0, 0], [1, 1, 1, 1]], locks: []
  };
  const L = solveRaw(raw);
  assert.equal(L.ok, false);
  assert.equal(L.total.toString(), '0');
  assert.ok(L.reason.includes('C0、C1、C2') && L.reason.includes('#1、#2'), L.reason);
  assert.equal(L.lookup(0n).state, 'no-solution');
  // 撤回改动（恢复第三、四件权重）后恢复 4! = 24 票
  raw.weights[0][2] = raw.weights[0][3] = raw.weights[1][2] = raw.weights[1][3] = raw.weights[2][2] = raw.weights[2][3] = 1;
  const L2 = solveRaw(raw);
  assert.equal(L2.ok, true);
  assert.equal(L2.total.toString(), '24');
  assert.equal(L2.lookup(0n).intervalText, '[0, 1)');
});

test('锁定联动：样例中解锁旧库后总权重与边缘概率改变，且与独立枚举一致', () => {
  const raw = JSON.parse(JSON.stringify(sampleRaw));
  raw.locks = [];
  const L = solveRaw(raw);
  const ref = bruteReference(E.normalizeRaw(raw));
  assert.equal(L.total, ref.total); // 无锁：全部 6 个排列中含零权重摆法被剔除
  // 零权重配对：北岗×#9=0、旧库×#2=0；有效摆法 4 个
  assert.equal(L.placementCount.toString(), String(ref.count));
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
    assert.equal(L.numerator[i][j], ref.numer[i][j]);
    assert.equal(L.margins[i][j].text, fracText(ref.numer[i][j], ref.total));
  }
});

test('随机小数据：引擎与独立暴力枚举在总数/分子/约分/逐区间票号上完全一致', () => {
  let seed = 20261204;
  const rng = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed >>> 16; };
  const idPool = [2, 5, 9, 1, 15, 7, 3, 11, 20, 4];
  for (let caseNo = 0; caseNo < 90; caseNo++) {
    const n = 1 + rng() % 6;
    // 打乱取 n 个编号（故意可能与列序不同）
    const ids = idPool.slice(0, 10);
    for (let k = ids.length - 1; k > 0; k--) { const r = rng() % (k + 1); [ids[k], ids[r]] = [ids[r], ids[k]]; }
    const relicIds = ids.slice(0, n).map(BigInt);
    const w = Array.from({ length: n }, () => Array.from({ length: n }, () => BigInt(rng() % 5 === 0 ? 0 : rng() % 5)));
    const lockByCache = new Array(n).fill(-1);
    for (let i = 0; i < n; i++) if (rng() % 3 === 0) lockByCache[i] = rng() % n; // 随机锁定（可能冲突）
    const problem = { n, cacheNames: Array.from({ length: n }, (_, i) => 'P' + i), relicIds, w, lockByCache };
    const L = E.solve(problem);
    const ref = bruteReference(problem);
    assert.equal(L.ok, ref.total > 0n, 'case ' + caseNo + ' ok 标志');
    assert.equal(L.total, ref.total, 'case ' + caseNo + ' total');
    assert.equal(L.placementCount, BigInt(ref.count), 'case ' + caseNo + ' count');
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      assert.equal(L.numerator ? L.numerator[i][j] : 0n, ref.numer[i][j], 'case ' + caseNo + ' numer ' + i + ',' + j);
      assert.equal(L.margins[i][j].text, fracText(ref.numer[i][j], ref.total), 'case ' + caseNo + ' frac ' + i + ',' + j);
    }
    if (ref.total === 0n) {
      assert.ok(L.reason && L.reason.length > 0);
      assert.equal(L.lookup(0n).state, 'no-solution');
      continue;
    }
    // 每个区间的起点与末票
    ref.intervals.forEach((iv, k) => {
      const qs = L.lookup(iv.start);
      const qe = L.lookup(iv.end - 1n);
      assert.equal(qs.found, true, 'case ' + caseNo + ' iv' + k + ' start found');
      assert.equal(qs.intervalText, '[' + iv.start.toString() + ', ' + iv.end.toString() + ')');
      assert.deepEqual(qs.assignments.map(a => Number(a.relicId)), iv.p.map(j => Number(relicIds[j].toString())));
      assert.equal(qe.intervalText, qs.intervalText);
      assert.deepEqual(qe.assignments.map(a => Number(a.relicId)), iv.p.map(j => Number(relicIds[j].toString())));
      assert.equal(qs.ordinal, String(k));
      // 区间内随机一票
      if (iv.W > 1n) {
        const mid = iv.start + BigInt(Math.floor(Number(iv.W / 2n)));
        const qm = L.lookup(mid);
        assert.equal(qm.intervalText, qs.intervalText);
      }
    });
    assert.equal(L.lookup(ref.total).state, 'out-of-range');
    // 总票位不大时逐票全量核对
    if (ref.total <= 4000n) {
      for (let t = 0n; t < ref.total; t++) {
        const q = L.lookup(t);
        assert.equal(q.found, true);
        const iv = ref.intervals.find(x => t >= x.start && t < x.end);
        assert.ok(iv);
        assert.equal(q.intervalText, '[' + iv.start.toString() + ', ' + iv.end.toString() + ')');
      }
    }
  }
});

test('导入校验：维度/编号/锁引用/边界/权重类型错误均给出中文错误', () => {
  assert.throws(() => E.normalizeRaw({ caches: [], relics: [], weights: [] }), /caches/);
  assert.throws(() => E.normalizeRaw({ caches: ['a'], relics: [1, 2], weights: [[1, 2]] }), /等量/);
  assert.throws(() => E.normalizeRaw({ caches: ['a', 'b'], relics: [1, 1], weights: [[1, 1], [1, 1]] }), /遗物编号重复/);
  assert.throws(() => E.normalizeRaw({ caches: ['a'], relics: [1], weights: [[-1]] }), /非负整数/);
  assert.throws(() => E.normalizeRaw({ caches: ['a'], relics: [1], weights: [[1.5]] }), /非负整数/);
  assert.throws(() => E.normalizeRaw({ caches: ['a'], relics: [1], weights: [[1]], locks: [{ cache: 'x', relic: 1 }] }), /不存在的藏点/);
  assert.throws(() => E.normalizeRaw({ caches: ['a'], relics: [1], weights: [[1]], locks: [{ cache: 'a', relic: 9 }] }), /不存在的遗物/);
  const big = { caches: Array.from({ length: 17 }, (_, i) => 'c' + i), relics: Array.from({ length: 17 }, (_, i) => i), weights: Array.from({ length: 17 }, () => Array(17).fill(1)) };
  assert.throws(() => E.normalizeRaw(big), /最多支持 16/);
  // 字符串十进制大整数权重可精确解析
  const p = E.normalizeRaw({ caches: ['a'], relics: [1], weights: [['123456789012345678901234567890']] });
  assert.equal(E.solve(p).total.toString(), '123456789012345678901234567890');
});

test('配置序列化往返：样例导出严格 JSON 再导入，总账一致', () => {
  const p = E.normalizeRaw(sampleRaw);
  const text = E.serializeProblem(p);
  assert.doesNotThrow(() => JSON.parse(text), '导出必须是合法 JSON');
  const reparsed = JSON.parse(text);
  const L1 = E.solve(p);
  const L2 = solveRaw(reparsed);
  assert.equal(L2.total, L1.total);
  assert.deepEqual(L2.lockByCache, p.lockByCache);
  assert.deepEqual(reparsed.locks, sampleRaw.locks);
});

test('构建产物 web/index.html 自包含：内联引擎与样例、无外部脚本/样式引用、含关键钩子', () => {
  const html = fs.readFileSync(path.join(ROOT, 'web', 'index.html'), 'utf8');
  assert.ok(html.includes('RelicCacheOdds'));
  assert.ok(html.includes('RelicEngine'));
  assert.ok(html.includes('"caches":["北岗","水亭","旧库"]') || html.includes('"caches": ["北岗","水亭","旧库"]'));
  assert.ok(!/<script[^>]+src=/.test(html), '不应有外部 script src');
  assert.ok(!/<link[^>]+rel="stylesheet"/.test(html), '不应有外部 stylesheet link');
  assert.ok(html.includes('id="totalWeight"') && html.includes('id="ticketInput"') && html.includes('id="fileInput"'));
  assert.ok(Buffer.byteLength(html, 'utf8') < 1024 * 1024, '产物应小于 1 MiB');
  // 根入口与 web 产物一致
  const rootHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.equal(rootHtml, html);
});
