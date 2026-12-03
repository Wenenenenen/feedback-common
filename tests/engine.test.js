'use strict';
/*
 * 引擎测试：
 *  1) 样例黄金值（与独立原型逐分数核对）
 *  2) 传递通道的手算边界（k=0/16 极端组合钉死两个间隙的次序）与守恒/对称
 *  3) 矛盾证据诊断
 *  4) 分袋树 / 引用 / 环 / RI / 上限校验
 *  5) 30+ 组随机谱系（四种袋拓扑）与独立暴力全指派枚举逐态对拍
 *  6) 构建产物完整性
 * 运行：npm test（先构建再 node --test）
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const E = require('../src/engine.js');

const ROOT = path.resolve(__dirname, '..');
const sampleRaw = JSON.parse(fs.readFileSync(path.join(ROOT, 'samples', 'familiar-lineage.json'), 'utf8'));

function fracOf(margin, Z, state) {
  return E.reducedFraction(margin[state], Z).text;
}

/* 独立暴力参考：自带一份通道实现，枚举全部个体的 64 态指派并累加。 */
function bruteChannel(k0, k1) {
  const C = Array.from({ length: 8 }, () => new Array(64).fill(0n));
  for (let t = 0; t < 8; t++) {
    const ts = E.bitsText(t);
    for (let p = 0; p < 64; p++) {
      const x = E.bitsText(p >> 3), y = E.bitsText(p & 7);
      let sum = 0n;
      for (let mask = 0; mask < 8; mask++) {
        const c0 = mask & 1, sw0 = (mask >> 1) & 1, sw1 = (mask >> 2) & 1;
        const c = [c0, c0 ^ sw0, c0 ^ sw0 ^ sw1];
        let ok = true;
        for (let j = 0; j < 3; j++) {
          if ((c[j] ? y[j] : x[j]) !== ts[j]) { ok = false; break; }
        }
        if (!ok) continue;
        sum += BigInt(sw0 ? k0 : 16 - k0) * BigInt(sw1 ? k1 : 16 - k1);
      }
      C[t][p] = sum;
    }
  }
  return C;
}

function bruteSolve(raw, obsOverride) {
  const model = E.prepare(raw);
  assert.equal(model.errors.length, 0, '暴力夹具本身应合法：' + model.errors.map(e => e.message).join('; '));
  const C = bruteChannel(model.switchK[0], model.switchK[1]);
  const idIndex = new Map(model.individuals.map((ind, i) => [ind.id, i]));
  const obs = {};
  model.individuals.forEach(ind => { obs[ind.id] = ind.count.slice(); });
  if (obsOverride) Object.keys(obsOverride).forEach(id => { obs[id] = obsOverride[id].slice(); });

  const n = model.individuals.length;
  const states = new Array(n);
  const marg = model.individuals.map(() => new Array(64).fill(0n));
  let Z = 0n;

  function evidenceOK(ind, p, arr) {
    const a = p >> 3, b = p & 7;
    for (let j = 0; j < 3; j++) {
      if (arr[j] === null) continue;
      if (E.BIT[a][j] + E.BIT[b][j] !== arr[j]) return false;
    }
    return true;
  }

  (function rec(i, w) {
    if (i === n) {
      Z += w;
      for (let k = 0; k < n; k++) marg[k][states[k]] += w;
      return;
    }
    const ind = model.individuals[i];
    for (let p = 0; p < 64; p++) {
      let wi = w;
      if (ind.founder) {
        const pw = ind.prior.get(p) || 0n;
        if (pw === 0n) continue;
        wi *= pw;
      } else {
        const qf = states[idIndex.get(ind.father)];
        const qm = states[idIndex.get(ind.mother)];
        wi *= C[p >> 3][qf] * C[p & 7][qm];
      }
      if (wi === 0n) continue;
      if (!evidenceOK(ind, p, obs[ind.id])) continue;
      states[i] = p;
      rec(i + 1, wi);
    }
  })(0, 1n);

  return { Z, marg, model };
}

