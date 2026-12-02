/* 旁白排队调度引擎（纯逻辑，浏览器与 Node 共用）
 *
 * 语义要点
 * - 单通道旁白。通知 = 键 + 优先级 + 截止 until + 按顺序播放的定长片段。
 * - 已开播片段一定播完；抢占只发生在片段之间。
 * - 同一时刻的处理顺序：先记完成，再按文件顺序执行命令，最后安排下一片段。
 * - 同键 put 换掉旧通知的未播余段；cancel 只丢弃未开播片段；静音只拦开新段。
 * - 未开播片段在 t >= until 时不得开始，记为过期。
 * - 待播顺序：优先级高 > 截止早 > 最初提交早。
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CalloutEngine = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var MAX_COMMANDS = 120000;
  var MAX_PARTS = 240000;
  var MAX_TIME = 1000000000000; // 10^12
  var MIN_MS = 1;
  var MAX_MS = 60000;

  var REASON_NONE = 0;
  var REASON_REPLACED = 1;
  var REASON_CANCELLED = 2;
  var REASON_EXPIRED = 3;
  var REASON_NAME = { 1: 'replaced', 2: 'cancelled', 3: 'expired' };

  /* ---------------- 最小堆 ---------------- */

  function Heap(cmp) {
    this.a = [];
    this.cmp = cmp;
  }
  Heap.prototype.size = function () { return this.a.length; };
  Heap.prototype.peek = function () { return this.a[0]; };
  Heap.prototype.push = function (x) {
    var a = this.a;
    a.push(x);
    var i = a.length - 1;
    while (i > 0) {
      var p = (i - 1) >> 1;
      if (this.cmp(a[p], a[i]) <= 0) break;
      var t = a[p]; a[p] = a[i]; a[i] = t;
      i = p;
    }
  };
  /** 用已有数组原地建堆（Floyd），O(n)。 */
  Heap.prototype.init = function (arr) {
    this.a = arr;
    var n = arr.length;
    for (var i = (n >> 1) - 1; i >= 0; i--) {
      var j = i;
      for (;;) {
        var l = j * 2 + 1, r = l + 1, m = j;
        if (l < n && this.cmp(arr[l], arr[m]) < 0) m = l;
        if (r < n && this.cmp(arr[r], arr[m]) < 0) m = r;
        if (m === j) break;
        var t = arr[m]; arr[m] = arr[j]; arr[j] = t;
        j = m;
      }
    }
  };
  Heap.prototype.pop = function () {
    var a = this.a;
    if (!a.length) return undefined;
    var top = a[0];
    var last = a.pop();
    if (a.length) {
      a[0] = last;
      var i = 0, n = a.length;
      for (;;) {
        var l = i * 2 + 1, r = l + 1, m = i;
        if (l < n && this.cmp(a[l], a[m]) < 0) m = l;
        if (r < n && this.cmp(a[r], a[m]) < 0) m = r;
        if (m === i) break;
        var t = a[m]; a[m] = a[i]; a[i] = t;
        i = m;
      }
    }
    return top;
  };

  /* ---------------- 校验 ---------------- */

  function isInt(v) {
    return typeof v === 'number' && isFinite(v) && Math.floor(v) === v;
  }

  function addError(errors, index, field, message) {
    if (errors.length < 200) {
      errors.push({ index: index, field: field, message: message });
    }
  }

  /**
   * 校验并规范化输入。成功返回 { ok:true, commands, stats }，
   * 失败返回 { ok:false, errors }，不产生任何时间线。
   * 命令按 at 升序、同刻按文件下标升序排列。
   */
  function normalize(input) {
    var errors = [];
    var raw;
    if (Array.isArray(input)) raw = input;
    else if (input && Array.isArray(input.commands)) raw = input.commands;
    else {
      return {
        ok: false,
        errors: [{ index: -1, field: '', message: '顶层应为 { commands: [...] } 或命令数组' }]
      };
    }
    if (raw.length > MAX_COMMANDS) {
      addError(errors, MAX_COMMANDS, 'commands', '命令数超过上限 ' + MAX_COMMANDS + '（实际 ' + raw.length + '）');
    }
    var commands = [];
    var partTotal = 0;
    var n = Math.min(raw.length, MAX_COMMANDS);
    for (var i = 0; i < n; i++) {
      var c = raw[i];
      if (!c || typeof c !== 'object' || Array.isArray(c)) {
        addError(errors, i, '', '命令必须是对象');
        continue;
      }
      if (!isInt(c.at) || c.at < 0 || c.at > MAX_TIME) {
        addError(errors, i, 'at', 'at 必须是 0 到 10^12 的整数毫秒');
        continue;
      }
      var op = c.op;
      if (op !== 'put' && op !== 'cancel' && op !== 'mute' && op !== 'unmute') {
        addError(errors, i, 'op', '未知命令 ' + JSON.stringify(op));
        continue;
      }
      var norm = { at: c.at, op: op, fileIndex: i };
      if (op === 'put') {
        if (typeof c.key !== 'string') {
          addError(errors, i, 'key', 'key 必须是字符串');
          continue;
        }
        if (!isInt(c.priority) || c.priority < 0) {
          addError(errors, i, 'priority', 'priority 必须是非负整数');
          continue;
        }
        if (!isInt(c.until) || c.until < 0 || c.until > MAX_TIME) {
          addError(errors, i, 'until', 'until 必须是 0 到 10^12 的整数毫秒');
          continue;
        }
        if (!Array.isArray(c.parts)) {
          addError(errors, i, 'parts', 'parts 必须是片段数组');
          continue;
        }
        if (partTotal + c.parts.length > MAX_PARTS) {
          addError(errors, i, 'parts', '片段总数超过上限 ' + MAX_PARTS);
          continue;
        }
        var parts = new Array(c.parts.length);
        var bad = false;
        for (var j = 0; j < c.parts.length; j++) {
          var p = c.parts[j];
          if (!Array.isArray(p) || p.length !== 2) {
            addError(errors, i, 'parts[' + j + ']', '片段必须是 [文字, 时长] 两元数组');
            bad = true;
            continue;
          }
          if (typeof p[0] !== 'string') {
            addError(errors, i, 'parts[' + j + '][0]', '片段文字必须是字符串');
            bad = true;
            continue;
          }
          if (!isInt(p[1]) || p[1] < MIN_MS || p[1] > MAX_MS) {
            addError(errors, i, 'parts[' + j + '][1]', '时长必须是 1 到 60000 的整数毫秒');
            bad = true;
            continue;
          }
          parts[j] = [p[0], p[1]];
        }
        if (bad) continue;
        norm.key = c.key;
        norm.priority = c.priority;
        norm.until = c.until;
        norm.parts = parts;
        partTotal += parts.length;
      } else if (op === 'cancel') {
        if (typeof c.key !== 'string') {
          addError(errors, i, 'key', 'cancel 需要字符串 key');
          continue;
        }
        norm.key = c.key;
      }
      commands.push(norm);
    }
    if (errors.length) {
      return { ok: false, errors: errors, stats: { commands: raw.length, parts: partTotal } };
    }
    commands.sort(function (a, b) {
      return (a.at - b.at) || (a.fileIndex - b.fileIndex);
    });
    return {
      ok: true,
      commands: commands,
      stats: { commands: commands.length, parts: partTotal }
    };
  }

  /* ---------------- 模拟 ---------------- */

  function waitCmp(a, b) {
    if (a.priority !== b.priority) return b.priority - a.priority; // 高优先级在前
    if (a.until !== b.until) return a.until - b.until;
    return a.submit - b.submit;
  }
  function deadlineCmp(a, b) {
    if (a.until !== b.until) return a.until - b.until;
    return a.id - b.id;
  }

  /**
   * 完整模拟。返回时间线数据；查询用 stateAt / notificationAt 等函数。
   */
  function simulate(commands) {
    var notes = [];
    var records = [];
    var byKey = new Map();
    var waitHeap = new Heap(waitCmp);
    var deadlineHeap = new Heap(deadlineCmp);
    var waitIntervals = [];
    var started = [];           // 按 start 升序的已开播片段记录
    var muteStates = [];        // {t, muted}，按命令执行顺序
    var eventT = [];
    var eventKind = [];         // 1 命令 2 开始 3 完成 4 丢弃
    var eventRef = [];

    var muted = false;
    var playing = null;         // {rec, note}
    var submit = 0;
    var ci = 0;
    var totalParts = 0;
    var cmdCount = commands.length;

    function pushEvent(t, kind, ref) {
      eventT.push(t); eventKind.push(kind); eventRef.push(ref);
    }

    function closeWait(note, to) {
      if (note.waitFrom === null) return;
      if (note.cursor >= note.parts.length) { note.waitFrom = null; return; }
      if (note.waitFrom < to) {
        waitIntervals.push({
          from: note.waitFrom,
          to: to,
          cursor: note.waitCursor,
          noteId: note.id,
          priority: note.priority,
          until: note.until,
          submit: note.submit,
          key: note.key
        });
      }
      note.waitFrom = null;
    }

    function startWait(note, t) {
      note.waitFrom = t;
      note.waitCursor = note.cursor;
    }

    function discardRemaining(note, t, reason) {
      if (note.cursor >= note.parts.length) return 0;
      closeWait(note, t);
      var count = 0;
      for (var i = note.cursor; i < note.recs.length; i++) {
        var rec = note.recs[i];
        rec.discardAt = t;
        rec.reason = reason;
        pushEvent(t, 4, rec.idx);
        count++;
      }
      note.cursor = note.parts.length;
      note.alive = false;
      emitDiscard(note, t, reason, count);
      return count;
    }

    // 供 UI/导出使用的“丢弃”聚合事件，稍后可通过片段记录还原；这里只记引用。
    var discardGroups = [];

    function emitDiscard(note, t, reason, count) {
      discardGroups.push({ t: t, noteId: note.id, key: note.key, reason: reason, count: count });
    }

    function pickReady(t) {
      var h = waitHeap;
      for (;;) {
        if (!h.size()) return null;
        var e = h.peek();
        var note = notes[e.id];
        if (!note || !note.alive || note.cursor !== e.cursor ||
            note.cursor >= note.parts.length) {
          h.pop();
          continue;
        }
        if (t >= note.until) {
          // 正常由 expireUpTo 处理；出现状态漂移时就地过期而不是继续开播
          h.pop();
          discardRemaining(note, Math.min(note.until, t), REASON_EXPIRED);
          note.expired = true;
          continue;
        }
        return e;
      }
    }

    function startTop(t) {
      if (playing || muted) return;
      var e = pickReady(t);
      if (!e) return;
      waitHeap.pop();
      var note = notes[e.id];
      closeWait(note, t);
      var rec = note.recs[note.cursor];
      note.cursor++;
      rec.start = t;
      rec.end = t + rec.ms;
      rec.status = 'playing';
      started.push(rec);
      playing = { rec: rec, note: note };
      if (note.cursor < note.parts.length) {
        waitHeap.push({
          id: note.id, cursor: note.cursor,
          priority: note.priority, until: note.until, submit: note.submit
        });
      }
      pushEvent(t, 2, rec.idx);
    }

    function expireUpTo(t) {
      var dh = deadlineHeap;
      var now = t;
      for (;;) {
        if (!dh.size()) break;
        var d = dh.peek();
        if (d.until > t) break;
        dh.pop();
        var note = notes[d.id];
        if (!note || !note.alive || note.cursor >= note.parts.length) continue;
        // 截止不早于提交时会精确落在 until；提交已晚于截止时记在提交时刻
        discardRemaining(note, now, REASON_EXPIRED);
        pushEvent(now, 5, note.id);
        note.expired = true;
      }
    }

    function execPut(c, t) {
      submit++;
      var note = {
        id: notes.length,
        at: t,
        cmdIndex: c.execIndex,
        key: c.key,
        priority: c.priority,
        until: c.until,
        parts: c.parts,
        cursor: 0,
        submit: submit,
        alive: true,
        expired: false,
        waitFrom: t,
        waitCursor: 0,
        recs: []
      };
      for (var k = 0; k < c.parts.length; k++) {
        var rec = {
          idx: records.length,
          noteId: note.id,
          partIndex: k,
          text: c.parts[k][0],
          ms: c.parts[k][1],
          start: -1,
          end: -1,
          discardAt: -1,
          reason: REASON_NONE,
          status: 'pending'
        };
        records.push(rec);
        note.recs.push(rec);
        totalParts++;
      }
      notes.push(note);
      var old = byKey.get(c.key);
      if (old && old !== note && old.alive && old.cursor < old.parts.length) {
        discardRemaining(old, t, REASON_REPLACED);
      } else if (old && old !== note) {
        old.alive = false;
      }
      byKey.set(c.key, note);
      if (note.parts.length) {
        waitHeap.push({
          id: note.id, cursor: 0,
          priority: note.priority, until: note.until, submit: note.submit
        });
        deadlineHeap.push({ id: note.id, until: note.until });
      }
    }

    function execCommand(c, t) {
      if (c.op === 'put') {
        execPut(c, t);
      } else if (c.op === 'cancel') {
        var note = byKey.get(c.key);
        if (note) {
          if (note.alive && note.cursor < note.parts.length) {
            discardRemaining(note, t, REASON_CANCELLED);
          } else {
            note.alive = false;
          }
          byKey.delete(c.key);
        }
      } else if (c.op === 'mute') {
        if (!muted) { muted = true; muteStates.push({ t: t, muted: true }); }
        else muteStates.push({ t: t, muted: true });
      } else if (c.op === 'unmute') {
        if (muted) { muted = false; muteStates.push({ t: t, muted: false }); }
        else muteStates.push({ t: t, muted: false });
      }
      pushEvent(t, 1, c);
    }

    function nextDeadline() {
      var dh = deadlineHeap;
      for (;;) {
        if (!dh.size()) return Infinity;
        var d = dh.peek();
        var note = notes[d.id];
        if (!note || !note.alive || note.cursor >= note.parts.length) {
          dh.pop();
          continue;
        }
        return d.until;
      }
    }

    var T = cmdCount ? commands[0].at : 0;
    // 初始安排阶段：0 时刻前没有任何通知。
    var guard = 0;
    var maxIter = cmdCount * 4 + totalParts * 4 + 1000000;
    while (true) {
      if (++guard > maxIter) throw new Error('调度循环异常：事件数超过预期');
      var tCmd = ci < cmdCount ? commands[ci].at : Infinity;
      var tEnd = playing ? playing.rec.end : Infinity;
      var tDead = nextDeadline();
      var next = Math.min(tCmd, tEnd, tDead);
      if (next === Infinity) break;
      if (next < T) next = T; // 防御，不倒退
      T = next;

      // 1. 完成
      if (playing && playing.rec.end === T) {
        var doneRec = playing.rec;
        var doneNote = playing.note;
        doneRec.status = 'done';
        playing = null;
        if (doneNote.alive && doneNote.cursor < doneNote.parts.length) {
          startWait(doneNote, T);
        }
        pushEvent(T, 3, doneRec.idx);
      }

      // 2. 同刻命令，按文件顺序
      while (ci < cmdCount && commands[ci].at === T) {
        commands[ci].execIndex = ci;
        execCommand(commands[ci], T);
        ci++;
      }

      // 3. 安排下一片段：先过期，再选一个开播
      expireUpTo(T);
      startTop(T);
    }

    // 收尾：正常应无等待中的通知；保险起见把未闭合区间收在最后时刻
    var endTime = 0;
    for (var qi = 0; qi < notes.length; qi++) {
      var qn = notes[qi];
      if (qn.waitFrom !== null) closeWait(qn, T);
      for (var qj = 0; qj < qn.recs.length; qj++) {
        var qr = qn.recs[qj];
        if (qr.status === 'playing') qr.status = 'done';
      }
    }
    for (var ri = 0; ri < records.length; ri++) {
      var rr = records[ri];
      if (rr.end > endTime) endTime = rr.end;
      if (rr.discardAt > endTime) endTime = rr.discardAt;
    }
    if (cmdCount) endTime = Math.max(endTime, commands[cmdCount - 1].at);

    // 事件时间去重，形成“可单步的时刻”
    var eventTimes = [];
    for (var ei = 0; ei < eventT.length; ei++) {
      if (!eventTimes.length || eventT[ei] !== eventTimes[eventTimes.length - 1]) {
        eventTimes.push(eventT[ei]);
      }
    }

    // 已开播片段按 start 排序（模拟顺序天然非降；同 start 至多一个）
    // 为查询准备二分用的 start 数组
    var startAt = new Float64Array(started.length);
    for (var si = 0; si < started.length; si++) startAt[si] = started[si].start;

    // 通知的可见末端与它的前缀最大值：用来快速找到“结束时间仍覆盖窗口起点”的
    // 最早通知，避免只按提交时刻截断而漏掉长通知。
    var noteEnd = new Float64Array(notes.length);
    var prefixMaxEnd = new Float64Array(notes.length);
    var runMax = -1;
    for (var ne = 0; ne < notes.length; ne++) {
      var qn2 = notes[ne];
      var endAt = qn2.at;
      for (var qk = 0; qk < qn2.recs.length; qk++) {
        var qrec = qn2.recs[qk];
        if (qrec.end > endAt) endAt = qrec.end;
        if (qrec.discardAt > endAt) endAt = qrec.discardAt;
      }
      noteEnd[ne] = endAt;
      if (endAt > runMax) runMax = endAt;
      prefixMaxEnd[ne] = runMax;
    }

    return {
      ok: true,
      commands: commands,
      notes: notes,
      records: records,
      started: started,
      startAt: startAt,
      noteEnd: noteEnd,
      prefixMaxEnd: prefixMaxEnd,
      waitIntervals: waitIntervals,
      muteStates: muteStates,
      events: { t: eventT, kind: eventKind, ref: eventRef },
      eventTimes: eventTimes,
      discardGroups: discardGroups,
      stats: {
        commands: commands.length,
        parts: records.length,
        notes: notes.length,
        started: started.length,
        discarded: records.length - started.length,
        waitIntervals: waitIntervals.length,
        events: eventT.length,
        startTime: commands.length ? commands[0].at : 0,
        endTime: endTime
      }
    };
  }

  /* ---------------- 查询 ---------------- */

  function upperBound(arr, v) {
    var lo = 0, hi = arr.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (arr[mid] <= v) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  function lastMuteIndex(muteStates, t) {
    var lo = 0, hi = muteStates.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (muteStates[mid].t <= t) lo = mid + 1; else hi = mid;
    }
    return lo - 1;
  }

  /** 时刻 t 的播放中片段（无则 null）。t 为处理完该时刻事件后的状态。 */
  function playingAt(tl, t) {
    var idx = upperBound(tl.startAt, t) - 1;
    if (idx < 0) return null;
    var rec = tl.started[idx];
    if (rec.start <= t && t < rec.end) {
      return {
        rec: rec,
        key: tl.notes[rec.noteId].key,
        elapsed: t - rec.start,
        remain: rec.end - t
      };
    }
    return null;
  }

  function mutedAt(tl, t) {
    var idx = lastMuteIndex(tl.muteStates, t);
    return idx >= 0 ? tl.muteStates[idx].muted : false;
  }

  var TOP_LIMIT = 40;

  /**
   * 待播查询索引。时间前推时增量维护；时间倒退时重建。
   * 活动区间放进按 (优先级高、截止早、提交早) 排序的堆，结束时只做惰性标记，
   * 取前 k 条时弹出的死条目直接丢弃，避免大等待队列下的整体搬运。
   */
  function createQuery(tl) {
    var iv = tl.waitIntervals;
    var byFrom = iv.slice().sort(function (a, b) { return (a.from - b.from) || (a.noteId - b.noteId); });
    var byTo = iv.slice().sort(function (a, b) { return (a.to - b.to) || (a.noteId - b.noteId); });
    var fi = 0;
    var ti = 0;
    var heap = new Heap(waitCmp);
    var live = 0;
    var cur = -Infinity;

    function reset(t) {
      for (var j = 0; j < byTo.length; j++) byTo[j].dead = 0;
      fi = 0; ti = 0; live = 0;
      while (fi < byFrom.length && byFrom[fi].from <= t) fi++;
      var arr = [];
      for (var i = 0; i < fi; i++) {
        var w = byFrom[i];
        if (w.to > t) { arr.push(w); live++; }
      }
      heap = new Heap(waitCmp);
      heap.init(arr);
      while (ti < byTo.length && byTo[ti].to <= t) ti++;
      cur = t;
    }
    function settle(t) {
      if (t < cur) { reset(t); return; }
      if (t === cur) return;
      while (fi < byFrom.length && byFrom[fi].from <= t) {
        var w = byFrom[fi++];
        if (w.to > t) { heap.push(w); live++; }
      }
      while (ti < byTo.length && byTo[ti].to <= t) {
        byTo[ti++].dead = 1;
        live--;
      }
      cur = t;
    }
    function waiting(t, limit) {
      settle(t);
      limit = limit || TOP_LIMIT;
      var keep = [];
      while (keep.length < limit && heap.size()) {
        var w = heap.pop();
        if (w.dead) continue;
        keep.push(w);
      }
      for (var i = 0; i < keep.length; i++) heap.push(keep[i]);
      return { total: Math.max(live, keep.length), items: keep };
    }
    return { waiting: waiting, settle: settle };
  }

  /** 时刻 t 的待播通知（按顺序，最多 limit 条）。 */
  function waitingAt(tl, t, limit) {
    var idx = tl.query || (tl.query = createQuery(tl));
    return idx.waiting(t, limit);
  }

  /** 时刻 t 的总览。 */
  function stateAt(tl, t) {
    var play = playingAt(tl, t);
    var wait = waitingAt(tl, t, 40);
    return {
      t: t,
      playing: play,
      muted: mutedAt(tl, t),
      waiting: wait.items,
      waitingTotal: wait.total,
      nextEvent: nextEventTime(tl, t),
      prevEvent: prevEventTime(tl, t)
    };
  }

  function nextEventTime(tl, t) {
    var arr = tl.eventTimes;
    var idx = upperBound(arr, t);
    return idx < arr.length ? arr[idx] : null;
  }
  /** 严格早于 t 的最近事件时刻；游标正停在事件上时退到前一个。 */
  function prevEventTime(tl, t) {
    var arr = tl.eventTimes;
    var lo = 0, hi = arr.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (arr[mid] < t) lo = mid + 1; else hi = mid;
    }
    return lo > 0 ? arr[lo - 1] : null;
  }

  function statusAt(rec, t) {
    if (rec.start >= 0 && rec.start <= t) {
      if (t < rec.end) return 'playing';
      return 'done';
    }
    if (rec.discardAt >= 0 && rec.discardAt <= t) return 'discarded';
    return 'pending';
  }

  /** 某通知在时刻 t 的片段状态。 */
  function notificationAt(tl, noteId, t) {
    var note = tl.notes[noteId];
    if (!note) return null;
    var parts = [];
    for (var i = 0; i < note.recs.length; i++) {
      var rec = note.recs[i];
      parts.push({
        partIndex: i,
        text: rec.text,
        ms: rec.ms,
        start: rec.start,
        end: rec.end,
        discardAt: rec.discardAt,
        reason: rec.reason,
        status: statusAt(rec, t)
      });
    }
    return {
      noteId: note.id,
      submittedAt: note.at,
      key: note.key,
      priority: note.priority,
      until: note.until,
      submit: note.submit,
      alive: note.alive,
      parts: parts
    };
  }

  /** 导出全部片段（完整模拟后的最终状态）。 */
  function exportTimeline(tl) {
    var out = new Array(tl.records.length);
    for (var i = 0; i < tl.records.length; i++) {
      var rec = tl.records[i];
      var note = tl.notes[rec.noteId];
      out[i] = {
        submittedAt: note.at,
        key: note.key,
        priority: note.priority,
        until: note.until,
        submit: note.submit,
        noteId: note.id,
        partIndex: rec.partIndex,
        text: rec.text,
        ms: rec.ms,
        start: rec.start >= 0 ? rec.start : null,
        end: rec.end >= 0 ? rec.end : null,
        status: rec.reason ? 'discarded' : (rec.status === 'playing' ? 'done' : rec.status),
        discardAt: rec.discardAt >= 0 ? rec.discardAt : null,
        discardReason: rec.reason ? REASON_NAME[rec.reason] : null
      };
    }
    return {
      stats: tl.stats,
      segments: out
    };
  }

  function toCSV(tl) {
    var lines = ['key,priority,until,submit,partIndex,text,ms,start,end,status,discardAt,discardReason'];
    function q(s) {
      s = s == null ? '' : String(s);
      if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
      return s;
    }
    for (var i = 0; i < tl.records.length; i++) {
      var rec = tl.records[i];
      var note = tl.notes[rec.noteId];
      lines.push([
        q(note.key), note.priority, note.until, note.submit, rec.partIndex,
        q(rec.text), rec.ms,
        rec.start >= 0 ? rec.start : '', rec.end >= 0 ? rec.end : '',
        rec.status, rec.discardAt >= 0 ? rec.discardAt : '',
        rec.reason ? REASON_NAME[rec.reason] : ''
      ].join(','));
    }
    return lines.join('\n');
  }

  return {
    MAX_COMMANDS: MAX_COMMANDS,
    MAX_PARTS: MAX_PARTS,
    MAX_TIME: MAX_TIME,
    MIN_MS: MIN_MS,
    MAX_MS: MAX_MS,
    REASON_NAME: REASON_NAME,
    normalize: normalize,
    simulate: simulate,
    prepare: function (input) {
      var n = normalize(input);
      if (!n.ok) return n;
      var tl = simulate(n.commands);
      tl.inputStats = n.stats;
      return tl;
    },
    stateAt: stateAt,
    playingAt: playingAt,
    mutedAt: mutedAt,
    waitingAt: waitingAt,
    nextEventTime: nextEventTime,
    prevEventTime: prevEventTime,
    statusAt: statusAt,
    notificationAt: notificationAt,
    exportTimeline: exportTimeline,
    toCSV: toCSV
  };
});
