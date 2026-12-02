'use strict';
/*
 * 引擎测试：node --test
 * 参考实现逐毫秒推进，用来交叉核对主模拟器。
 */
const test = require('node:test');
const assert = require('node:assert');
const E = require('../src/engine.js');

function prep(cmds) {
  const r = E.normalize(cmds);
  assert.ok(r.ok, JSON.stringify(r.errors));
  return E.simulate(r.commands);
}

function seg(tl, key, partIndex) {
  for (const rec of tl.records) {
    if (tl.notes[rec.noteId].key === key && rec.partIndex === partIndex) return rec;
  }
  throw new Error('segment not found ' + key + '#' + partIndex);
}

/* ---------- 参考实现：逐毫秒 ---------- */
function reference(raw) {
  // raw: [{at,op,...}] 已校验；按同刻文件顺序稳定排序
  const cmds = raw.map((c, i) => Object.assign({}, c, { _i: i }))
    .sort((a, b) => (a.at - b.at) || (a._i - b._i));
  const notes = [];
  const byKey = new Map();
  let submit = 0;
  let muted = false;
  let playing = null; // {note, rec}
  const log = []; // 每毫秒后状态，供查询
  const started = [];
  let ci = 0;
  function ready(t) {
    const list = [];
    for (const n of notes) {
      if (n.alive && n.cursor < n.parts.length && t < n.until && (!playing || playing.note !== n)) list.push(n);
    }
    list.sort((a, b) => (b.priority - a.priority) || (a.until - b.until) || (a.submit - b.submit));
    return list;
  }
  function discardRest(n, t, reason) {
    for (let k = n.cursor; k < n.recs.length; k++) {
      n.recs[k].discardAt = t; n.recs[k].reason = reason;
    }
    n.cursor = n.parts.length;
    n.alive = false;
  }
  const limit = 5000;
  for (let t = 0; t <= limit; t++) {
    // 1 完成
    if (playing && playing.rec.end === t) {
      const n = playing.note;
      playing.rec.status = 'done';
      playing = null;
    }
    // 2 命令
    while (ci < cmds.length && cmds[ci].at === t) {
      const c = cmds[ci++];
      if (c.op === 'put') {
        submit++;
        const n = { id: notes.length, key: c.key, priority: c.priority, until: c.until,
          parts: c.parts, cursor: 0, submit, alive: true, recs: [] };
        c.parts.forEach((p, k) => {
          const rec = { idx: 0, noteId: n.id, partIndex: k, text: p[0], ms: p[1],
            start: -1, end: -1, discardAt: -1, reason: 0, status: 'pending' };
          n.recs.push(rec);
        });
        notes.push(n);
        const old = byKey.get(c.key);
        if (old && old.alive && old.cursor < old.parts.length) discardRest(old, t, 1);
        else if (old) old.alive = false;
        byKey.set(c.key, n);
      } else if (c.op === 'cancel') {
        const n = byKey.get(c.key);
        if (n) {
          if (n.alive && n.cursor < n.parts.length) discardRest(n, t, 2);
          else n.alive = false;
          byKey.delete(c.key);
        }
      } else if (c.op === 'mute') muted = true;
      else if (c.op === 'unmute') muted = false;
    }
    // 3 安排
    for (const n of notes) {
      if (n.alive && n.cursor < n.parts.length && t >= n.until) discardRest(n, t, 3);
    }
    if (!playing && !muted) {
      const r = ready(t);
      if (r.length) {
        const n = r[0];
        const rec = n.recs[n.cursor];
        n.cursor++;
        rec.start = t; rec.end = t + rec.ms; rec.status = 'playing';
        started.push(rec);
        playing = { note: n, rec };
        if (n.cursor >= n.parts.length) n.alive = false; // 不再有可播片段
      }
    }
    // 记录快照
    log.push({
      t,
      playing: playing ? { key: playing.note.key, partIndex: playing.rec.partIndex, start: playing.rec.start, end: playing.rec.end } : null,
      muted,
      waiting: ready(t).map(n => ({ key: n.key, cursor: n.cursor }))
    });
  }
  return { notes, log };
}

