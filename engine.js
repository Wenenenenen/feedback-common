// 守卫听声传播引擎
// 纯逻辑模块，浏览器与 Node 均可直接 import。
// 时标使用 Number：题目上界 1e12，远低于 Number.MAX_SAFE_INTEGER (9e15)。

export const MAX_SAFE_TICK = Number.MAX_SAFE_INTEGER;

function isInt(v) {
  return typeof v === 'number' && Number.isSafeInteger(v);
}

// 校验整份输入数据，返回 { errors: string[], warnings: string[] }
export function validateData(d) {
  const errors = [];
  const warnings = [];
  if (typeof d !== 'object' || d === null) {
    return { errors: ['数据不是 JSON 对象'], warnings };
  }
  if (!isInt(d.until) || d.until < 0) {
    errors.push('until 必须是非负整数');
  }
  if (!Array.isArray(d.rooms) || d.rooms.length === 0) {
    errors.push('rooms 必须是非空数组');
  } else {
    const seen = new Set();
    for (const r of d.rooms) {
      if (typeof r !== 'string' || r === '') errors.push('房间名必须是非空字符串');
      else if (seen.has(r)) errors.push(`房间名重复: ${r}`);
      seen.add(r);
    }
  }
  const roomSet = new Set(Array.isArray(d.rooms) ? d.rooms : []);

  if (!Array.isArray(d.doors)) {
    errors.push('doors 必须是数组');
  } else {
    const doorIds = new Set();
    d.doors.forEach((door, i) => {
      const where = `doors[${i}]`;
      if (typeof door !== 'object' || door === null) {
        errors.push(`${where} 不是对象`);
        return;
      }
      if (!isInt(door.id) || door.id < 0) errors.push(`${where}.id 必须是非负整数`);
      else if (doorIds.has(door.id)) errors.push(`${where}.id 重复: ${door.id}`);
      doorIds.add(door.id);
      if (!roomSet.has(door.from)) errors.push(`${where}.from 房间不存在: ${door.from}`);
      if (!roomSet.has(door.to)) errors.push(`${where}.to 房间不存在: ${door.to}`);
      if (!isInt(door.ticks) || door.ticks < 0) errors.push(`${where}.ticks 必须是非负整数`);
      if (!isInt(door.loss) || door.loss < 0) errors.push(`${where}.loss 必须是非负整数`);
      if (!Array.isArray(door.open)) {
        errors.push(`${where}.open 必须是区间数组`);
      } else {
        door.open.forEach((iv, j) => {
          const p = `${where}.open[${j}]`;
          if (!Array.isArray(iv) || iv.length !== 2 || !isInt(iv[0]) || !isInt(iv[1])) {
            errors.push(`${p} 必须是两个整数构成的区间 [左, 右]`);
          } else if (iv[0] > iv[1]) {
            errors.push(`${p} 终点 ${iv[1]} 早于起点 ${iv[0]}`);
          }
        });
      }
    });
  }

  if (!Array.isArray(d.pulses)) {
    errors.push('pulses 必须是数组');
  } else if (d.pulses.length === 0) {
    warnings.push('pulses 为空，没有可计算的声音记录');
  } else {
    const pulseIds = new Set();
    d.pulses.forEach((p, i) => {
      const where = `pulses[${i}]`;
      if (typeof p !== 'object' || p === null) {
        errors.push(`${where} 不是对象`);
        return;
      }
      if (!isInt(p.id) || p.id < 0) errors.push(`${where}.id 必须是非负整数`);
      else if (pulseIds.has(p.id)) errors.push(`${where}.id 重复: ${p.id}`);
      pulseIds.add(p.id);
      if (!roomSet.has(p.room)) errors.push(`${where}.room 房间不存在: ${p.room}`);
      if (!isInt(p.tick) || p.tick < 0) errors.push(`${where}.tick 必须是非负整数`);
      if (!isInt(p.power) || p.power < 0 || p.power > 31) {
        errors.push(`${where}.power 必须是 0..31 的整数`);
      }
    });
  }
  return { errors, warnings };
}

// 校验单个开放区间（编辑门时用）。合法返回 null，否则返回错误信息。
export function validateInterval(iv) {
  if (!Array.isArray(iv) || iv.length !== 2 || !isInt(iv[0]) || !isInt(iv[1])) {
    return '区间必须是两个整数 [左, 右]';
  }
  if (iv[0] > iv[1]) return `终点 ${iv[1]} 不晚于起点 ${iv[0]}，拒绝修改`;
  return null;
}

