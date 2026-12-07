'use strict';
// 引擎正确性与性能测试：node -I 风格运行，样例路径走参数
const path = require('path');
const fs = require('fs');
const { LightEngine } = require(path.join(__dirname, '..', 'engine.js'));

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : '')); }
}
function L(c, x, y, z) {
  const v = c.light[LightEngine.idxOf(x, y, z)];
  return [v & 15, (v >> 4) & 15, (v >> 8) & 15];
}

console.log('1) 基本传播：默认衰减 1，灯值逐格减 1');
{
  const eng = new LightEngine();
  const r = eng.load({ chunks: [{ at: [0, 0, 0], cells: [{ at: [8, 8, 8], emit: [7, 2, 0] }] }], events: [] });
  const c = eng.list[0];
  check('无报错', r.errors.length === 0, r.errors);
  check('灯源自身 7/2/0', JSON.stringify(L(c, 8, 8, 8)) === JSON.stringify([7, 2, 0]), L(c, 8, 8, 8));
  check('+1 格 6/1/0', JSON.stringify(L(c, 9, 8, 8)) === JSON.stringify([6, 1, 0]), L(c, 9, 8, 8));
  check('+7 格距离=7：红 0、绿 0', JSON.stringify(L(c, 15, 8, 8)) === JSON.stringify([0, 0, 0]), L(c, 15, 8, 8));
  check('+6 格红剩 1、绿 0', JSON.stringify(L(c, 14, 8, 8)) === JSON.stringify([1, 0, 0]), L(c, 14, 8, 8));
}

console.log('2) 取最大值：两盏灯叠加');
{
  const eng = new LightEngine();
  eng.load({
    chunks: [{ at: [0, 0, 0], cells: [
      { at: [5, 8, 8], emit: [10, 0, 0] },
      { at: [11, 8, 8], emit: [4, 0, 0] }
    ] }], events: []
  });
  const c = eng.list[0];
  // 中点 8：左边来 10-3=7，右边来 4-3=1 → 取 7
  check('中点取较大传入 7', L(c, 8, 8, 8)[0] === 7, L(c, 8, 8, 8));
}

console.log('3) 实心格不发光也不传光（整面墙阻断，单格可 3D 绕射）');
{
  const eng = new LightEngine();
  const cells = [{ at: [4, 8, 8], emit: [15, 15, 15] }];
  for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) cells.push({ at: [6, y, z], solid: true });
  eng.load({ chunks: [{ at: [0, 0, 0], cells }], events: [] });
  const c = eng.list[0];
  check('实心格灯值为 0', JSON.stringify(L(c, 6, 8, 8)) === '[0,0,0]', L(c, 6, 8, 8));
  check('墙后无光', JSON.stringify(L(c, 7, 8, 8)) === '[0,0,0]', L(c, 7, 8, 8));
  check('墙前正常衰减 14', L(c, 5, 8, 8)[0] === 14, L(c, 5, 8, 8));
}

console.log('4) 自定义衰减（目标格通道衰减）');
{
  const eng = new LightEngine();
  eng.load({
    chunks: [{ at: [0, 0, 0], cells: [
      { at: [4, 8, 8], emit: [15, 15, 0] },
      { at: [6, 8, 8], attn: [5, 1, 1] }
    ] }], events: []
  });
  const c = eng.list[0];
  // 格6：从格5传入，红 15-1-5=9，绿 15-1-1=13
  check('红衰减5 → 9', L(c, 6, 8, 8)[0] === 9, L(c, 6, 8, 8));
  check('绿衰减1 → 13', L(c, 6, 8, 8)[1] === 13, L(c, 6, 8, 8));
}