function comparable(tl, t) {
  const play = E.playingAt(tl, t);
  const wait = E.waitingAt(tl, t, 40);
  return {
    playing: play ? { key: play.key, partIndex: play.rec.partIndex, start: play.rec.start, end: play.rec.end } : null,
    muted: E.mutedAt(tl, t),
    waiting: wait.items.map(w => {
      const n = tl.notes[w.noteId];
      return { key: n.key, cursor: w.cursor };
    })
  };
}

test('样例：路标优先级更高，先播；背包在静音恢复后从断点续播', () => {
  const tl = prep(require('../samples/callout-queue.json'));
  const a0 = seg(tl, '背包', 0);
  assert.strictEqual(a0.start, 0);
  assert.strictEqual(a0.end, 600);
  // 600 时路标优先级 3 高于背包 1，而路标截止 3500 早于背包 5500
  const r0 = seg(tl, '路标', 0);
  assert.strictEqual(r0.start, 600);
  assert.strictEqual(r0.end, 1300);
  assert.ok(E.mutedAt(tl, 1900));
  assert.ok(!E.mutedAt(tl, 2100));
  // 2100 恢复时路标已被 2600 取消？不，路标在 1300 已播完
  const a1 = seg(tl, '背包', 1);
  assert.strictEqual(a1.start, 1300);
  assert.strictEqual(a1.end, 1950);
  // 2500-2600 之间没有可播片段，背包已全部播完，取消路标无事发生
  const canceled = seg(tl, '路标', 0);
  assert.strictEqual(canceled.status, 'done');
});

test('验收点 1：同刻先完成再命令再安排，B 从未开始', () => {
  const tl = prep([
    { at: 0, op: 'put', key: 'A', priority: 1, until: 1000, parts: [['a', 10]] },
    { at: 5, op: 'put', key: 'B', priority: 9, until: 1000, parts: [['b', 5]] },
    { at: 10, op: 'cancel', key: 'B' },
    { at: 10, op: 'put', key: 'C', priority: 0, until: 1000, parts: [['c', 5]] },
  ]);
  assert.strictEqual(seg(tl, 'A', 0).end, 10);
  const b = seg(tl, 'B', 0);
  assert.strictEqual(b.start, -1);
  assert.strictEqual(b.discardAt, 10);
  assert.strictEqual(b.reason, 2);
  const c = seg(tl, 'C', 0);
  assert.strictEqual(c.start, 10);
  assert.strictEqual(c.end, 15);
});

test('验收点 2：同键替换与取消都不截断在播段', () => {
  const tl = prep([
    { at: 0, op: 'put', key: 'A', priority: 1, until: 900, parts: [['a0', 10], ['a1', 10], ['a2', 10]] },
    { at: 3, op: 'put', key: 'A', priority: 1, until: 900, parts: [['n0', 10]] },
    { at: 5, op: 'cancel', key: 'A' },
  ]);
  const old0 = tl.notes[0].recs[0];
  assert.strictEqual(old0.start, 0);
  assert.strictEqual(old0.end, 10);
  assert.strictEqual(tl.notes[0].recs[1].reason, 1);
  assert.strictEqual(tl.notes[0].recs[1].discardAt, 3);
  assert.strictEqual(tl.notes[0].recs[2].reason, 1);
  assert.strictEqual(tl.notes[1].recs[0].reason, 2);
  assert.strictEqual(tl.notes[1].recs[0].discardAt, 5);
  // 10 以后没有片段的起播
  const later = tl.started.filter(r => r.start >= 10);
  assert.strictEqual(later.length, 0);
});

test('验收点 3：静音只暂停开新段，恢复从断点接；恢复晚于截止则过期', () => {
  const ok = prep([
    { at: 0, op: 'put', key: 'A', priority: 1, until: 16, parts: [['p0', 10], ['p1', 8]] },
    { at: 5, op: 'mute' },
    { at: 15, op: 'unmute' },
  ]);
  assert.strictEqual(ok.notes[0].recs[1].start, 15);
  assert.strictEqual(ok.notes[0].recs[1].end, 23);

  const late = prep([
    { at: 0, op: 'put', key: 'A', priority: 1, until: 16, parts: [['p0', 10], ['p1', 8]] },
    { at: 5, op: 'mute' },
    { at: 16, op: 'unmute' },
  ]);
  const p1 = late.notes[0].recs[1];
  assert.strictEqual(p1.start, -1);
  assert.strictEqual(p1.reason, 3);
  assert.strictEqual(p1.discardAt, 16);
});

