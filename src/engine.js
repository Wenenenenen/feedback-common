// src/engine.js
// 嵌套房间裁区求值引擎（纯逻辑，无 DOM 依赖；浏览器 / Node 通用）
//
// 语义约定：
//   所有裁框均为整数半开区间 [x0, y0, x1, y1)，格点锚点为整数坐标 (x, y)。
//   引用变换按题目顺序作用于子房间内的“点”：
//     1) 绕子房间原点镜像横坐标：x -> -x
//     2) 逆时针旋转 quarterTurns 个 90°（R(x,y)=(-y,x)）
//     3) 加上引用原点 origin 平移
//   半开裁框的变换：变换四个角点锚点后取 min/max，再 +1 还原半开框。
//   记录按数组顺序叠放：paint 着色、erase 擦除（盖去底色）、ref 子房间合成；
//   子房间返回 blank 时不改写父层，color / erase 都会透到父层并覆盖父层当前值，
//   因此擦除作用经多层引用仍然保留。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.NTCEngine = factory();
})(typeof globalThis !== 'undefined' ? globalThis : self, function () {
  'use strict';

  const LIMITS = {
    MAX_ROOMS: 512,
    MAX_RECORDS: 60000,
    MAX_DEPTH: 10000,
    MAX_WINDOW: 256,
    COORD_LIMIT: 1e15 // 输入坐标允许的绝对值上限（远小于 2^53）
  };

  const KIND = { BLANK: 0, COLOR: 1, ERASE: 2 };
  const KIND_NAME = ['blank', 'color', 'erase'];

  // 二面角变换线性系数表 MAP[mirrorX][quarterTurns] = [a, b, c, d]
  // 正向：gx = a*lx + b*ly + tx;  gy = c*lx + d*ly + ty
  // mirrorX=0: q0 ( x, y)  q1 (-y, x)  q2 (-x,-y)  q3 ( y,-x)
  // mirrorX=1: q0 (-x, y)  q1 (-y,-x)  q2 ( x,-y)  q3 ( y, x)
  const MAP = [
    [[1, 0, 0, 1], [0, -1, 1, 0], [-1, 0, 0, -1], [0, 1, -1, 0]],
    [[-1, 0, 0, 1], [0, -1, -1, 0], [1, 0, 0, -1], [0, 1, 1, 0]]
  ];

  function isInt(v) { return typeof v === 'number' && Number.isInteger(v); }
  function isSafeCoord(v) { return isInt(v) && Math.abs(v) <= LIMITS.COORD_LIMIT; }
  function boxEmpty(b) { return !(b[2] > b[0] && b[3] > b[1]); }
  function cloneBox(b) { return [b[0], b[1], b[2], b[3]]; }

  function intersect(a, b) {
    const x0 = Math.max(a[0], b[0]), y0 = Math.max(a[1], b[1]);
    const x1 = Math.min(a[2], b[2]), y1 = Math.min(a[3], b[3]);
    return x1 > x0 && y1 > y0 ? [x0, y0, x1, y1] : null;
  }
  function contains(b, x, y) {
    return x >= b[0] && y >= b[1] && x < b[2] && y < b[3];
  }
  // 仿射变换 m = [a,b,c,d,tx,ty] 作用于点
  function mapPoint(m, p) {
    return [m[0] * p[0] + m[1] * p[1] + m[4], m[2] * p[0] + m[3] * p[1] + m[5]];
  }
  // 半开整数框经整数仿射（带符号置换）变换后仍是半开整数框
  function mapBox(m, b) {
    const corners = [[b[0], b[1]], [b[2] - 1, b[1]], [b[0], b[3] - 1], [b[2] - 1, b[3] - 1]];
    let mnx = Infinity, mny = Infinity, mxx = -Infinity, mxy = -Infinity;
    for (const c of corners) {
      const p = mapPoint(m, c);
      if (p[0] < mnx) mnx = p[0];
      if (p[1] < mny) mny = p[1];
      if (p[0] > mxx) mxx = p[0];
      if (p[1] > mxy) mxy = p[1];
    }
    return [mnx, mny, mxx + 1, mxy + 1];
  }
  // 正向矩阵为带符号正交阵，逆映射 = 线性部分转置
  function invertPoint(m, g) {
    const px = g[0] - m[4], py = g[1] - m[5];
    return [m[0] * px + m[2] * py, m[1] * px + m[3] * py];
  }
  function invertMap(m) {
    return [m[0], m[2], m[1], m[3], -(m[0] * m[4] + m[2] * m[5]), -(m[1] * m[4] + m[3] * m[5])];
  }
  // 复合：先做 M 再做 F，返回 F∘M
  function compose(F, M) {
    return [
      F[0] * M[0] + F[1] * M[2],
      F[0] * M[1] + F[1] * M[3],
      F[2] * M[0] + F[3] * M[2],
      F[2] * M[1] + F[3] * M[3],
      F[0] * M[4] + F[1] * M[5] + F[4],
      F[2] * M[4] + F[3] * M[5] + F[5]
    ];
  }
  const IDENTITY = [1, 0, 0, 1, 0, 0];

  const COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

  function err(code, message, roomId, recordIndex) {
    return { code, message, room: roomId == null ? null : roomId, record: recordIndex == null ? null : recordIndex };
  }

  // ---------------------------------------------------------------- 归一化 + 校验
  function normalize(data) {
    const errors = [];
    const warnings = [];
    const model = { rooms: new Map(), rootId: null, crop: null, limits: LIMITS };

    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, errors: [err('schema', '顶层必须是 JSON 对象')], warnings, model: null };
    }
    const rawRooms = data.rooms;
    if (!Array.isArray(rawRooms)) {
      return { ok: false, errors: [err('schema', '缺少 rooms 数组')], warnings, model: null };
    }
    if (rawRooms.length > LIMITS.MAX_ROOMS) {
      errors.push(err('limit', `房间模板数量 ${rawRooms.length} 超过上限 ${LIMITS.MAX_ROOMS}`));
    }
    let totalRecords = 0;
    for (const r of rawRooms) totalRecords += (r && Array.isArray(r.records)) ? r.records.length : 0;
    if (totalRecords > LIMITS.MAX_RECORDS) {
      errors.push(err('limit', `记录总数 ${totalRecords} 超过上限 ${LIMITS.MAX_RECORDS}`));
    }

    if (typeof data.root !== 'string' || !data.root) {
      errors.push(err('schema', '缺少字符串类型的 root 根模板 id'));
    }

    // crop（可选的初始观察窗建议）
    if (data.crop !== undefined) {
      if (Array.isArray(data.crop) && data.crop.length === 4 &&
          data.crop.every(isInt) && data.crop[2] > data.crop[0] && data.crop[3] > data.crop[1]) {
        if (data.crop.every(isSafeCoord)) model.crop = data.crop.slice();
        else errors.push(err('bounds', 'crop 坐标超出安全整数范围'));
      } else {
        errors.push(err('schema', 'crop 必须是 4 个整数组成的半开框 [x0,y0,x1,y1)'));
      }
    }

    const seen = new Set();
    rawRooms.forEach((raw, roomIdx) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        errors.push(err('schema', `rooms[${roomIdx}] 不是对象`));
        return;
      }
      const id = raw.id;
      if (typeof id !== 'string' || !id) {
        errors.push(err('schema', `rooms[${roomIdx}] 缺少字符串 id`));
        return;
      }
      if (seen.has(id)) {
        errors.push(err('duplicate', `房间 id "${id}" 重复`, id));
        return;
      }
      seen.add(id);

      const b = raw.bounds;
      if (!Array.isArray(b) || b.length !== 4 || !b.every(isInt) || b[2] <= b[0] || b[3] <= b[1]) {
        errors.push(err('bounds', `房间 "${id}" 的 bounds 必须是 4 个整数且 x1>x0、y1>y0 的半开框`, id));
        return;
      }
      if (!b.every(isSafeCoord)) {
        errors.push(err('bounds', `房间 "${id}" 的 bounds 坐标超出安全整数范围`, id));
        return;
      }
      const room = { id, bounds: b.slice(), records: [], refEdges: [] };
      model.rooms.set(id, room);

      if (!Array.isArray(raw.records)) {
        errors.push(err('schema', `房间 "${id}" 缺少 records 数组`, id));
        return;
      }
      raw.records.forEach((rr, i) => {
        const loc = () => `房间 "${id}" records[${i}]`;
        if (!rr || typeof rr !== 'object' || Array.isArray(rr)) {
          errors.push(err('schema', `${loc()} 不是对象`, id, i));
          return;
        }
        if (rr.op === 'paint' || rr.op === 'erase') {
          const x = rr.x, y = rr.y;
          const w = rr.w === undefined ? 1 : rr.w;
          const h = rr.h === undefined ? 1 : rr.h;
          if (!isInt(x) || !isInt(y) || !isInt(w) || !isInt(h) || w <= 0 || h <= 0) {
            errors.push(err('schema', `${loc()} 的 x/y/w/h 必须是整数且 w,h>0`, id, i));
            return;
          }
          const box = [x, y, x + w, y + h];
          if (!box.every(isSafeCoord)) {
            errors.push(err('bounds', `${loc()} 坐标超出安全整数范围`, id, i));
            return;
          }
          if (rr.op === 'paint' && !(typeof rr.color === 'string' && COLOR_RE.test(rr.color))) {
            errors.push(err('schema', `${loc()} 的 color 必须是 #rgb 或 #rrggbb`, id, i));
            return;
          }
          // 裁框越界
          if (box[0] < b[0] || box[1] < b[1] || box[2] > b[2] || box[3] > b[3]) {
            errors.push(err('out-of-bounds',
              `${loc()} 裁框 [${box.join(',')}] 越出模板 bounds [${b.join(',')}]`, id, i));
          }
          room.records.push({ op: rr.op, box, color: rr.op === 'paint' ? rr.color : null, index: i });
        } else if (rr.op === 'ref') {
          if (typeof rr.room !== 'string' || !rr.room) {
            errors.push(err('schema', `${loc()} 缺少目标 room id`, id, i));
            return;
          }
          const origin = Array.isArray(rr.origin) ? rr.origin : null;
          if (!origin || origin.length !== 2 || !origin.every(isInt)) {
            errors.push(err('schema', `${loc()} 的 origin 必须是两个整数`, id, i));
            return;
          }
          if (!origin.every(isSafeCoord)) {
            errors.push(err('bounds', `${loc()} 的 origin 超出安全整数范围`, id, i));
            return;
          }
          const mirror = rr.mirrorX === true;
          let q = rr.quarterTurns === undefined ? 0 : rr.quarterTurns;
          if (!isInt(q)) {
            errors.push(err('schema', `${loc()} 的 quarterTurns 必须是整数`, id, i));
            return;
          }
          q = ((q % 4) + 4) % 4;
          const [a, bb, c, d] = MAP[mirror ? 1 : 0][q];
          const M = [a, bb, c, d, origin[0], origin[1]];
          const rec = {
            op: 'ref', targetId: rr.room, origin: origin.slice(),
            mirrorX: mirror, quarterTurns: q, map: M,
            box: null, targetOk: false, cyclic: false, index: i
          };
          room.records.push(rec);
          room.refEdges.push(rec);
        } else {
          errors.push(err('schema', `${loc()} 的 op 只能是 paint / erase / ref`, id, i));
        }
      });
    });

    // 根模板
    if (typeof data.root === 'string') {
      if (model.rooms.has(data.root)) model.rootId = data.root;
      else errors.push(err('missing-root', `根模板 "${data.root}" 不存在`));
    }

    // 引用目标解析、变换后裁框计算与越界检查
    for (const room of model.rooms.values()) {
      for (const rec of room.records) {
        if (rec.op !== 'ref') continue;
        const target = model.rooms.get(rec.targetId);
        if (!target) {
          errors.push(err('missing-ref',
            `房间 "${room.id}" records[${rec.index}] 引用了不存在的模板 "${rec.targetId}"`,
            room.id, rec.index));
          rec.box = null;
          continue;
        }
        rec.targetOk = true;
        rec.box = mapBox(rec.map, target.bounds);
        if (!rec.box.every(Number.isSafeInteger)) {
          errors.push(err('bounds',
            `房间 "${room.id}" records[${rec.index}] 变换后坐标超出安全整数范围`,
            room.id, rec.index));
        }
        const b = room.bounds;
        if (rec.box[0] < b[0] || rec.box[1] < b[1] || rec.box[2] > b[2] || rec.box[3] > b[3]) {
          errors.push(err('out-of-bounds',
            `房间 "${room.id}" records[${rec.index}] 引用 "${rec.targetId}" 变换后裁框 [${rec.box.join(',')}] 越出模板 bounds [${b.join(',')}]`,
            room.id, rec.index));
        }
      }
    }

    // 同层引用裁框不得重叠（着色/擦除允许盖引用，故只查 ref×ref）
    for (const room of model.rooms.values()) {
      const refs = room.refEdges.filter(r => r.box);
      refs.sort((p, q) => p.box[0] - q.box[0] || p.box[1] - q.box[1]);
      let reported = 0;
      for (let i = 0; i < refs.length && reported < 20; i++) {
        for (let j = i + 1; j < refs.length; j++) {
          const A = refs[i].box, B = refs[j].box;
          if (B[0] >= A[2]) break; // x 轴已不可能相交
          if (intersect(A, B)) {
            const e = err('overlap',
              `房间 "${room.id}" records[${refs[i].index}] 与 records[${refs[j].index}] 的引用裁框在 [${intersect(A, B).join(',')}] 重叠`,
              room.id, refs[i].index);
            e.extraIndex = refs[j].index;
            errors.push(e);
            if (++reported >= 20) break;
          }
        }
      }
    }

    // 循环检测：Tarjan 强连通分量，记录回路边与成环记录链
    const cycles = detectCycles(model);
    for (const cyc of cycles) errors.push(cyc);

    return { ok: errors.length === 0, errors, warnings, model, cycles };
  }

  function detectCycles(model) {
    const indexOf = new Map(), low = new Map(), stack = [], onStack = new Set();
    let timer = 0;
    const sccs = [];
    const adj = (room) => room.refEdges.filter(e => e.targetOk).map(e => model.rooms.get(e.targetId));

    function strong(v) {
      indexOf.set(v.id, timer); low.set(v.id, timer); timer++;
      stack.push(v); onStack.add(v.id);
      for (const w of adj(v)) {
        if (!indexOf.has(w.id)) { strong(w); low.set(v.id, Math.min(low.get(v.id), low.get(w.id))); }
        else if (onStack.has(w.id)) low.set(v.id, Math.min(low.get(v.id), indexOf.get(w.id)));
      }
      if (low.get(v.id) === indexOf.get(v.id)) {
        const comp = [];
        let w;
        do { w = stack.pop(); onStack.delete(w.id); comp.push(w); } while (w !== v);
        sccs.push(comp);
      }
    }
    for (const room of model.rooms.values()) if (!indexOf.has(room.id)) strong(room);

    const out = [];
    const cyclicRooms = new Set();
    for (const comp of sccs) {
      if (comp.length === 1) {
        const self = comp[0].refEdges.find(e => e.targetOk && e.targetId === comp[0].id);
        if (!self) continue;
        cyclicRooms.add(comp[0].id);
        self.cyclic = true;
        out.push(err('cycle',
          `模板循环：房间 "${comp[0].id}" records[${self.index}] 直接引用自身`,
          comp[0].id, self.index));
        continue;
      }
      comp.forEach(r => cyclicRooms.add(r.id));
      // 在 SCC 内找一条具体成环路径，给出相关记录
      const start = comp[0];
      const path = [];
      const visited = new Set();
      let cur = start;
      while (true) {
        visited.add(cur.id);
        const edge = cur.refEdges.find(e => e.targetOk && cyclicRooms.has(e.targetId) &&
          (e.targetId === start.id || !visited.has(e.targetId)));
        if (!edge) break;
        path.push({ room: cur.id, record: edge.index, target: edge.targetId });
        edge.cyclic = true;
        if (edge.targetId === start.id) break;
        cur = model.rooms.get(edge.targetId);
      }
      const chain = path.map(p => `"${p.room}" records[${p.record}] -> "${p.target}"`).join('  ');
      out.push(err('cycle',
        `模板循环（${comp.length} 个房间互相引用）：${chain}`,
        start.id, path.length ? path[0].record : null));
    }
    // 标记所有两端都在环 SCC 内的边为回路边（渲染时跳过，保证不死循环）
    for (const room of model.rooms.values()) {
      for (const e of room.refEdges) {
        if (e.targetOk && cyclicRooms.has(room.id) && cyclicRooms.has(e.targetId)) e.cyclic = true;
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- 窗口栅格化
  // win = 根模板坐标系下的半开框，边长均 <= 256
  function renderWindow(model, rootId, win) {
    const issues = [];
    const [x0, y0, x1, y1] = win;
    const W = x1 - x0, H = y1 - y0;
    if (W <= 0 || H <= 0 || W > LIMITS.MAX_WINDOW || H > LIMITS.MAX_WINDOW) {
      throw new Error(`观察窗边长需在 1..${LIMITS.MAX_WINDOW} 之间`);
    }
    const kinds = new Uint8Array(W * H);
    const colorIdx = new Uint16Array(W * H);
    const palette = [];
    const paletteMap = new Map();
    const intern = (color) => {
      let i = paletteMap.get(color);
      if (i === undefined) { i = palette.length; palette.push(color); paletteMap.set(color, i); }
      return i;
    };
    let frames = 0, fills = 0, scans = 0;

    const fill = (clip, kind, ci) => {
      const [cx0, cy0, cx1, cy1] = clip;
      for (let gy = cy0; gy < cy1; gy++) {
        let off = (gy - y0) * W + (cx0 - x0);
        for (let gx = cx0; gx < cx1; gx++, off++) {
          kinds[off] = kind;
          if (kind === KIND.COLOR) colorIdx[off] = ci;
        }
      }
      fills++;
    };

    const root = model.rooms.get(rootId);
    if (!root) throw new Error(`根模板 "${rootId}" 不存在`);

    function render(room, localRect, F, depth) {
      frames++;
      if (depth > LIMITS.MAX_DEPTH) {
        issues.push({ code: 'depth', message: `递归深度超过 ${LIMITS.MAX_DEPTH}，分支已截断`, room: room.id });
        return;
      }
      for (const rec of room.records) {
        scans++;
        if (!rec.box) continue;
        const clip = intersect(localRect, rec.box);
        if (!clip) continue;
        if (rec.op === 'paint') {
          fill(mapBox(F, clip), KIND.COLOR, intern(rec.color));
        } else if (rec.op === 'erase') {
          fill(mapBox(F, clip), KIND.ERASE, 0);
        } else if (rec.op === 'ref') {
          if (!rec.targetOk || rec.cyclic) continue; // 坏引用 / 回路边：校验报告已指出
          const inv = invertMap(rec.map);
          const subLocal = mapBox(inv, clip);
          const F2 = compose(F, rec.map);
          if (!F2.every(Number.isSafeInteger)) {
            issues.push({ code: 'bounds', message: '复合变换超出安全整数范围，分支已截断', room: rec.targetId });
            continue;
          }
          render(model.rooms.get(rec.targetId), subLocal, F2, depth + 1);
        }
      }
    }
    render(root, cloneBox(win), IDENTITY, 0);

    const counts = [0, 0, 0];
    for (const k of kinds) counts[k]++;
    return {
      width: W, height: H, origin: [x0, y0], kinds, colorIdx, palette,
      counts: { blank: counts[0], color: counts[1], erase: counts[2] },
      stats: { frames, fills, scans }, issues
    };
  }

  // 收集观察窗内可见的引用裁框（用于叠加层显示）
  function collectRefs(model, rootId, win) {
    const out = [];
    const root = model.rooms.get(rootId);
    if (!root) return out;
    function walk(room, localRect, F, depth) {
      if (depth > LIMITS.MAX_DEPTH) return;
      for (const rec of room.records) {
        if (rec.op !== 'ref' || !rec.box) continue;
        const clip = intersect(localRect, rec.box);
        if (!clip) continue;
        out.push({
          room: room.id, record: rec.index, target: rec.targetId,
          box: mapBox(F, clip), cyclic: rec.cyclic, broken: !rec.targetOk, depth
        });
        if (rec.targetOk && !rec.cyclic) {
          const subLocal = mapBox(invertMap(rec.map), clip);
          walk(model.rooms.get(rec.targetId), subLocal, compose(F, rec.map), depth + 1);
        }
      }
    }
    walk(root, cloneBox(win), IDENTITY, 0);
    return out;
  }

  // ---------------------------------------------------------------- 单格来源追踪
  function tracePoint(model, rootId, gx, gy) {
    const root = model.rooms.get(rootId);
    if (!root) throw new Error(`根模板 "${rootId}" 不存在`);

    function walk(room, lx, ly, depth) {
      const steps = [];
      if (depth > LIMITS.MAX_DEPTH) return steps;
      for (const rec of room.records) {
        if (!rec.box || !contains(rec.box, lx, ly)) continue;
        if (rec.op === 'paint' || rec.op === 'erase') {
          steps.push({
            room: room.id, record: rec.index, op: rec.op,
            color: rec.color || null, box: cloneBox(rec.box), point: [lx, ly]
          });
        } else {
          const step = {
            room: room.id, record: rec.index, op: 'ref', target: rec.targetId,
            box: cloneBox(rec.box), point: [lx, ly],
            mirrorX: rec.mirrorX, quarterTurns: rec.quarterTurns,
            origin: rec.origin ? rec.origin.slice() : null,
            cyclic: rec.cyclic, broken: !rec.targetOk, child: [], childPoint: null
          };
          if (rec.targetOk && !rec.cyclic) {
            const lp = invertPoint(rec.map, [lx, ly]);
            step.childPoint = lp;
            step.child = walk(model.rooms.get(rec.targetId), lp[0], lp[1], depth + 1);
          }
          steps.push(step);
        }
      }
      return steps;
    }

    // 回放：blank 不改写；color/erase 覆盖；ref 的子结果非 blank 才覆盖
    function replay(steps) {
      let state = { kind: KIND.BLANK, color: null };
      let winner = null;
      for (const s of steps) {
        if (s.op === 'paint') { state = { kind: KIND.COLOR, color: s.color }; winner = s; }
        else if (s.op === 'erase') { state = { kind: KIND.ERASE, color: null }; winner = s; }
        else if (s.op === 'ref' && s.child.length) {
          const sub = replay(s.child);
          if (sub.state.kind !== KIND.BLANK) { state = sub.state; winner = sub.winner; }
        }
      }
      return { state, winner };
    }

    const tree = walk(root, gx, gy, 0);
    const { state, winner } = replay(tree);

    // 胜利者的完整记录链
    const chain = [];
    function findChain(steps, path) {
      for (const s of steps) {
        const p = path.concat([{ room: s.room, record: s.record, op: s.op }]);
        if (s === winner) { chain.push(...p); return true; }
        if (s.op === 'ref' && s.child && findChain(s.child, p)) return true;
      }
      return false;
    }
    findChain(tree, []);

    return {
      point: [gx, gy],
      outcome: { kind: KIND_NAME[state.kind], color: state.color },
      winner: winner ? { room: winner.room, record: winner.record, op: winner.op, color: winner.color || null } : null,
      winnerChain: chain,
      tree
    };
  }

  return {
    LIMITS, KIND, KIND_NAME,
    normalize, renderWindow, collectRefs, tracePoint,
    _internals: { MAP, mapBox, mapPoint, invertPoint, invertMap, compose, intersect, contains, detectCycles }
  };
});
