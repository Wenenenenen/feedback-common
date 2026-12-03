// tests/engine.test.js — Node 直跑：node tests/engine.test.js
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const E = require(path.join(__dirname, '..', 'src', 'engine.js'));

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok -', name); }
  catch (e) { console.error('FAIL -', name, '\n   ', e.message); process.exitCode = 1; }
}
function norm(data) { return E.normalize(data); }
function grid(model, root, win) {
  const r = E.renderWindow(model, root, win);
  const out = [];
  for (let y = 0; y < r.height; y++) {
    const row = [];
    for (let x = 0; x < r.width; x++) {
      const k = r.kinds[y * r.width + x];
      row.push(k === E.KIND.BLANK ? '.' : k === E.KIND.ERASE ? 'X' : r.palette[r.colorIdx[y * r.width + x]]);
    }
    out.push(row.join(' '));
  }
  return { text: out.join('\n'), result: r };
}

// ------------------------------------------------------------- 1. 样本文件
test('样本：hall/booth 镜像+旋转+多层擦除结果', () => {
  const data = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', 'nested-tile-crop.json'), 'utf8'));
  const v = norm(data);
  assert.deepStrictEqual(v.errors, [], v.errors.map(e => e.message).join('; '));
  const { text } = grid(v.model, 'hall', data.crop);
  // paint(3,1) 红；booth 经 (mirrorX=false, q=1, origin=(3,1))：
  //  erase(0,0)->(-0,-0)+(3,1)=(3,1)；teal(1,0)->(3,2)
  assert.strictEqual(text, [
    '. . . . . .',
    '. . . X . .',
    '. . . #2a7585 . .',
    '. . . . . .'
  ].join('\n'));
});

// ------------------------------------------------------------- 2. 八种二面角变换
// 子房 2x2：A=erase(0,0), B=paint(1,0), C=paint(0,1), D=paint(1,1)
// 父房 4x4，origin 统一 (1,1)，只看子房落点 2x2
function dihedral(mirror, q) {
  const data = {
    root: 'p',
    rooms: [
      { id: 'p', bounds: [0, 0, 4, 4], records: [
        { op: 'ref', room: 'c', origin: [1, 1], mirrorX: mirror, quarterTurns: q }
      ]},
      { id: 'c', bounds: [0, 0, 2, 2], records: [
        { op: 'erase', x: 0, y: 0 },
        { op: 'paint', x: 1, y: 0, color: '#100000' },
        { op: 'paint', x: 0, y: 1, color: '#200000' },
        { op: 'paint', x: 1, y: 1, color: '#300000' }
      ]}
    ]
  };
  const v = norm(data);
  assert.deepStrictEqual(v.errors, [], v.errors.map(e => e.message).join('; '));
  const r = E.renderWindow(v.model, 'p', [0, 0, 4, 4]);
  // 期望映射：先 x->-x，再 R^q，再 +(1,1)
  const labels = { '0,0': 'X', '1,0': 'B', '0,1': 'C', '1,1': 'D' };
  const expect = {};
  for (const [key, lab] of Object.entries(labels)) {
    let [x, y] = key.split(',').map(Number);
    if (mirror) x = -x;
    for (let i = 0; i < q; i++) { const nx = -y, ny = x; x = nx; y = ny; }
    x += 1; y += 1;
    expect[`${x},${y}`] = lab;
  }
  const got = {};
  for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) {
    const k = r.kinds[y * 4 + x];
    if (k === E.KIND.BLANK) continue;
    got[`${x},${y}`] = k === E.KIND.ERASE ? 'X' :
      ({ '#100000': 'B', '#200000': 'C', '#300000': 'D' })[r.palette[r.colorIdx[y * 4 + x]]];
  }
  assert.deepStrictEqual(got, expect);
}
for (const m of [false, true]) for (let q = 0; q < 4; q++) {
  test(`二面角 mirrorX=${m} q=${q}`, () => dihedral(m, q));
}

// ------------------------------------------------------------- 3. 半开框 w/h
test('半开裁框 w/h 与不含上界', () => {
  const data = { root: 'r', rooms: [{ id: 'r', bounds: [0, 0, 3, 3], records: [
    { op: 'paint', x: 0, y: 0, w: 2, h: 2, color: '#ffffff' },
    { op: 'erase', x: 2, y: 2 }
  ]}]};
  const v = norm(data);
  assert.deepStrictEqual(v.errors, []);
  const { text } = grid(v.model, 'r', [0, 0, 3, 3]);
  assert.strictEqual(text, ['#ffffff #ffffff .', '#ffffff #ffffff .', '. . X'].join('\n'));
});