// 合并左闭右开区间。相邻（l <= 当前 r）即并入，并集仍为左闭右开。
export function mergeIntervals(intervals) {
  const iv = intervals
    .filter(([l, r]) => r > l)
    .map(([l, r]) => [l, r])
    .sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  const out = [];
  for (const [l, r] of iv) {
    const last = out[out.length - 1];
    if (last && l <= last[1]) {
      if (r > last[1]) last[1] = r;
    } else {
      out.push([l, r]);
    }
  }
  return out;
}

// 在已合并的开放并集上，求 ready 时刻（含）之后最早的出发时刻 t，
// 使 [t, t+ticks) 完整落在某个开放区间内；不存在返回 null。
// ticks=0 时视为瞬时穿越：出发拍本身必须落在左闭右开区间内。
export function earliestDeparture(merged, ready, ticks) {
  for (const [l, r] of merged) {
    const t = Math.max(ready, l);
    if (ticks === 0) {
      if (t < r) return t;
    } else if (t + ticks <= r) {
      return t;
    }
  }
  return null;
}

// 二叉最小堆：(到达拍升序, 剩余响度降序, 房间序号升序)
class Heap {
  constructor() { this.a = []; }
  get size() { return this.a.length; }
  push(node) {
    const a = this.a;
    a.push(node);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.less(a[i], a[p])) { [a[i], a[p]] = [a[p], a[i]]; i = p; } else break;
    }
  }
  pop() {
    const a = this.a;
    const top = a[0];
    const last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < a.length && this.less(a[l], a[m])) m = l;
        if (r < a.length && this.less(a[r], a[m])) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m], a[i]];
        i = m;
      }
    }
    return top;
  }
  less(x, y) {
    if (x.tick !== y.tick) return x.tick < y.tick;
    if (x.power !== y.power) return x.power > y.power;
    return x.room < y.room;
  }
}

// 对一条声音记录计算全图传播。
// 返回 { labels: 每房标号数组(null=不可达), until, pulse }
// 标号: { tick, power, door: 入房门 id|null, prev: 前驱标号|null }
export function propagate(data, pulse) {
  const n = data.rooms.length;
  const index = new Map(data.rooms.map((name, i) => [name, i]));
  const adj = Array.from({ length: n }, () => []);
  const mergedCache = new Map();
  for (const door of data.doors) {
    adj[index.get(door.from)].push(door);
    mergedCache.set(door.id, mergeIntervals(door.open));
  }

  const labels = new Array(n).fill(null);
  const settled = new Uint8Array(n);
  const heap = new Heap();
  const src = index.get(pulse.room);
  labels[src] = { tick: pulse.tick, power: pulse.power, door: null, prev: null };
  heap.push({ tick: pulse.tick, power: pulse.power, room: src });

  while (heap.size) {
    const top = heap.pop();
    const u = top.room;
    if (settled[u]) continue;
    const cur = labels[u];
    // 过期标号：已有更优（更早拍，或同拍更响）
    if (top.tick > cur.tick || (top.tick === cur.tick && top.power < cur.power)) continue;
    settled[u] = 1;

    for (const door of adj[u]) {
      const dep = earliestDeparture(mergedCache.get(door.id), cur.tick, door.ticks);
      if (dep === null) continue;
      const arr = dep + door.ticks;
      if (arr > data.until) continue;          // 截止拍之后到达不计
      const np = cur.power - door.loss;
      if (np < 0) continue;                     // 响度为负不能通过
      const v = index.get(door.to);
      const old = labels[v];
      const better = !old || arr < old.tick || (arr === old.tick && np > old.power);
      if (better) {
        const label = { tick: arr, power: np, door: door.id, prev: cur };
        labels[v] = label;
        heap.push({ tick: arr, power: np, room: v });
      }
    }
  }
  return { labels, until: data.until, pulse };
}

// 从标号重建门序列与房间序列
export function rebuildPath(labels, roomIndex) {
  const doors = [];
  const rooms = [];
  let label = labels[roomIndex];
  while (label) {
    if (label.door !== null) doors.push(label.door);
    rooms.push(label);
    label = label.prev;
  }
  rooms.reverse();
  doors.reverse();
  return { doors, roomLabels: rooms };
}

// 生成导出用的每房结果（房间名路径版本）
export function buildExport(data, result) {
  const idxOf = new Map();
  result.labels.forEach((lb, i) => { if (lb) idxOf.set(lb, i); });
  return data.rooms.map((name, i) => {
    const label = result.labels[i];
    if (!label) return { room: name, reachable: false, tick: null, power: null, doors: [], path: [] };
    const { doors, roomLabels } = rebuildPath(result.labels, i);
    return {
      room: name,
      reachable: true,
      tick: label.tick,
      power: label.power,
      doors,
      path: roomLabels.map((lb) => data.rooms[idxOf.get(lb)]),
    };
  });
}