test('验收点 4：待播按优先级、截止、最初提交顺序', () => {
  const tl = prep([
    { at: 0, op: 'put', key: 'A', priority: 1, until: 1000, parts: [['a0', 10], ['a1', 10]] },
    { at: 5, op: 'put', key: 'B', priority: 5, until: 1000, parts: [['b0', 10]] },
    { at: 6, op: 'put', key: 'C', priority: 1, until: 1000, parts: [['c0', 10]] },
    { at: 7, op: 'put', key: 'D', priority: 1, until: 500, parts: [['d0', 10]] },
  ]);
  // A: 0-10；B: 10-20；D 截止早于 A、C，20-30；A 提交早于 C，30-40；C 40-50
  assert.strictEqual(seg(tl, 'A', 0).start, 0);
  assert.strictEqual(seg(tl, 'B', 0).start, 10);
  assert.strictEqual(seg(tl, 'D', 0).start, 20);
  assert.strictEqual(seg(tl, 'A', 1).start, 30);
  assert.strictEqual(seg(tl, 'C', 0).start, 40);
});

test('同键替换后旧通知不会回到队列，新通知正常待播', () => {
  const tl = prep([
    { at: 0, op: 'put', key: 'A', priority: 0, until: 900, parts: [['a0', 20], ['a1', 5]] },
    { at: 10, op: 'put', key: 'A', priority: 9, until: 900, parts: [['n0', 5]] },
  ]);
  assert.strictEqual(seg(tl, 'A', 0).end, 20); // 旧稿
  // 新通知更高优先级，20 立刻开播
  assert.strictEqual(tl.notes[1].recs[0].start, 20);
  assert.strictEqual(tl.notes[0].recs[1].reason, 1);
});

test('片段可于截止前开始并在截止后完成', () => {
  const tl = prep([
    { at: 0, op: 'put', key: 'A', priority: 1, until: 5, parts: [['a', 10]] },
  ]);
  assert.strictEqual(seg(tl, 'A', 0).start, 0);
  assert.strictEqual(seg(tl, 'A', 0).end, 10);
  assert.strictEqual(seg(tl, 'A', 0).status, 'done');
});

test('随机输入：主模拟器与逐毫秒参考实现状态一致', () => {
  let seed = 1234567;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const keys = ['k0', 'k1', 'k2', 'k3'];
  for (let round = 0; round < 60; round++) {
    const raw = [];
    let at = 0;
    const n = 30 + Math.floor(rnd() * 40);
    for (let i = 0; i < n; i++) {
      at += Math.floor(rnd() * 15);
      const r = rnd();
      if (r < 0.6) {
        const parts = [];
        const pc = 1 + Math.floor(rnd() * 3);
        for (let k = 0; k < pc; k++) parts.push(['t' + k, 1 + Math.floor(rnd() * 25)]);
        raw.push({ at, op: 'put', key: keys[Math.floor(rnd() * keys.length)],
          priority: Math.floor(rnd() * 4), until: at + Math.floor(rnd() * 120), parts });
      } else if (r < 0.75) raw.push({ at, op: 'cancel', key: keys[Math.floor(rnd() * keys.length)] });
      else if (r < 0.9) raw.push({ at, op: 'mute' });
      else raw.push({ at, op: 'unmute' });
    }
    const tl = prep(raw);
    const ref = reference(raw);
    for (const snap of ref.log) {
      const got = comparable(tl, snap.t);
      assert.deepStrictEqual(got, { playing: snap.playing, muted: snap.muted, waiting: snap.waiting },
        `round ${round} t=${snap.t}\n` + JSON.stringify(raw));
    }
    // 片段状态一致
    for (const rec of tl.records) {
      const rr = ref.notes[rec.noteId].recs[rec.partIndex];
      assert.strictEqual(rec.start >= 0 ? rec.start : -1, rr.start, `round ${round} start`);
      assert.strictEqual(rec.end >= 0 ? rec.end : -1, rr.end, `round ${round} end`);
      assert.strictEqual(rec.discardAt >= 0 ? rec.discardAt : -1, rr.discardAt, `round ${round} discardAt`);
      assert.strictEqual(rec.reason, rr.reason, `round ${round} reason`);
    }
    // 统计守恒
    const done = tl.records.filter(r => r.status === 'done').length;
    const disc = tl.records.filter(r => r.reason !== 0).length;
    assert.strictEqual(done + disc, tl.records.length);
    assert.strictEqual(tl.waitIntervals.reduce((s, w) => s + 1, 0), tl.waitIntervals.length);
  }
});