// ------------------------------------------------------------- 4. 擦除经多层引用保留
test('擦除作用穿透两层引用并盖掉父层底色', () => {
  const data = { root: 'a', rooms: [
    { id: 'a', bounds: [0, 0, 2, 1], records: [
      { op: 'paint', x: 0, y: 0, w: 2, h: 1, color: '#aaaaaa' },
      { op: 'ref', room: 'b', origin: [0, 0] }
    ]},
    { id: 'b', bounds: [0, 0, 1, 1], records: [
      { op: 'ref', room: 'c', origin: [0, 0] }
    ]},
    { id: 'c', bounds: [0, 0, 1, 1], records: [
      { op: 'erase', x: 0, y: 0 }
    ]}
  ]};
  const v = norm(data);
  assert.deepStrictEqual(v.errors, []);
  const { text } = grid(v.model, 'a', [0, 0, 2, 1]);
  assert.strictEqual(text, 'X #aaaaaa');
});

// ------------------------------------------------------------- 5. 着色/擦除盖引用
test('同层后放的 paint/erase 覆盖 ref 内容；blank 不覆盖', () => {
  const data = { root: 'a', rooms: [
    { id: 'a', bounds: [0, 0, 3, 1], records: [
      { op: 'ref', room: 'b', origin: [0, 0] },          // 三格红
      { op: 'erase', x: 1, y: 0 },                        // 盖掉中间
      { op: 'paint', x: 2, y: 0, color: '#00ff00' }       // 盖掉右边
    ]},
    { id: 'b', bounds: [0, 0, 3, 1], records: [
      { op: 'paint', x: 0, y: 0, w: 3, h: 1, color: '#ff0000' }
    ]}
  ]};
  const v = norm(data);
  assert.deepStrictEqual(v.errors, []);
  const { text } = grid(v.model, 'a', [0, 0, 3, 1]);
  assert.strictEqual(text, '#ff0000 X #00ff00');
});

// ------------------------------------------------------------- 6. 子层 blank 不改写父层
test('子房空白透到底层（父层底色保留）', () => {
  const data = { root: 'a', rooms: [
    { id: 'a', bounds: [0, 0, 2, 1], records: [
      { op: 'paint', x: 0, y: 0, w: 2, h: 1, color: '#123456' },
      { op: 'ref', room: 'b', origin: [0, 0] }
    ]},
    { id: 'b', bounds: [0, 0, 2, 1], records: [
      { op: 'paint', x: 0, y: 0, color: '#654321' }
    ]}
  ]};
  const v = norm(data);
  const { text } = grid(v.model, 'a', [0, 0, 2, 1]);
  assert.strictEqual(text, '#654321 #123456');
});

// ------------------------------------------------------------- 7. 循环检测
test('自引用 / 双环 / 三环均报 cycle 且渲染不死循环', () => {
  const mk = (rooms) => norm({ root: 'a', rooms });
  let v = mk([
    { id: 'a', bounds: [0, 0, 1, 1], records: [{ op: 'ref', room: 'a', origin: [0, 0] }] }
  ]);
  assert.ok(v.errors.some(e => e.code === 'cycle' && e.room === 'a' && e.record === 0));
  E.renderWindow(v.model, 'a', [0, 0, 1, 1]); // 不卡死

  v = mk([
    { id: 'a', bounds: [0, 0, 1, 1], records: [{ op: 'ref', room: 'b', origin: [0, 0] }] },
    { id: 'b', bounds: [0, 0, 1, 1], records: [{ op: 'ref', room: 'a', origin: [0, 0] }] }
  ]);
  assert.ok(v.errors.some(e => e.code === 'cycle'));
  E.renderWindow(v.model, 'a', [0, 0, 1, 1]);

  v = mk([
    { id: 'a', bounds: [0, 0, 1, 1], records: [{ op: 'ref', room: 'b', origin: [0, 0] }] },
    { id: 'b', bounds: [0, 0, 1, 1], records: [{ op: 'ref', room: 'c', origin: [0, 0] }] },
    { id: 'c', bounds: [0, 0, 1, 1], records: [{ op: 'ref', room: 'a', origin: [0, 0] }] }
  ]);
  const cyc = v.errors.find(e => e.code === 'cycle');
  assert.ok(cyc && /records\[0\]/.test(cyc.message) && cyc.message.includes('"b"'));
  E.renderWindow(v.model, 'a', [0, 0, 1, 1]);
});