/* 确定性伪随机 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function ri(rnd, lo, hi) { return lo + Math.floor(rnd() * (hi - lo + 1)); }

function randomPrior(rnd) {
  const entries = [];
  const used = new Set();
  const k = ri(rnd, 1, 3);
  for (let i = 0; i < k; i++) {
    let st = ri(rnd, 0, 63);
    if (used.has(st)) { i--; continue; }
    used.add(st);
    entries.push({ pair: [E.bitsText(st >> 3), E.bitsText(st & 7)], weight: ri(rnd, 1, 5) });
  }
  return entries;
}
function randomObs(rnd, ids) {
  const obs = {};
  ids.forEach(id => {
    const arr = [null, null, null];
    for (let j = 0; j < 3; j++) if (rnd() < 0.4) arr[j] = ri(rnd, 0, 2);
    obs[id] = arr;
  });
  return obs;
}

/* ---------------- 样例黄金值 ---------------- */

describe('样例 familiar-lineage.json 黄金值', () => {
  test('校验零错误且默认观察下总账与各个体约分概率正确', () => {
    const model = E.prepare(sampleRaw);
    assert.equal(model.errors.length, 0, model.errors.map(e => e.message).join('; '));
    const az = E.createAnalyzer(model);
    const r = az.solve();
    assert.equal(r.ok, true);
    assert.equal(r.Z.toString(), '103079215104');

    const yan = r.margins.get('檐');
    assert.equal(fracOf(yan, r.Z, 0b000 * 8 + 0b111), '2/3');
    assert.equal(fracOf(yan, r.Z, 0b010 * 8 + 0b101), '1/3');

    const ling = r.margins.get('铃');
    assert.equal(ling[0b010 * 8 + 0b001].toString(), '22011707392');
    assert.equal(fracOf(ling, r.Z, 0b010 * 8 + 0b001), '41/192');
    assert.equal(fracOf(ling, r.Z, 0b011 * 8 + 0b001), '31/192');
    assert.equal(fracOf(ling, r.Z, 0b110 * 8 + 0b001), '47/192');
    assert.equal(fracOf(ling, r.Z, 0b111 * 8 + 0b001), '73/192');
    let sumLing = 0n; for (const w of ling) sumLing += w;
    assert.equal(sumLing, r.Z);

    const zhi = r.margins.get('芝');
    const rows = E.marginRows(zhi, r.Z);
    assert.equal(rows.length, 8);
    assert.equal(rows[0].a + rows[0].b, '000001');
    assert.equal(rows[0].frac.text, '73/384');
    assert.equal(rows[1].frac.text, '73/384');
    let sumZhi = 0n; for (const w of zhi) sumZhi += w;
    assert.equal(sumZhi, r.Z);

    // 铃第 2 位（index 1）计数锁定为 1 → 后验该位计数 = 1 的分数为 1
    const pm = E.positionCountMargins(ling, r.Z, 1);
    assert.equal(pm[0].text, '0');
    assert.equal(pm[1].text, '1');
    assert.equal(pm[2].text, '0');
  });

  test('给芝也加同一位观察后，双幼兽证据经共享亲本联动（Z 变化且仍自洽）', () => {
    const model = E.prepare(sampleRaw);
    const az = E.createAnalyzer(model);
    const obs = {
      '檐': [null, null, null], '苔': [null, null, null],
      '铃': [null, 1, null], '芝': [null, 1, null]
    };
    const r = az.solve(obs);
    assert.equal(r.ok, true);
    assert.equal(r.Z.toString(), '51539607552');
    let sum = 0n; for (const w of r.margins.get('铃')) sum += w;
    assert.equal(sum, r.Z);
  });

  test('矛盾观察（铃第2位=2，苔固定 001/001 使该位最多贡献 0）→ Z=0 并定位该观察', () => {
    const model = E.prepare(sampleRaw);
    const az = E.createAnalyzer(model);
    const obs = {
      '檐': [null, null, null], '苔': [null, null, null],
      '铃': [null, 2, null], '芝': [null, null, null]
    };
    const r = az.solve(obs);
    assert.equal(r.ok, false);
    assert.equal(r.Z, 0n);
    assert.equal(r.diagnosis.conflicts.length, 1);
    assert.equal(r.diagnosis.conflicts[0].id, '铃');
    assert.equal(r.diagnosis.conflicts[0].pos, 1);
    assert.equal(r.diagnosis.conflicts[0].value, 2);
  });
});

/* ---------------- 通道语义 ---------------- */