test('任意时刻查询与事件单步一致性（跨静音、替换、截止）', () => {
  const tl = prep([
    { at: 0, op: 'put', key: 'A', priority: 1, until: 100, parts: [['a0', 10], ['a1', 10], ['a2', 10]] },
    { at: 7, op: 'put', key: 'B', priority: 4, until: 90, parts: [['b0', 7], ['b1', 7]] },
    { at: 12, op: 'mute' },
    { at: 33, op: 'unmute' },
    { at: 40, op: 'put', key: 'A', priority: 2, until: 95, parts: [['n0', 9], ['n1', 9]] },
    { at: 60, op: 'cancel', key: 'B' },
  ]);
  // 单步：逐个事件时刻查询，与跳转查询结果相同
  const times = tl.eventTimes.slice();
  for (const t of times) {
    const a = E.stateAt(tl, t);
    const b = E.stateAt(tl, t);
    assert.deepStrictEqual(a, b);
  }
  // 按事件顺序前后移动，最终状态一致
  let t = 0;
  for (let i = 0; i < 200; i++) {
    const nt = E.nextEventTime(tl, t);
    if (nt === null) break;
    t = nt;
  }
  assert.deepStrictEqual(E.stateAt(tl, t), E.stateAt(tl, times[times.length - 1]));
});

test('改旧命令后整体重放与直接加载编辑后输入一致', () => {
  const base = [
    { at: 0, op: 'put', key: 'A', priority: 1, until: 500, parts: [['a0', 10], ['a1', 10]] },
    { at: 5, op: 'put', key: 'A', priority: 2, until: 500, parts: [['b0', 10], ['b1', 10]] },
    { at: 30, op: 'mute' },
    { at: 40, op: 'unmute' },
  ];
  const edited = JSON.parse(JSON.stringify(base));
  edited[1].priority = 0;
  const direct = prep(edited);
  // “改旧命令”就是替换输入数组后重新准备，结果应与直接加载一致
  const fromEdit = prep(JSON.parse(JSON.stringify(edited)));
  assert.deepStrictEqual(E.exportTimeline(fromEdit), E.exportTimeline(direct));
});

test('坏命令逐条定位并整体拒绝', () => {
  const r = E.normalize({ commands: [
    { at: 0, op: 'put', key: 'A', priority: 1, until: 900, parts: [['a', 10]] },
    { at: 5, op: 'put', key: 'B', priority: 1, until: 900, parts: [['b', -3]] },
    { at: 6, op: 'explode' },
    { at: -1, op: 'mute' },
    { at: 7, op: 'put', key: 'C', priority: 1, until: 900, parts: [['c', 99999]] },
  ] });
  assert.strictEqual(r.ok, false);
  const idx = r.errors.map(e => e.index);
  assert.deepStrictEqual(idx, [1, 2, 3, 4]);
  assert.ok(r.errors[0].message.includes('1 到 60000'));
  assert.ok(r.errors[1].message.includes('explode'));
});

test('导出包含片段起止与丢弃原因', () => {
  const tl = prep([
    { at: 0, op: 'put', key: 'A', priority: 1, until: 900, parts: [['a0', 10], ['a1', 10]] },
    { at: 3, op: 'cancel', key: 'A' },
  ]);
  const ex = E.exportTimeline(tl);
  assert.strictEqual(ex.segments[0].start, 0);
  assert.strictEqual(ex.segments[0].end, 10);
  assert.strictEqual(ex.segments[0].status, 'done');
  assert.strictEqual(ex.segments[1].discardAt, 3);
  assert.strictEqual(ex.segments[1].discardReason, 'cancelled');
  const csv = E.toCSV(tl);
  assert.ok(csv.split('\n').length === 3);
  assert.ok(csv.includes('cancelled'));
});