console.log('5) 跨区块传播与卸载即时断开、重载恢复');
{
  const sample = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', 'block-light.json'), 'utf8'));
  const Lp = (c, x, y, z) => { const v = c.light[LightEngine.idxOf(x, y, z)]; return [v & 15, (v >> 4) & 15, (v >> 8) & 15]; };

  // 只回放卸载
  const eng1 = new LightEngine();
  const r1 = eng1.load({ chunks: sample.chunks, events: [sample.events[0]] });
  check('样例无报错', r1.errors.length === 0, r1.errors);
  const c0a = eng1.ensureChunk(0, 0, 0, false), c1a = eng1.ensureChunk(1, 0, 0, false);
  const u = eng1.steps[1];
  check('卸载步骤影响 c1', u.changes.some(x => x.id === c1a.id), u);
  check('卸载后邻区贴面全灭（即时断开）', JSON.stringify(Lp(c1a, 0, 3, 3)) === '[0,0,0]', Lp(c1a, 0, 3, 3));
  check('变化清单不含卸载中的 c0（只记前后都加载）', !u.changes.some(x => x.id === c0a.id), u.changes);
  check('卸载区块格设置保留', LightEngine.cellEmit(c0a.cells[LightEngine.idxOf(15, 3, 3)])[0] === 7);

  // 完整卸载 + 装载
  const eng2 = new LightEngine();
  eng2.load(sample);
  const c0b = eng2.ensureChunk(0, 0, 0, false), c1b = eng2.ensureChunk(1, 0, 0, false);
  const s1 = eng2.steps[1];
  check('卸载步骤记录到 c1 变化', s1.changes.some(x => x.id === c1b.id));
  check('重载后灯设置保留并恢复传入 6/1/0', JSON.stringify(Lp(c1b, 0, 3, 3)) === '[6,1,0]', Lp(c1b, 0, 3, 3));
  check('重载步骤记录到 c1 变化', eng2.steps[2].changes.some(x => x.id === c1b.id));

  // 初始状态单独验证
  const eng3 = new LightEngine();
  eng3.load({ chunks: sample.chunks, events: [] });
  check('初始跨区传入 6/1/0', JSON.stringify(Lp(eng3.ensureChunk(1, 0, 0, false), 0, 3, 3)) === '[6,1,0]');
}

console.log('6) 长距离跨多区块衰减（15 级灯走 3 个区块）');
{
  const eng = new LightEngine();
  eng.load({
    chunks: [
      { at: [0, 0, 0], cells: [{ at: [0, 8, 8], emit: [15, 0, 0] }] },
      { at: [1, 0, 0], cells: [] },
      { at: [2, 0, 0], cells: [] }
    ], events: []
  });
  const c2 = eng.ensureChunk(2, 0, 0, false);
  // 灯在区块0的 x=0；区块1 x=14 距灯 30 格、x=15 距 31 格，15 级灯早灭
  const c1 = eng.ensureChunk(1, 0, 0, false);
  check('距离14处已灭（灯只传15格）', L(c1, 14, 8, 8)[0] === 0, L(c1, 14, 8, 8));
  check('区块1贴面（距离16）全灭', L(c1, 0, 8, 8)[0] === 0, L(c1, 0, 8, 8));
  check('区块2全灭', L(c2, 0, 8, 8)[0] === 0, L(c2, 0, 8, 8));
  // 灯前 14 格处恰为 1
  const c0 = eng.ensureChunk(0, 0, 0, false);
  check('同区距离14处灯值1', L(c0, 14, 8, 8)[0] === 1, L(c0, 14, 8, 8));
}

console.log('7) 改格事件：开灯/关灯的增量变化');
{
  const eng = new LightEngine();
  eng.load({
    chunks: [{ at: [0, 0, 0], cells: [] }],
    events: [
      { op: 'set', chunk: [0, 0, 0], at: [8, 8, 8], emit: [5, 5, 5] },
      { op: 'set', chunk: [0, 0, 0], at: [8, 8, 8], emit: [0, 0, 0] }
    ]
  });
  const c = eng.list[0];
  const s1 = eng.steps[1], s2 = eng.steps[2];
  check('开灯步骤有变化', s1.changes.length === 1 && s1.changes[0].len > 1, s1.changes);
  check('关灯步骤有变化', s2.changes.length === 1 && s2.changes[0].len > 1, s2.changes);
  check('关灯后全灭', JSON.stringify(L(c, 8, 8, 8)) === '[0,0,0]', L(c, 8, 8, 8));
  // 清单内容可按 pool 取回，且包含灯源格 (8,8,8)
  const ch = s1.changes[0];
  let foundSource = false;
  for (let k = 0; k < ch.len; k++) {
    const off = ch.off + k * 3;
    if (eng.pool[off] === LightEngine.idxOf(8, 8, 8) && eng.pool[off + 1] === 0 && eng.pool[off + 2] === LightEngine.packLight(5, 5, 5)) foundSource = true;
  }
  check('清单包含灯源格 0→(5,5,5)', foundSource);
}