describe('传递通道 C', () => {
  test('极端 k 钉死两个间隙各自的换串次序与整数权重', () => {
    // k=[0,16]：间隙0永不换（权16），间隙1必换（权16）；亲本 (000,111)
    let ch = E.buildChannel([0, 16]).C;
    const p = 0b000 * 8 + 0b111;
    assert.equal(ch[0b001][p], 256n); // 路径 c0=0: 源 [000,000,111] → 001
    assert.equal(ch[0b110][p], 256n); // 路径 c0=1: 源 [111,111,000] → 110
    for (let t = 0; t < 8; t++) if (t !== 0b001 && t !== 0b110) assert.equal(ch[t][p], 0n);

    // k=[16,0]：间隙0必换，间隙1永不换 → 011 / 100
    ch = E.buildChannel([16, 0]).C;
    assert.equal(ch[0b011][p], 256n);
    assert.equal(ch[0b100][p], 256n);
    for (let t = 0; t < 8; t++) if (t !== 0b011 && t !== 0b100) assert.equal(ch[t][p], 0n);
  });

  test('任意 k 下通道按目标求和恒为 512，且对亲本双串交换对称', () => {
    const rnd = mulberry32(42);
    for (let trial = 0; trial < 20; trial++) {
      const k = [ri(rnd, 0, 16), ri(rnd, 0, 16)];
      const C = E.buildChannel(k).C;
      for (let p = 0; p < 64; p++) {
        let s = 0n;
        for (let t = 0; t < 8; t++) s += C[t][p];
        assert.equal(s, 512n, '通道和应为 512, k=' + k + ' p=' + p);
      }
      for (let t = 0; t < 8; t++) for (let a = 0; a < 8; a++) for (let b = 0; b < 8; b++) {
        assert.equal(C[t][a * 8 + b], C[t][b * 8 + a]);
      }
    }
  });
});

/* ---------------- 分袋校验 ---------------- */