// ------------------------------------------------------------- 8. 裁框越界
test('paint 越界与 ref 变换后越界均指出记录', () => {
  let v = norm({ root: 'a', rooms: [
    { id: 'a', bounds: [0, 0, 2, 2], records: [{ op: 'paint', x: 1, y: 1, w: 2, h: 1, color: '#fff' }] }
  ]});
  let e = v.errors.find(x => x.code === 'out-of-bounds');
  assert.ok(e && e.room === 'a' && e.record === 0);

  v = norm({ root: 'a', rooms: [
    { id: 'a', bounds: [0, 0, 2, 2], records: [
      { op: 'ref', room: 'b', origin: [1, 1], quarterTurns: 1 }
    ]},
    { id: 'b', bounds: [0, 0, 2, 2], records: [] }
  ]});
  // b 的 q1 裁框 [1-1,1+0,1+1,1+2)=[0,1,2,3)，y1=3 越界
  e = v.errors.find(x => x.code === 'out-of-bounds');
  assert.ok(e && e.record === 0 && /3/.test(e.message));
});

// ------------------------------------------------------------- 9. 同层引用重叠
test('同层引用裁框重叠被检出，paint 与 ref 重叠不报错', () => {
  const v = norm({ root: 'a', rooms: [
    { id: 'a', bounds: [0, 0, 4, 1], records: [
      { op: 'ref', room: 'b', origin: [0, 0] },
      { op: 'ref', room: 'b', origin: [1, 0] }
    ]},
    { id: 'b', bounds: [0, 0, 2, 1], records: [] }
  ]});
  const e = v.errors.find(x => x.code === 'overlap');
  assert.ok(e && e.record === 0 && e.extraIndex === 1);

  const ok = norm({ root: 'a', rooms: [
    { id: 'a', bounds: [0, 0, 2, 1], records: [
      { op: 'paint', x: 0, y: 0, w: 2, h: 1, color: '#000' },
      { op: 'ref', room: 'b', origin: [0, 0] }
    ]},
    { id: 'b', bounds: [0, 0, 2, 1], records: [] }
  ]});
  assert.deepStrictEqual(ok.errors, []);
});

// ------------------------------------------------------------- 10. 缺失引用 / 根
test('缺失引用与缺失根模板', () => {
  const v = norm({ root: 'a', rooms: [
    { id: 'a', bounds: [0, 0, 1, 1], records: [{ op: 'ref', room: 'x', origin: [0, 0] }] }
  ]});
  assert.ok(v.errors.some(e => e.code === 'missing-ref' && e.record === 0));
  E.renderWindow(v.model, 'a', [0, 0, 1, 1]); // 跳过坏引用，不崩

  const v2 = norm({ root: 'nope', rooms: [{ id: 'a', bounds: [0, 0, 1, 1], records: [] }] });
  assert.ok(v2.errors.some(e => e.code === 'missing-root'));
});

// ------------------------------------------------------------- 11. 1e12 大坐标
test('根图边长 1e12 量级坐标可求值', () => {
  const B = 1e12;
  const v = norm({ root: 'a', rooms: [
    { id: 'a', bounds: [0, 0, B + 2, B + 2], records: [
      { op: 'paint', x: B - 2, y: B - 2, color: '#abcdef' },
      { op: 'ref', room: 'b', origin: [B - 1, B - 1], mirrorX: true, quarterTurns: 3 }
    ]},
    { id: 'b', bounds: [0, 0, 2, 2], records: [
      { op: 'erase', x: 0, y: 0 }
    ]}
  ]});
  assert.deepStrictEqual(v.errors, [], v.errors.map(e => e.message).join('; '));
  const win = [B - 2, B - 2, B, B];
  const r = E.renderWindow(v.model, 'a', win);
  // mirror=true,q=3: (x,y)->(y+tx, x+ty)；erase(0,0)->(B-1,B-1)，窗内索引 3
  assert.strictEqual(r.kinds[3], E.KIND.ERASE);
  // 窗内索引 0 是 paint 底色
  assert.strictEqual(r.kinds[0], E.KIND.COLOR);
  assert.strictEqual(r.palette[r.colorIdx[0]], '#abcdef');
});