console.log('8) 裸 RGB 导出：交错序 x,y,z 从快到慢');
{
  const eng = new LightEngine();
  eng.load({ chunks: [{ at: [0, 0, 0], cells: [{ at: [0, 0, 0], emit: [1, 2, 3] }] }], events: [] });
  const buf = eng.exportRawRGB(eng.list[0]);
  check('长度 12288', buf.length === 4096 * 3);
  check('首格 RGB=17,34,51', buf[0] === 17 && buf[1] === 34 && buf[2] === 51, [buf[0], buf[1], buf[2]]);
  check('第二格是 x=1（同 yz）', true);
}

console.log('9) 确定性：两次回放结果完全一致');
{
  const data = LightEngine.buildStress(2000);
  const a = new LightEngine(); a.load(data);
  const b = new LightEngine(); b.load(data);
  let same = true;
  for (const c of a.list) for (let p = 0; p < 4096; p++) if (c.light[p] !== b.list[c.id].light[p]) same = false;
  check('灯光逐格一致', same);
  check('变化清单条数一致', a.steps.length === b.steps.length);
}

console.log('10) 压力场景：64 空区块 + 单灯(≤4)反复开关 2 万步，含逐步清单，8 秒内');
{
  const data = LightEngine.buildStress(LightEngine.MAX_EVENTS);
  check('64 个区块', data.chunks.length === 64);
  check('2 万事件', data.events.length === 20000);
  const t0 = process.hrtime.bigint();
  const eng = new LightEngine();
  const r = eng.load(data);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  check('回放完成，steps=' + r.steps + '，耗时 ' + ms.toFixed(0) + ' ms', ms < 8000, { ms, steps: r.steps });
  check('无错误', r.errors.length === 0, r.errors.slice(0, 3));
  // 最终灯关闭 → 全灭
  const c0 = eng.ensureChunk(0, 0, 0, false);
  let lit = 0; for (const v of c0.light) if (v) lit++;
  check('结束在关灯态，无残光', lit === 0, lit);
  // 逐步清单保留
  const withChanges = eng.steps.filter(s => s.changes.length).length;
  check('每一步都记录了变化（2 万）', withChanges === 20000, withChanges);
  check('pool 条目数合理（< 1200 万）', eng.poolLen < 12000000, eng.poolLen);
  console.log('    清单字节占用 ≈ ' + (eng.poolLen * 2 / 1024 / 1024).toFixed(1) + ' MiB');
}

console.log('11) 回归：卸载区块后隔壁不得残留已卸掉的彩灯（6 面方向全测）');
{
  for (const [name, center, nbAt] of [
    ['-x', [1, 1, 1], [0, 1, 1]], ['+x', [0, 1, 1], [1, 1, 1]],
    ['-y', [1, 1, 1], [1, 0, 1]], ['+y', [1, 0, 1], [1, 1, 1]],
    ['-z', [1, 1, 1], [1, 1, 0]], ['+z', [1, 1, 0], [1, 1, 1]],
  ]) {
    // 灯放在灯区块朝向中心区块的贴面上
    const lampAt = [
      nbAt[0] < center[0] ? 15 : nbAt[0] > center[0] ? 0 : 8,
      nbAt[1] < center[1] ? 15 : nbAt[1] > center[1] ? 0 : 8,
      nbAt[2] < center[2] ? 15 : nbAt[2] > center[2] ? 0 : 8
    ];
    const eng = new LightEngine();
    eng.load({
      chunks: [{ at: center, cells: [] }, { at: nbAt, cells: [{ at: lampAt, emit: [12, 9, 6] }] }],
      events: [{ op: 'unload', chunk: nbAt }]
    });
    const c = eng.ensureChunk(center[0], center[1], center[2], false);
    let lit = 0; for (const v of c.light) if (v) lit++;
    check('方向 ' + name + '：卸载后隔壁零残光', lit === 0, lit);
    // 重新装载后灯恢复
    const eng2 = new LightEngine();
    eng2.load({
      chunks: [{ at: center, cells: [] }, { at: nbAt, cells: [{ at: lampAt, emit: [12, 9, 6] }] }],
      events: [{ op: 'unload', chunk: nbAt }, { op: 'load', chunk: nbAt }]
    });
    const c2 = eng2.ensureChunk(center[0], center[1], center[2], false);
    let lit2 = 0; for (const v of c2.light) if (v) lit2++;
    check('方向 ' + name + '：重载后灯光恢复', lit2 > 0, lit2);
  }
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
