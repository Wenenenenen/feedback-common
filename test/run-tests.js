'use strict';
/*
 * relay-hold-zones 判分引擎测试：
 *   node test/run-tests.js
 * 覆盖出题验收点中的全部手算场景、样例、同队交接回归、随机对拍与满额性能。
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const S = require('../scoring.js');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('ok - ' + name); }
  catch (e) { console.error('FAIL - ' + name); console.error(e && e.stack || e); process.exitCode = 1; }
}

const frac = (r) => S.ratFrac(r);
const num = (r) => S.ratNum(r);
const eqFrac = (r, text) => assert.strictEqual(frac(r), text, `期望分数 ${text}，实际 ${frac(r)}`);
const byId = (result, id) => result.zones.find((z) => z.id === id);

// ---------------------------------------------------------------------------
// 验收点 2：精确入区/出区时刻 4/3、8/3；门槛 1、速率 3 → 得分 [7/3,8/3) 得 1 分
// ---------------------------------------------------------------------------
test('AP2 精确穿越：入区4/3 出区8/3，得分区间[7/3,8/3) 得1分', () => {
  const cfg = {
    zones: [{ id: 'Z', bounds: [0, 0, 1, 4], hold: 1, rate: 3 }],
    segments: [{ runner: '甲', team: '红', start: 0, end: 4, from: [-1, 1], to: [2, 1] }]
  };
  const r = S.computeScenario(cfg);
  assert.ok(r.ok, r.errors.join(';'));
  const z = byId(r, 'Z');
  assert.strictEqual(z.spells.length, 1);
  eqFrac(z.spells[0].a, '4/3');
  eqFrac(z.spells[0].b, '8/3');
  assert.strictEqual(z.pieces.length, 1);
  const p = z.pieces[0];
  eqFrac(p.start, '7/3');
  eqFrac(p.end, '8/3');
  eqFrac(p.duration, '1/3');
  eqFrac(p.points, '1');
  assert.strictEqual(num(p.points), 1);
  eqFrac(z.totals['红'], '1');
  eqFrac(r.teamTotalsView[0].points, '1');

  // 时刻查询：7/3 之前 0 分；7/3+1/6 处已得 1/2；8/3 处整段 1 分（右侧语义）
  const qBefore = S.queryAt(r, '7/3');
  assert.strictEqual(qBefore.zones[0].zoneTotalAtT.n, 0n);
  const qMid = S.queryAt(r, S.add(S.R('7/3'), S.R('1/6')));
  eqFrac(qMid.zones[0].zoneTotalAtT, '1/2');
  const qEnd = S.queryAt(r, '8/3');
  eqFrac(qEnd.zones[0].zoneTotalAtT, '1');
  assert.strictEqual(qEnd.zones[0].kind, 'empty'); // 8/3 右侧已出区
});

// ---------------------------------------------------------------------------
// 验收点 3：同刻跳位不补段、空缺缺席、贴排除边(x=右边界)不计在区
// ---------------------------------------------------------------------------
test('AP3 同刻跳位/三拍空缺/贴排除边均不计在区；贴 included 左边界算在区', () => {
  const cfg = {
    zones: [
      // 「边」左界为 x=1：贴最右边 x=4 的轨迹是排除边；跳位两段在 x<1 / x>4 外侧
      { id: '边', bounds: [1, 0, 4, 4], hold: 1, rate: 2 },
      // 「左沿」[0,4]：对照段沿最左边 x=0（半开含左边界）应全程在区
      { id: '左沿', bounds: [0, 0, 4, 4], hold: 1, rate: 2 }
    ],
    segments: [
      // 0..2 从区外左侧接近，但终点仍在 x=-0.5（第2拍前在区外）
      { runner: '丁', team: 'A', start: 0, end: 2, from: [-2, 1], to: [-0.5, 1] },
      // 第 2 拍同刻跳到区外右侧（两段独立，不插值穿越）
      { runner: '丁', team: 'A', start: 2, end: 4, from: [4.5, 1], to: [6, 1] },
      // 4..7 空缺三拍：没有任何段
      // 7..10 沿矩形最右边 x=4（排除边）纵向贴边
      { runner: '丁', team: 'A', start: 7, end: 10, from: [4, 0.5], to: [4, 3.5] },
      // 对照：7..10 沿最左边 x=0（半开区间含左边界）应算作全程在区
      { runner: '戊', team: 'B', start: 7, end: 10, from: [0, 0.5], to: [0, 3.5] }
    ]
  };
  const r = S.computeScenario(cfg);
  assert.ok(r.ok, r.errors.join(';'));
  const edge = byId(r, '边');
  assert.strictEqual(edge.spells.length, 0, '跳位与贴排除边不应产生在场拼写');
  assert.strictEqual(edge.pieces.length, 0);
  assert.deepStrictEqual(edge.totals, {});
  const left = byId(r, '左沿');
  assert.strictEqual(left.spells.length, 1);
  eqFrac(left.spells[0].a, '7');
  eqFrac(left.spells[0].b, '10');
  // 门槛 1、速率 2：[8,10) 得分 4
  assert.strictEqual(left.pieces.length, 1);
  eqFrac(left.pieces[0].start, '8');
  eqFrac(left.pieces[0].end, '10');
  eqFrac(left.pieces[0].points, '4');
});

// 孤立接触点：直线从角点 (0,0) 的两个外侧象限穿过，仅在 t=2 触及含内下角，
// 交集退化为单点，必须忽略（不产生拼写/得分/事件）；同队此前的正常占区不受影响。
test('孤立接触点（切线/角点）忽略且不影响相邻独占计时', () => {
  const cfg = {
    zones: [{ id: 'Z', bounds: [0, 0, 2, 2], hold: 1, rate: 1 }],
    segments: [
      // 0..2 静止在区内 (1,1)：拼写 [0,2)，A 连续独占
      { runner: '甲', team: 'A', start: 0, end: 2, from: [1, 1], to: [1, 1] },
      // 2..6 同刻跳到 (-1,1) 后沿 y=-x 方向走到 (1,-1)，仅在 t=4 经过角点 (0,0)
      { runner: '甲', team: 'A', start: 2, end: 6, from: [-1, 1], to: [1, -1] }
    ]
  };
  const r = S.computeScenario(cfg);
  assert.ok(r.ok, r.errors.join(';'));
  const z = byId(r, 'Z');
  // 只有第一段产生正时长拼写；第二段的单点接触被丢弃
  assert.strictEqual(z.spells.length, 1);
  eqFrac(z.spells[0].a, '0');
  eqFrac(z.spells[0].b, '2');
  // A 的连续独占 [0,2) 达门槛 1 → 得分 [1,2) 1 分；接触点不产生任何片段
  assert.strictEqual(z.pieces.length, 1);
  eqFrac(z.pieces[0].start, '1');
  eqFrac(z.pieces[0].end, '2');
  eqFrac(z.pieces[0].points, '1');

  // 单独的纯切线段：完全没有拼写与得分
  const onlyTangent = S.computeScenario({
    zones: [{ id: 'Z', bounds: [0, 0, 2, 2], hold: 1, rate: 1 }],
    segments: [{ runner: '丁', team: 'B', start: 0, end: 4, from: [-1, 1], to: [1, -1] }]
  });
  const zt = byId(onlyTangent, 'Z');
  assert.strictEqual(zt.spells.length, 0);
  assert.strictEqual(zt.pieces.length, 0);
  assert.deepStrictEqual(zt.states, []);
});

// ---------------------------------------------------------------------------
// 验收点 4：同队两人 [0,2)、[2,8) 无缝接续；B 在 [4,5) 加入；门槛3
// A 只在 [3,4) 得分；争夺后 [5,8) 重新累计，恰好到门槛但无正得分
// ---------------------------------------------------------------------------
test('AP4 同队交接接续；争夺清零且不沿用争夺前累计', () => {
  const cfg = {
    zones: [{ id: 'Z', bounds: [0, 0, 10, 10], hold: 3, rate: 1 }],
    segments: [
      { runner: 'A1', team: 'A', start: 0, end: 2, from: [1, 1], to: [1, 1] },
      { runner: 'A2', team: 'A', start: 2, end: 8, from: [2, 2], to: [2, 2] },
      { runner: 'B1', team: 'B', start: 4, end: 5, from: [3, 3], to: [3, 3] }
    ]
  };
  const r = S.computeScenario(cfg);
  assert.ok(r.ok, r.errors.join(';'));
  const z = byId(r, 'Z');

  // 状态区间：[0,2) 独A / [2,4) 独A / [4,5) 争夺 / [5,8) 独A
  const kinds = z.states.map((st) => `${frac(st.t0)}-${frac(st.t1)}:${st.kind}${st.uniqueTeam ? '=' + st.uniqueTeam : ''}`);
  assert.deepStrictEqual(kinds, ['0-2:unique=A', '2-4:unique=A', '4-5:contested', '5-8:unique=A']);

  // 两条 A 的连续计时段：[0,4) 被争夺切断；[5,8) 重新开始
  assert.strictEqual(z.streakRuns.length, 2);
  eqFrac(z.streakRuns[0].start, '0');
  eqFrac(z.streakRuns[0].end, '4');
  eqFrac(z.streakRuns[0].duration, '4');
  eqFrac(z.streakRuns[1].start, '5');
  eqFrac(z.streakRuns[1].end, '8');
  eqFrac(z.streakRuns[1].duration, '3');

  // 唯一得分片 [3,4)，1 分；B 从不得分
  assert.strictEqual(z.pieces.length, 1);
  assert.strictEqual(z.pieces[0].team, 'A');
  eqFrac(z.pieces[0].start, '3');
  eqFrac(z.pieces[0].end, '4');
  eqFrac(z.pieces[0].points, '1');
  assert.deepStrictEqual(Object.keys(z.totals).sort(), ['A']);
  eqFrac(z.totals.A, '1');

  // 时刻查询：T=3.5 时 A 连续进度 3.5（来自 [0,4) 那条），已得 0.5
  const q35 = S.queryAt(r, '7/2');
  const qz = q35.zones[0];
  assert.strictEqual(qz.kind, 'unique');
  assert.strictEqual(qz.uniqueTeam, 'A');
  eqFrac(qz.streak.acc, '7/2');
  assert.strictEqual(qz.streak.reached, true);
  eqFrac(qz.zoneTotalAtT, '1/2');
  // T=4 整：右侧已是争夺，[3,4) 的 1 分完整计入
  const q4 = S.queryAt(r, 4);
  assert.strictEqual(q4.zones[0].kind, 'contested');
  eqFrac(q4.zones[0].zoneTotalAtT, '1');
  // T=6：争夺后重新累计 1 拍，未达门槛 3，分数仍为 1
  const q6 = S.queryAt(r, 6);
  assert.strictEqual(q6.zones[0].kind, 'unique');
  eqFrac(q6.zones[0].streak.acc, '1');
  assert.strictEqual(q6.zones[0].streak.reached, false);
  eqFrac(q6.zones[0].zoneTotalAtT, '1');
  // T=8：恰好再达门槛但区间结束，无新增得分
  const q8 = S.queryAt(r, 8);
  assert.strictEqual(q8.zones[0].kind, 'empty');
  eqFrac(q8.zones[0].zoneTotalAtT, '1');

  // 每段得分归属：A2 段覆盖 [2,8]，其得分归属片 [3,4)（在 A2 在场期间）
  const a2rows = r.segmentRows.filter((row) => row.runner === 'A2');
  assert.strictEqual(a2rows.length, 1);
  eqFrac(a2rows[0].start, '3');
  eqFrac(a2rows[0].end, '4');
  eqFrac(a2rows[0].points, '1');
  assert.strictEqual(r.segmentRows.filter((row) => row.runner === 'A1').length, 0);
});

// 用户报告的 bug 回归：同队两人在边线同刻交接、位置连续（都在区内），
// 旧结算按选手/段重置会清掉连续时长；引擎必须接续并正常给分。
test('回归：同队边线无缝交接（同刻、位置相接）连续计时不被清', () => {
  const cfg = {
    zones: [{ id: '边线区', bounds: [0, 0, 10, 10], hold: 2, rate: 2 }],
    segments: [
      // 甲 [0,3] 从 (1,5) 走到交接点 (5,5)，全程区内
      { runner: '甲', team: '红', start: 0, end: 3, from: [1, 5], to: [5, 5] },
      // 乙 [3,7] 同刻从交接点 (5,5) 继续走到 (9,5)
      { runner: '乙', team: '红', start: 3, end: 7, from: [5, 5], to: [9, 5] }
    ]
  };
  const r = S.computeScenario(cfg);
  const z = byId(r, '边线区');
  assert.strictEqual(z.spells.length, 2);
  // 状态在 t=3 换拼写但队伍始终唯一：只有一条连续计时段 [0,7)
  assert.strictEqual(z.states.length, 2);
  assert.deepStrictEqual(z.states.map((st) => st.uniqueTeam), ['红', '红']);
  assert.strictEqual(z.streakRuns.length, 1);
  eqFrac(z.streakRuns[0].start, '0');
  eqFrac(z.streakRuns[0].end, '7');
  eqFrac(z.streakRuns[0].duration, '7');
  // 门槛2 → 得分 [2,7)，时长5，速率2 → 10 分；合并为一条连续得分区间
  assert.strictEqual(z.pieces.length, 2); // 按状态边界切成两片
  assert.strictEqual(z.scoreIntervals.length, 1); // 但合并成连续一段
  eqFrac(z.scoreIntervals[0].start, '2');
  eqFrac(z.scoreIntervals[0].end, '7');
  eqFrac(z.scoreIntervals[0].points, '10');
  eqFrac(z.totals['红'], '10');
  // 归属到两个选手段：甲得 [2,3) 1 拍*2=2；乙得 [3,7) 4 拍*2=8
  const jia = r.segmentRows.find((row) => row.runner === '甲');
  const yi = r.segmentRows.find((row) => row.runner === '乙');
  eqFrac(jia.start, '2'); eqFrac(jia.end, '3'); eqFrac(jia.points, '2');
  eqFrac(yi.start, '3'); eqFrac(yi.end, '7'); eqFrac(yi.points, '8');
});

// 同队交接但同刻跳位到区内另一处：仍接续（队伍层面），且两段各自几何独立
test('回归：同队同刻跳位（两端都在区内）仍接续', () => {
  const cfg = {
    zones: [{ id: 'Z', bounds: [0, 0, 10, 10], hold: 1, rate: 1 }],
    segments: [
      { runner: '甲', team: 'A', start: 0, end: 2, from: [1, 1], to: [2, 2] },
      { runner: '乙', team: 'A', start: 2, end: 4, from: [8, 8], to: [9, 9] }
    ]
  };
  const r = S.computeScenario(cfg);
  const z = byId(r, 'Z');
  assert.strictEqual(z.streakRuns.length, 1);
  eqFrac(z.streakRuns[0].duration, '4');
  // [1,4) 得分 3
  eqFrac(z.totals.A, '3');
});

// ---------------------------------------------------------------------------
// 验收点 5：两个重叠区独立计时；Z1 hold2 rate5 停留2拍→0；Z2 hold1 rate3→3
// ---------------------------------------------------------------------------
test('AP5 重叠区独立：Z1贡献0，Z2贡献3，计时不互相续接', () => {
  const cfg = {
    zones: [
      { id: 'Z1', bounds: [0, 0, 10, 10], hold: 2, rate: 5 },
      { id: 'Z2', bounds: [1, 1, 9, 9], hold: 1, rate: 3 }
    ],
    segments: [
      // A 在两区重叠内静止停留 [0,2]，第2拍跳走
      { runner: 'A1', team: 'A', start: 0, end: 2, from: [5, 5], to: [5, 5] },
      { runner: 'A1', team: 'A', start: 2, end: 3, from: [20, 20], to: [20, 20] }
    ]
  };
  const r = S.computeScenario(cfg);
  assert.ok(r.ok, r.errors.join(';'));
  const z1 = byId(r, 'Z1'), z2 = byId(r, 'Z2');
  assert.strictEqual(z1.pieces.length, 0);
  assert.deepStrictEqual(z1.totals, {});
  assert.strictEqual(z2.pieces.length, 1);
  eqFrac(z2.pieces[0].start, '1');
  eqFrac(z2.pieces[0].end, '2');
  eqFrac(z2.pieces[0].points, '3');
  // 跨区总分 = 3（不是 5*... 也不是两区计时相加）
  eqFrac(r.teamTotals.A, '3');
  const q = S.queryAt(r, 2);
  eqFrac(q.teams[0].points, '3');
});

// ---------------------------------------------------------------------------
// 随仓库样例：可导入、结构正确；样例中 [3,4) 红蓝图重叠属争夺，
// 双方独占段都恰好等于门槛，故全场得分为 0（精确边界语义），但状态/进度完整
// ---------------------------------------------------------------------------
test('仓库样例导入与精确语义核对', () => {
  const samplePath = path.join(__dirname, '..', 'samples', 'relay-hold-zones.json');
  const sample = JSON.parse(fs.readFileSync(samplePath, 'utf8'));
  const r = S.computeScenario(sample);
  assert.ok(r.ok, r.errors.join(';'));
  assert.strictEqual(r.source.zoneCount, 1);
  assert.strictEqual(r.source.segmentCount, 2);
  const z = r.zones[0];
  // 甲红拼写 [1,4)（t=1 入 x=0；段末 t=4 时 x=3 仍在区内）；
  // 乙蓝 x 从 2 到 5、dt=3，速度 1，t=5 穿过排除边 x=4，拼写 [3,5)。
  // 事件右側状态：[1,3) 独红 / [3,4) 红蓝争夺 / [4,5) 独蓝。
  const kinds = z.states.map((st) => `${frac(st.t0)}-${frac(st.t1)}:${st.kind}${st.uniqueTeam ? '=' + st.uniqueTeam : ''}`);
  assert.deepStrictEqual(kinds, ['1-3:unique=红', '3-4:contested', '4-5:unique=蓝']);
  assert.strictEqual(z.pieces.length, 0, '红独占恰为 hold=2（末端达门槛无正段）；蓝独占 [4,5) 仅 1 拍');
  // 进度查询：t=2.5 红连续 1.5/2；t=4.5 蓝连续 0.5/2
  const qRed = S.queryAt(r, 2.5).zones[0];
  assert.strictEqual(qRed.uniqueTeam, '红');
  eqFrac(qRed.streak.acc, '3/2');
  const qBlue = S.queryAt(r, 4.5).zones[0];
  assert.strictEqual(qBlue.uniqueTeam, '蓝');
  eqFrac(qBlue.streak.acc, '1/2');
  // t=5 整：蓝拼写恰在此时结束（右侧已空），连续段闭合于 5
  const qAt5 = S.queryAt(r, 5).zones[0];
  assert.strictEqual(qAt5.kind, 'empty');
  assert.strictEqual(qAt5.streak, null);
});

// ---------------------------------------------------------------------------
// 随机对拍：独立的「关键时刻切片 + 中点判定」参考实现
// ---------------------------------------------------------------------------
function oracle(cfg) {
  const zones = cfg.zones.map((z) => ({
    id: z.id,
    x0: S.R(z.bounds[0]), y0: S.R(z.bounds[1]), x1: S.R(z.bounds[2]), y1: S.R(z.bounds[3]),
    hold: S.R(z.hold), rate: S.R(z.rate)
  }));
  const segs = cfg.segments.map((s) => ({
    team: String(s.team), runner: String(s.runner),
    s: S.R(s.start), e: S.R(s.end),
    fx: S.R(s.from[0]), fy: S.R(s.from[1]), tx: S.R(s.to[0]), ty: S.R(s.to[1])
  }));
  const out = {};
  zones.forEach((z, zi) => {
    // 关键时刻：段起止 + 每段与四条边界的坐标相等时刻（裁剪到段范围）
    const times = new Map();
    const addT = (t) => times.set(S.ratFrac(t), t);
    segs.forEach((sg) => {
      addT(sg.s); addT(sg.e);
      const dt = S.sub(sg.e, sg.s);
      [[sg.fx, sg.tx, z.x0], [sg.fx, sg.tx, z.x1], [sg.fy, sg.ty, z.y0], [sg.fy, sg.ty, z.y1]].forEach(([c0, c1, q]) => {
        const dc = S.sub(c1, c0);
        if (S.cmpRat(dc, S.R(0)) === 0) return;
        const u = S.div(S.sub(q, c0), dc);
        if (S.cmpRat(u, S.R(0)) >= 0 && S.cmpRat(u, S.R(1)) <= 0) {
          addT(S.add(sg.s, S.mul(dt, u)));
        }
      });
    });
    const ts = Array.from(times.values()).sort(S.cmpRat);
    // 每个相邻切片取中点，直接做半开包含判定
    const slices = [];
    for (let i = 0; i + 1 < ts.length; i++) {
      const l = ts[i], r = ts[i + 1];
      if (S.cmpRat(r, l) <= 0) continue;
      const mid = S.div(S.add(l, r), S.R(2));
      const teams = new Set();
      const runners = [];
      segs.forEach((sg) => {
        if (S.cmpRat(mid, sg.s) < 0 || S.cmpRat(mid, sg.e) >= 0) return; // 段外缺席（右端点属事件侧）
        const u = S.div(S.sub(mid, sg.s), S.sub(sg.e, sg.s));
        const x = S.add(sg.fx, S.mul(S.sub(sg.tx, sg.fx), u));
        const y = S.add(sg.fy, S.mul(S.sub(sg.ty, sg.fy), u));
        const inside = S.cmpRat(x, z.x0) >= 0 && S.cmpRat(x, z.x1) < 0 &&
                       S.cmpRat(y, z.y0) >= 0 && S.cmpRat(y, z.y1) < 0;
        if (inside) { teams.add(sg.team); if (!runners.includes(sg.runner)) runners.push(sg.runner); }
      });
      const kind = teams.size === 0 ? 'empty' : teams.size === 1 ? 'unique' : 'contested';
      const team = kind === 'unique' ? Array.from(teams)[0] : null;
      slices.push({ l, r, kind, team });
    }
    // 独立状态机（与引擎同规则，直接在切片上积分）
    const rawPieces = [];
    let curTeam = null, curAcc = S.R(0);
    slices.forEach((sl) => {
      const d = S.sub(sl.r, sl.l);
      if (sl.kind === 'unique') {
        if (curTeam !== sl.team) { curTeam = sl.team; curAcc = S.R(0); }
        const acc0 = curAcc, acc1 = S.add(acc0, d);
        if (S.cmpRat(acc1, z.hold) >= 0) {
          const ss = S.cmpRat(acc0, z.hold) >= 0 ? sl.l : S.add(sl.l, S.sub(z.hold, acc0));
          if (S.cmpRat(ss, sl.r) < 0) {
            const dur = S.sub(sl.r, ss);
            rawPieces.push({ team: sl.team, start: ss, end: sl.r, points: S.mul(z.rate, dur) });
          }
        }
        curAcc = acc1;
      } else {
        curTeam = null; curAcc = S.R(0);
      }
    });
    // 合并相邻同队得分片（预言机切片可能被无关段端点切得更细）
    rawPieces.sort((a, b) => S.cmpRat(a.start, b.start));
    const merged = [];
    rawPieces.forEach((p) => {
      const last = merged[merged.length - 1];
      if (last && last.team === p.team && S.eqRat(last.end, p.start)) {
        last.end = p.end; last.points = S.add(last.points, p.points);
      } else merged.push({ team: p.team, start: p.start, end: p.end, points: p.points });
    });
    out[z.id] = merged.map((p) => ({
      team: p.team, start: S.ratFrac(p.start), end: S.ratFrac(p.end), points: S.ratFrac(p.points)
    }));
    out[z.id + '__totals'] = merged.reduce((acc, p) => {
      acc[p.team] = S.ratFrac(S.add(acc[p.team] ? S.R(acc[p.team]) : S.R(0), p.points));
      return acc;
    }, {});
  });
  return out;
}

test('随机小场景与独立切片预言机全部一致（120 组）', () => {
  let seed = 20261204;
  const rand = (n) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
  const teamNames = ['A', 'B', '红', '蓝'];
  for (let trial = 0; trial < 120; trial++) {
    const nz = 1 + rand(3);
    const zones = [];
    for (let zi = 0; zi < nz; zi++) {
      const x0 = rand(6), y0 = rand(6);
      const w = 1 + rand(5), h = 1 + rand(5);
      zones.push({ id: 'Z' + zi, bounds: [x0, y0, x0 + w, y0 + h], hold: rand(4), rate: 1 + rand(3) });
    }
    const ns = 1 + rand(14);
    const segments = [];
    for (let i = 0; i < ns; i++) {
      const st = rand(12);
      const en = st + 1 + rand(6);
      // 坐标取 -2..12，允许贴边/穿角/跳位
      const fx = -2 + rand(15), fy = -2 + rand(15);
      const tx = -2 + rand(15), ty = -2 + rand(15);
      segments.push({
        runner: 'R' + (i % 5), team: teamNames[rand(teamNames.length)],
        start: st, end: en, from: [fx, fy], to: [tx, ty]
      });
    }
    const cfg = { zones, segments };
    const r = S.computeScenario(cfg);
    if (!r.ok) throw new Error('trial ' + trial + ' 计算失败: ' + r.errors.join(';'));
    const expected = oracle(cfg);
    zones.forEach((z) => {
      const got = byId(r, z.id).scoreIntervals.map((run) => ({
        team: run.team, start: S.ratFrac(run.start), end: S.ratFrac(run.end), points: S.ratFrac(run.points)
      }));
      assert.deepStrictEqual(got, expected[z.id], `trial ${trial} zone ${z.id}\ncfg=${JSON.stringify(cfg)}\ngot=${JSON.stringify(got)}\nexp=${JSON.stringify(expected[z.id])}`);
      const gotTotals = {};
      Object.keys(byId(r, z.id).totals).forEach((t) => { gotTotals[t] = S.ratFrac(byId(r, z.id).totals[t]); });
      assert.deepStrictEqual(gotTotals, expected[z.id + '__totals'], `trial ${trial} zone ${z.id} 总分不一致`);
    });
  }
});

// ---------------------------------------------------------------------------
// 验收点 6：32 区 + 6 万段满额；尾部安排可手算分数时刻，检查导入、定位与精确性
// ---------------------------------------------------------------------------
test('AP6 满额 32 区/60000 段：可导入、尾部手算时刻精确、性能达标', () => {
  const zones = [];
  for (let i = 0; i < 32; i++) {
    const col = i % 8, row = Math.floor(i / 8);
    zones.push({
      id: 'Z' + i,
      bounds: [col * 20, row * 20, col * 20 + 8, row * 20 + 8],
      hold: 2, rate: 3
    });
  }
  const segments = [];
  // 59996 段填充轨迹：全部在远侧走廊（x∈[-200,-120]），不与任何区相交；
  // 时间上每段占 5 拍、间隔 5 拍，整数起止。另有 4 段尾部手算簇，合计 60000。
  for (let i = 0; i < 59996; i++) {
    const t0 = i * 10;
    segments.push({
      runner: 'F' + (i % 300), team: 'T' + (i % 6),
      start: t0, end: t0 + 5,
      from: [-200 + (i % 40), -160 + (i % 20)],
      to: [-180 + (i % 40), -150 + (i % 20)]
    });
  }
  // 尾部可手算簇：放在 t= 600000 之后，使用 Z0（bounds [0,0,8,8]），
  // 并把 Z0 配置改成验收点 4 的 hold=3、rate=1，便于尾部复刻手算。
  const TAIL = 600000;
  zones[0] = { id: 'Z0', bounds: [0, 0, 8, 8], hold: 3, rate: 1 };
  // 尾例 1：AP2 复刻 —— 横向区 [0,1)、hold1 rate3；替换掉网格 Z31 以保持 32 区
  zones[31] = { id: 'TAILZ', bounds: [0, 0, 1, 4], hold: 1, rate: 3 };
  segments.push({ runner: '尾甲', team: '红', start: TAIL, end: TAIL + 4, from: [-1, 1], to: [2, 1] });
  // 尾例 2：AP4 复刻（Z0）：A 两人 [TAIL+10, TAIL+12) 与 [TAIL+12, TAIL+18)，
  // B 在 [TAIL+14, TAIL+15) 加入，hold3 rate1 → A 仅 [TAIL+13, TAIL+14) 得分 1
  segments.push({ runner: '尾A1', team: 'A', start: TAIL + 10, end: TAIL + 12, from: [1, 1], to: [1, 1] });
  segments.push({ runner: '尾A2', team: 'A', start: TAIL + 12, end: TAIL + 18, from: [2, 2], to: [2, 2] });
  segments.push({ runner: '尾B1', team: 'B', start: TAIL + 14, end: TAIL + 15, from: [3, 3], to: [3, 3] });
  assert.strictEqual(zones.length, 32);
  assert.strictEqual(segments.length, 60000);

  const t0 = Date.now();
  const r = S.computeScenario({ zones, segments });
  const ms = Date.now() - t0;
  assert.ok(r.ok, r.errors.join(';'));
  assert.strictEqual(r.source.segmentCount, 60000);
  assert.strictEqual(r.source.zoneCount, 32);
  console.log(`    满额计算耗时 ${ms}ms（引擎自报 ${r.source.computeMs}ms）`);
  assert.ok(ms < 15000, `满额计算应在 15s 内，实际 ${ms}ms`);

  const tailZ = byId(r, 'TAILZ');
  assert.strictEqual(tailZ.spells.length, 1);
  eqFrac(tailZ.spells[0].a, S.ratFrac(S.add(S.R(TAIL), S.R('4/3')))); // 1800004/3
  eqFrac(tailZ.spells[0].b, S.ratFrac(S.add(S.R(TAIL), S.R('8/3')))); // 1800008/3
  assert.strictEqual(tailZ.pieces.length, 1);
  eqFrac(tailZ.pieces[0].start, S.ratFrac(S.add(S.R(TAIL), S.R('7/3')))); // 1800007/3
  eqFrac(tailZ.pieces[0].end, S.ratFrac(S.add(S.R(TAIL), S.R('8/3'))));
  eqFrac(tailZ.pieces[0].points, '1');

  const z0 = byId(r, 'Z0');
  const tailPiece = z0.pieces.find((p) => p.team === 'A' && S.cmpRat(p.start, S.R(TAIL)) >= 0);
  assert.ok(tailPiece, '尾部 AP4 得分片应存在');
  eqFrac(tailPiece.start, String(TAIL + 13));
  eqFrac(tailPiece.end, String(TAIL + 14));
  eqFrac(tailPiece.points, '1');

  // 尾部可定位：在 TAIL+13.5 查询，A 已得 0.5；全局 markers 含尾部时刻且末尾=最大段末
  const q = S.queryAt(r, TAIL + 13.5);
  const qz0 = q.zones.find((z) => z.zoneId === 'Z0');
  eqFrac(qz0.zoneTotalAtT, '1/2');
  assert.ok(r.markers.some((m) => S.cmpRat(m, S.R(TAIL + 13)) === 0));
  eqFrac(r.markers[r.markers.length - 1], String(TAIL + 18));

  // 导出可 JSON 序列化且含尾部精确分数时刻
  const exported = S.serializeResult(r);
  const json = JSON.stringify(exported);
  assert.ok(json.includes(String(TAIL + 13)), '导出含尾部整数时刻');
  assert.ok(json.includes('1800007/3'), '导出含尾部精确分数 1800007/3');
});

// ---------------------------------------------------------------------------
// 边界与健壮性
// ---------------------------------------------------------------------------
test('坏输入返回 errors 而不抛异常；超量只警告', () => {
  const bad = S.computeScenario({ zones: [{ id: 'X', bounds: [1, 1, 0, 0], hold: 1, rate: 1 }], segments: [] });
  assert.strictEqual(bad.ok, false);
  assert.ok(bad.errors.length > 0);
  const weird = S.computeScenario({ zones: [{ id: 'X', bounds: [0, 0, 1, 1], hold: 0, rate: 0 }], segments: [
    { runner: 'z', team: 'T', start: 0, end: 0, from: [0, 0], to: [1, 1] },
    { runner: 'z', team: 'T', start: 'x', end: 2, from: [0, 0], to: [1, 1] },
    { runner: 'z', team: 'T', start: 0, end: 2, from: [0], to: [1, 1] }
  ] });
  assert.ok(weird.ok);
  assert.ok(weird.warnings.length >= 3, '应跳过 3 个坏段并警告，实际 ' + weird.warnings.length);
  const over = S.computeScenario({
    zones: Array.from({ length: 33 }, (_, i) => ({ id: 'z' + i, bounds: [i, 0, i + 1, 1], hold: 1, rate: 1 })),
    segments: []
  });
  assert.ok(over.warnings.some((w) => w.includes('32')));
});

test('序列化结果为纯 JSON 安全数据', () => {
  const r = S.computeScenario({
    zones: [{ id: 'Z', bounds: [0, 0, 2, 2], hold: 1, rate: 2 }],
    segments: [{ runner: '甲', team: '红', start: 0, end: 3, from: [0.5, 0.5], to: [1.5, 1.5] }]
  });
  const s = S.serializeResult(r);
  const round = JSON.parse(JSON.stringify(s));
  assert.strictEqual(round.ok, true);
  assert.ok(Array.isArray(round.zones[0].scoreIntervals));
});

console.log(`\n${passed} 项测试全部通过`);