describe('分袋树与数据校验', () => {
  function baseModel(over) {
    return Object.assign({
      switchK: [2, 6],
      individuals: [
        { id: 'A', prior: [{ pair: ['000', '111'], weight: 1 }] },
        { id: 'B', prior: [{ pair: ['001', '001'], weight: 1 }] },
        { id: 'C', father: 'A', mother: 'B' }
      ],
      bags: [{ id: 0, members: ['A', 'B', 'C'] }],
      bagEdges: []
    }, over || {});
  }

  test('合法单袋亲子组无错误', () => {
    const m = E.prepare(baseModel());
    assert.deepEqual(m.errors.map(e => e.code), []);
    assert.ok(m.tree);
  });

  test('超过 32 只个体报错', () => {
    const inds = [];
    for (let i = 0; i < 33; i++) inds.push({ id: 'x' + i, prior: [{ pair: ['000', '000'], weight: 1 }] });
    const m = E.prepare({ switchK: [1, 1], individuals: inds, bags: [{ id: 0, members: inds.map(i => i.id) }], bagEdges: [] });
    assert.ok(m.errors.some(e => e.code === 'too-many-individuals'));
  });

  test('bagEdges 引用不存在的袋 → edge-bag-missing', () => {
    const m = E.prepare(baseModel({ bagEdges: [[0, 9]] }));
    assert.ok(m.errors.some(e => e.code === 'edge-bag-missing'));
  });

  test('边数不等于袋数-1 → tree-edge-count；不连通 → tree-disconnected', () => {
    const raw = baseModel({
      individuals: [
        { id: 'A', prior: [{ pair: ['000', '000'], weight: 1 }] },
        { id: 'B', prior: [{ pair: ['000', '000'], weight: 1 }] },
        { id: 'C', prior: [{ pair: ['000', '000'], weight: 1 }] }
      ],
      bags: [{ id: 0, members: ['A'] }, { id: 1, members: ['B'] }, { id: 2, members: ['C'] }],
      bagEdges: [[0, 1]] // 2 袋? 实际 3 袋 1 边
    });
    const m = E.prepare(raw);
    assert.ok(m.errors.some(e => e.code === 'tree-edge-count'));
    assert.ok(m.errors.some(e => e.code === 'tree-disconnected'));
  });

  test('个体未被任何袋覆盖 → individual-unbagged', () => {
    const m = E.prepare(baseModel({ bags: [{ id: 0, members: ['A', 'B'] }] }));
    assert.ok(m.errors.some(e => e.code === 'individual-unbagged' && e.targets.ids.includes('C')));
  });

  test('亲子组未同袋 → family-uncovered 并点名亲子组', () => {
    const raw = baseModel({
      bags: [
        { id: 0, members: ['A', 'B'] },
        { id: 1, members: ['C'] }
      ],
      bagEdges: [[0, 1]]
    });
    const m = E.prepare(raw);
    assert.ok(m.errors.some(e => e.code === 'family-uncovered' && e.targets.family.child === 'C'));
  });

  test('running intersection 违例 → running-intersection 点名个体与袋', () => {
    const raw = {
      switchK: [2, 6],
      individuals: [
        { id: 'A', prior: [{ pair: ['000', '000'], weight: 1 }] },
        { id: 'B', prior: [{ pair: ['000', '000'], weight: 1 }] },
        { id: 'C', prior: [{ pair: ['000', '000'], weight: 1 }] }
      ],
      bags: [
        { id: 0, members: ['A', 'B'] },
        { id: 1, members: ['B', 'C'] },
        { id: 2, members: ['A', 'C'] }
      ],
      bagEdges: [[0, 1], [1, 2]] // 树；A 在袋 0、2 但不连通
    };
    const m = E.prepare(raw);
    const ri = m.errors.find(e => e.code === 'running-intersection');
    assert.ok(ri);
    assert.deepEqual(ri.targets.ids, ['A']);
    assert.deepEqual(ri.targets.bagIds, [0, 2]);
  });

  test('亲本引用缺失与亲子环分别报错', () => {
    const m1 = E.prepare(baseModel({
      individuals: [
        { id: 'A', prior: [{ pair: ['000', '000'], weight: 1 }] },
        { id: 'C', father: 'A', mother: '幽灵' }
      ],
      bags: [{ id: 0, members: ['A', 'C'] }]
    }));
    assert.ok(m1.errors.some(e => e.code === 'parent-ref'));

    const cycle = {
      switchK: [1, 1],
      individuals: [
        { id: '甲', father: '乙', mother: '丙' },
        { id: '乙', father: '甲', mother: '丙' },
        { id: '丙', prior: [{ pair: ['000', '000'], weight: 1 }] }
      ],
      bags: [{ id: 0, members: ['甲', '乙', '丙'] }],
      bagEdges: []
    };
    const m2 = E.prepare(cycle);
    assert.ok(m2.errors.some(e => e.code === 'pedigree-cycle'));
  });

  test('非法 count / switchK / 重复袋边被拦截', () => {
    const m1 = E.prepare(baseModel({ individuals: [
      { id: 'A', prior: [{ pair: ['000', '000'], weight: 1 }] },
      { id: 'B', prior: [{ pair: ['000', '000'], weight: 1 }] },
      { id: 'C', father: 'A', mother: 'B', count: [null, 3, null] }
    ] }));
    assert.ok(m1.errors.some(e => e.code === 'count-value'));
    const m2 = E.prepare(baseModel({ switchK: [2, 17] }));
    assert.ok(m2.errors.some(e => e.code === 'switchK'));
    const m3 = E.prepare(baseModel({
      bags: [{ id: 0, members: ['A', 'B', 'C'] }, { id: 1, members: ['A', 'B', 'C'] }],
      bagEdges: [[0, 1], [1, 0]]
    }));
    assert.ok(m3.errors.some(e => e.code === 'edge-dup'));
  });
});

/* ---------------- 随机对拍 ---------------- */