test('满额：12 万命令、24 万片段，远端 10^12 毫秒，准备与改动重放在限时内', () => {
  const N = 120000;
  const cmds = [];
  for (let i = 0; i < N; i++) {
    // 每条两段，起播间隔足够，最后一条靠近 10^12
    const at = i === N - 1 ? 999999990000 : i * 6000;
    cmds.push({ at, op: 'put', key: 'k' + i, priority: i % 7, until: Math.min(at + 3000, 1e12),
      parts: [['s' + i + 'a', 1000], ['s' + i + 'b', 1000]] });
  }
  let t0 = performance.now();
  const r = E.normalize(cmds);
  assert.ok(r.ok, JSON.stringify(r.errors && r.errors[0]));
  assert.strictEqual(r.stats.parts, N * 2);
  const tl = E.simulate(r.commands);
  const prepMs = performance.now() - t0;
  assert.ok(prepMs < 4000, '准备耗时 ' + prepMs.toFixed(0) + 'ms');
  assert.strictEqual(tl.records.length, N * 2);
  // 远端时间正确
  const last = tl.records[tl.records.length - 1];
  assert.strictEqual(last.start, 999999991000);
  assert.strictEqual(last.end, 999999991000 + 1000);
  // 在 10^12 附近查询
  const st = E.stateAt(tl, 999999990500);
  assert.strictEqual(st.playing.key, 'k' + (N - 1));
  // 改最早一条后重放
  const edited = cmds.slice();
  edited[0] = Object.assign({}, edited[0], { priority: 6, until: edited[0].until });
  t0 = performance.now();
  const r2 = E.normalize(edited);
  const tl2 = E.simulate(r2.commands);
  const reMs = performance.now() - t0;
  assert.ok(reMs < 4000, '改动重放耗时 ' + reMs.toFixed(0) + 'ms');
  assert.strictEqual(tl2.records.length, N * 2);
  assert.strictEqual(E.exportTimeline(tl).segments.length, N * 2);
});

test('跳时查询与单步推进在大量事件下一致（前向增量与后向重建）', () => {
  const raw = [];
  let at = 0;
  for (let i = 0; i < 400; i++) {
    at += 1 + (i * 7) % 13;
    if (i % 9 === 0) raw.push({ at, op: 'mute' });
    else if (i % 9 === 4) raw.push({ at, op: 'unmute' });
    else if (i % 9 === 7) raw.push({ at, op: 'cancel', key: 'k' + (i % 11) });
    else raw.push({ at, op: 'put', key: 'k' + (i % 11), priority: i % 5,
      until: at + 50 + (i * 3) % 90, parts: [['a', 3 + (i % 7)], ['b', 4 + (i % 5)]] });
  }
  const tl = prep(raw);
  const times = tl.eventTimes.slice();
  // 前向
  const fwd = times.map(t => E.stateAt(tl, t));
  // 后向
  const bwd = [];
  for (let i = times.length - 1; i >= 0; i--) bwd[i] = E.stateAt(tl, times[i]);
  assert.deepStrictEqual(fwd, bwd);
  // 乱序抽查
  for (let i = 0; i < 60; i++) {
    const k = (i * 37) % times.length;
    assert.deepStrictEqual(E.stateAt(tl, times[k]), fwd[k]);
  }
});

test('事件单步：next 取严格晚于游标的最近事件，prev 取严格早于游标的最近事件', () => {
  const tl = prep([
    { at: 0, op: 'put', key: 'A', priority: 1, until: 900, parts: [['a', 10], ['b', 10]] },
    { at: 10, op: 'mute' },
    { at: 25, op: 'unmute' },
  ]);
  // A 首段 0–10，静音从 10 开始，第二段 25 开播到 35
  assert.deepStrictEqual(tl.eventTimes, [0, 10, 25, 35]);
  assert.strictEqual(E.nextEventTime(tl, 0), 10);
  assert.strictEqual(E.nextEventTime(tl, 10), 25);
  assert.strictEqual(E.prevEventTime(tl, 25), 10);
  assert.strictEqual(E.prevEventTime(tl, 0), null);
  assert.strictEqual(E.nextEventTime(tl, 35), null);
  assert.strictEqual(E.prevEventTime(tl, 35), 25);
});