// ------------------------------------------------------------- 12. trace 与 render 逐格一致
test('tracePoint 结果与栅格化逐格一致（含来源链）', () => {
  const data = { root: 'a', rooms: [
    { id: 'a', bounds: [0, 0, 4, 4], records: [
      { op: 'paint', x: 0, y: 0, w: 4, h: 4, color: '#111111' },
      { op: 'ref', room: 'b', origin: [1, 1], mirrorX: true, quarterTurns: 2 },
      { op: 'paint', x: 3, y: 3, color: '#222222' }
    ]},
    { id: 'b', bounds: [0, 0, 2, 2], records: [
      { op: 'erase', x: 0, y: 0 },
      { op: 'paint', x: 1, y: 1, color: '#333333' },
      { op: 'ref', room: 'c', origin: [0, 0] }
    ]},
    { id: 'c', bounds: [0, 0, 1, 1], records: [{ op: 'erase', x: 0, y: 0 }] }
  ]};
  const v = norm(data);
  assert.deepStrictEqual(v.errors, []);
  const win = [0, 0, 4, 4];
  const r = E.renderWindow(v.model, 'a', win);
  for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) {
    const t = E.tracePoint(v.model, 'a', x, y);
    const k = r.kinds[y * 4 + x];
    assert.strictEqual(t.outcome.kind, E.KIND_NAME[k], `cell ${x},${y} kind`);
    if (k === E.KIND.COLOR) {
      assert.strictEqual(t.outcome.color, r.palette[r.colorIdx[y * 4 + x]], `cell ${x},${y} color`);
      assert.ok(t.winner && t.winnerChain.length >= 1);
    }
    if (k === E.KIND.ERASE) assert.strictEqual(t.winner.op, 'erase');
    if (k === E.KIND.BLANK) assert.strictEqual(t.winner, null);
  }
  // 具体一条链：(1,1) 处 b 的 erase 再经 c erase——胜利者应在 c records[0]
  const t = E.tracePoint(v.model, 'a', 1, 1);
  assert.strictEqual(t.outcome.kind, 'erase');
  assert.deepStrictEqual(t.winnerChain.map(s => `${s.room}[${s.record}]`), ['a[1]', 'b[2]', 'c[0]']);
});

// ------------------------------------------------------------- 13. 上限与窗尺寸
test('512 模板 / 6 万记录上限与 256 窗边长限制', () => {
  const rooms = [];
  for (let i = 0; i < 513; i++) rooms.push({ id: `r${i}`, bounds: [0, 0, 1, 1], records: [] });
  rooms[0].records.push({ op: 'paint', x: 0, y: 0, color: '#000' });
  let v = norm({ root: 'r0', rooms });
  assert.ok(v.errors.some(e => e.code === 'limit' && /512/.test(e.message)));

  const many = [{ id: 'r0', bounds: [0, 0, 1, 1], records:
    Array.from({ length: 60001 }, () => ({ op: 'erase', x: 0, y: 0 })) }];
  v = norm({ root: 'r0', rooms: many });
  assert.ok(v.errors.some(e => e.code === 'limit' && /60000/.test(e.message)));

  v = norm({ root: 'r0', rooms: [{ id: 'r0', bounds: [0, 0, 1, 1], records: [] }] });
  assert.throws(() => E.renderWindow(v.model, 'r0', [0, 0, 257, 1]));
});

// ------------------------------------------------------------- 14. collectRefs 叠加层
test('collectRefs 给出窗内引用框与循环标记', () => {
  const v = norm({ root: 'a', rooms: [
    { id: 'a', bounds: [0, 0, 3, 1], records: [
      { op: 'ref', room: 'b', origin: [0, 0] },
      { op: 'ref', room: 'a', origin: [2, 0] }
    ]},
    { id: 'b', bounds: [0, 0, 2, 1], records: [] }
  ]});
  const refs = E.collectRefs(v.model, 'a', [0, 0, 3, 1]);
  assert.strictEqual(refs.length, 2);
  assert.deepStrictEqual(refs[0].box, [0, 0, 2, 1]);
  assert.strictEqual(refs[1].cyclic, true);
});

// ------------------------------------------------------------- 15. quarterTurns 负数与大数归一
test('负 quarterTurns 归一化与等效变换', () => {
  const mk = (q) => norm({ root: 'p', rooms: [
    { id: 'p', bounds: [0, 0, 2, 2], records: [
      { op: 'ref', room: 'c', origin: [0, 0], quarterTurns: q }
    ]},
    { id: 'c', bounds: [0, 0, 2, 2], records: [{ op: 'paint', x: 1, y: 0, color: '#010203' }] }
  ]});
  const a = E.renderWindow(mk(-3).model, 'p', [0, 0, 2, 2]);
  const b = E.renderWindow(mk(1).model, 'p', [0, 0, 2, 2]);
  assert.deepStrictEqual(Array.from(a.kinds), Array.from(b.kinds));
  assert.deepStrictEqual(Array.from(a.colorIdx), Array.from(b.colorIdx));
});

console.log(`\n${passed} 项测试通过`);
if (process.exitCode) console.error('存在失败用例');