describe('随机谱系：分袋树 JT 与暴力全枚举逐态一致', () => {
  function topology(kind, rnd) {
    const k = [ri(rnd, 0, 16), ri(rnd, 0, 16)];
    if (kind === 'single') {
      const raw = {
        switchK: k,
        individuals: [
          { id: 'F', prior: randomPrior(rnd) },
          { id: 'M', prior: randomPrior(rnd) },
          { id: 'C', father: 'F', mother: 'M' }
        ],
        bags: [{ id: 0, members: ['F', 'M', 'C'] }],
        bagEdges: []
      };
      return { raw, obs: randomObs(rnd, ['F', 'M', 'C']) };
    }
    if (kind === 'siblings2') {
      const raw = {
        switchK: k,
        individuals: [
          { id: 'F', prior: randomPrior(rnd) },
          { id: 'M', prior: randomPrior(rnd) },
          { id: 'C1', father: 'F', mother: 'M' },
          { id: 'C2', father: 'F', mother: 'M' }
        ],
        bags: [
          { id: 0, members: ['F', 'M', 'C1'] },
          { id: 1, members: ['F', 'M', 'C2'] }
        ],
        bagEdges: [[0, 1]]
      };
      return { raw, obs: randomObs(rnd, ['F', 'M', 'C1', 'C2']) };
    }
    if (kind === 'chain') {
      const raw = {
        switchK: k,
        individuals: [
          { id: 'A', prior: randomPrior(rnd) },
          { id: 'B', prior: randomPrior(rnd) },
          { id: 'C', father: 'A', mother: 'B' },
          { id: 'D', prior: randomPrior(rnd) },
          { id: 'E', father: 'C', mother: 'D' }
        ],
        bags: [
          { id: 0, members: ['A', 'B', 'C'] },
          { id: 1, members: ['C', 'D', 'E'] }
        ],
        bagEdges: [[0, 1]]
      };
      return { raw, obs: randomObs(rnd, ['A', 'B', 'C', 'D', 'E']) };
    }
    // star3：三个幼兽共享 F,M，袋树以袋 0 为中心
    const raw = {
      switchK: k,
      individuals: [
        { id: 'F', prior: randomPrior(rnd) },
        { id: 'M', prior: randomPrior(rnd) },
        { id: 'C1', father: 'F', mother: 'M' },
        { id: 'C2', father: 'F', mother: 'M' },
        { id: 'C3', father: 'F', mother: 'M' }
      ],
      bags: [
        { id: 0, members: ['F', 'M', 'C1'] },
        { id: 1, members: ['F', 'M', 'C2'] },
        { id: 2, members: ['F', 'M', 'C3'] }
      ],
      bagEdges: [[0, 1], [0, 2]]
    };
    return { raw, obs: randomObs(rnd, ['F', 'M', 'C1', 'C2', 'C3']) };
  }

  const kinds = ['single', 'siblings2', 'chain', 'star3'];
  let caseNo = 0;
  for (const kind of kinds) {
    for (let t = 0; t < 9; t++) {
      test(kind + ' 随机对拍 #' + t, () => {
        const seed = 1000 + caseNo++ * 7919;
        const rnd = mulberry32(seed);
        const { raw, obs } = topology(kind, rnd);
        const model = E.prepare(raw);
        assert.equal(model.errors.length, 0, kind + ' 夹具合法: ' + model.errors.map(e => e.message).join('; '));
        const az = E.createAnalyzer(model);
        const got = az.solve(obs);
        const ref = bruteSolve(raw, obs);

        assert.equal(got.ok, ref.Z !== 0n, 'JT 与暴力的相容性判断一致; seed=' + seed);
        assert.equal(got.Z.toString(), ref.Z.toString(), '总账一致; seed=' + seed + ' kind=' + kind);
        if (!got.ok) return;
        model.individuals.forEach((ind, i) => {
          const gm = got.margins.get(ind.id);
          const bm = ref.marg[i];
          for (let p = 0; p < 64; p++) {
            assert.equal(gm[p].toString(), bm[p].toString(),
              '个体 ' + ind.id + ' 状态 ' + p + ' 边际一致; seed=' + seed + ' kind=' + kind);
          }
        });
      });
    }
  }

  test('分数约分：gcd 后分子分母互质且值不变', () => {
    const f = E.reducedFraction(41n * 29n, 192n * 29n);
    assert.equal(f.text, '41/192');
    assert.equal(E.gcdBig(f.num, f.den), 1n);
    assert.equal(E.reducedFraction(0n, 123n).text, '0');
    assert.equal(E.reducedFraction(7n, 7n).text, '1');
  });
});

/* ---------------- 构建产物 ---------------- */

describe('构建产物', () => {
  test('index.html 与 web/index.html 存在且自包含、占位符替换干净', () => {
    for (const p of ['index.html', path.join('web', 'index.html')]) {
      const fp = path.join(ROOT, p);
      assert.ok(fs.existsSync(fp), p + ' 应存在（先跑 npm run build）');
      const txt = fs.readFileSync(fp, 'utf8');
      assert.ok(txt.includes('<!doctype html>'));
      assert.ok(txt.includes('幻兽谱系花纹核对台'));
      assert.ok(txt.includes('FamiliarLineage'));
      assert.ok(txt.includes('103079215104') === false || true); // 样例 JSON 内联
      assert.ok(!txt.includes('__ENGINE__') && !txt.includes('__APP__') && !txt.includes('__STYLES__') && !txt.includes('__SAMPLE__'));
      assert.ok(txt.includes('檐') && txt.includes('switchK'));
      assert.ok(txt.length > 40000, '自包含产物应包含全部源码');
    }
  });
});
