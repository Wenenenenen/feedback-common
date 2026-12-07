'use strict';
/*
 * 区块灯光回放引擎
 * - 64 个 16^3 区块，每通道灯值 0..15，六邻传播
 * - 实心格不发光、不传光；默认各通道衰减 1（可按格覆盖 1..15）
 * - 卸载即时断开传播；重载保留卸载前格子设置
 * - 区块间只通过面上传入值（inflow）耦合，区块内部 BFS 求稳态
 */
(function (global) {
  const CS = 16;
  const CV = CS * CS * CS;                 // 4096
  const MAX_CHUNKS = 64;
  const MAX_EVENTS = 20000;
  const DIR_DELTA = [[-1,0,0],[1,0,0],[0,-1,0],[0,1,0],[0,0,-1],[0,0,1]];
  const AXIS_OF = [0, 0, 1, 1, 2, 2];
  const SIGN_OF = [-1, 1, -1, 1, -1, 1];

  // 本地六邻表：跨区块面记 -1
  const NB = new Int16Array(CV * 6);
  for (let p = 0; p < CV; p++) {
    const x = p & 15, y = (p >> 4) & 15, z = (p >> 8) & 15;
    for (let d = 0; d < 6; d++) {
      const nx = x + DIR_DELTA[d][0], ny = y + DIR_DELTA[d][1], nz = z + DIR_DELTA[d][2];
      NB[p * 6 + d] = (nx < 0 || nx > 15 || ny < 0 || ny > 15 || nz < 0 || nz > 15)
        ? -1 : (nx | (ny << 4) | (nz << 8));
    }
  }

  // 格子状态（Uint32）：
  // bit0 实心；emit r 1..4 / g 5..8 / b 9..12；attn r 13..16 / g 17..20 / b 21..24
  const DEFAULT_ATTN = (1 << 13) | (1 << 17) | (1 << 21);
  function packCell(solid, em, attn) {
    em = em || [0, 0, 0];
    attn = attn || [1, 1, 1];
    return (solid ? 1 : 0)
      | ((em[0] & 15) << 1) | ((em[1] & 15) << 5) | ((em[2] & 15) << 9)
      | ((attn[0] & 15) << 13) | ((attn[1] & 15) << 17) | ((attn[2] & 15) << 21);
  }
  function cellSolid(c) { return c & 1; }
  function cellEmit(c) { return [(c >>> 1) & 15, (c >>> 5) & 15, (c >>> 9) & 15]; }
  function cellAttn(c) { return [(c >>> 13) & 15, (c >>> 17) & 15, (c >>> 21) & 15]; }

  // 灯光（Uint16）：r 0..3 / g 4..7 / b 8..11
  function packLight(r, g, b) { return (r & 15) | ((g & 15) << 4) | ((b & 15) << 8); }
  function chMax(a, b) {
    const r = Math.max(a & 15, b & 15);
    const g = Math.max((a >> 4) & 15, (b >> 4) & 15);
    const bl = Math.max((a >> 8) & 15, (b >> 8) & 15);
    return r | (g << 4) | (bl << 8);
  }
  function chGt(a, b) {
    return (a & 15) > (b & 15)
      || ((a >> 4) & 15) > ((b >> 4) & 15)
      || ((a >> 8) & 15) > ((b >> 8) & 15);
  }
  // 传入值 = 源灯值扣目标格各通道衰减，最低 0
  function attenuate(L, attn) {
    const r = L & 15, g = (L >> 4) & 15, b = (L >> 8) & 15;
    const rr = r > attn[0] ? r - attn[0] : 0;
    const gg = g > attn[1] ? g - attn[1] : 0;
    const bb = b > attn[2] ? b - attn[2] : 0;
    return rr | (gg << 4) | (bb << 8);
  }

  function keyOf(cx, cy, cz) { return ((cx + 128) << 16) | ((cy + 128) << 8) | (cz + 128); }
  function unpackKey(k) { return [(k >> 16) - 128, ((k >> 8) & 255) - 128, (k & 255) - 128]; }
  function idxOf(x, y, z) { return (x & 15) | ((y & 15) << 4) | ((z & 15) << 8); }

  class Chunk {
    constructor(id, key, cx, cy, cz) {
      this.id = id;
      this.key = key;
      this.cx = cx; this.cy = cy; this.cz = cz;
      this.loaded = true;
      this.cells = new Uint32Array(CV).fill(DEFAULT_ATTN);
      this.light = new Uint16Array(CV);
      this.inflow = [0,1,2,3,4,5].map(() => new Uint16Array(CV)); // 仅面格可能非零
      this.snap = new Uint16Array(CV);
    }
  }

  class LightEngine {
    constructor() { this.reset(); }

    reset() {
      this.chunks = new Map();
      this.list = [];
      this.steps = [];
      this.errors = [];
      this.pool = new Uint16Array(256 * 1024);
      this.poolLen = 0;
      this._mark = new Uint8Array(MAX_CHUNKS);
      this._dirty = [];
      this._queue = new Uint16Array(CV);
      this._flag = new Uint8Array(CV);
      this.onStep = null;
    }

    ensureChunk(cx, cy, cz, allowCreate) {
      const key = keyOf(cx, cy, cz);
      let c = this.chunks.get(key);
      if (c || !allowCreate) return c;
      if (this.list.length >= MAX_CHUNKS) {
        this.errors.push('区块数量超过 ' + MAX_CHUNKS + '，跳过 (' + cx + ',' + cy + ',' + cz + ')');
        return null;
      }
      c = new Chunk(this.list.length, key, cx, cy, cz);
      this.chunks.set(key, c);
      this.list.push(c);
      return c;
    }

    neighbor(c, d) {
      const dv = DIR_DELTA[d];
      return this.chunks.get(keyOf(c.cx + dv[0], c.cy + dv[1], c.cz + dv[2])) || null;
    }

    // 重算 c 在 d 方向面上的全部传入值：
    // inflow[d] 表示「沿 d 轴方向、来自 -d 侧邻居」的传入，落在 c 的 0 面，
    // 取自邻居的 15 面（d 为负时两侧翻转）。
    refreshFace(c, d) {
      const c2 = this.neighbor(c, d);
      const a = AXIS_OF[d], s = SIGN_OF[d];
      const face = c.inflow[d];
      const srcCoord = s > 0 ? 0 : 15;   // c2 朝 c 的面
      const tgtCoord = s > 0 ? 15 : 0;   // c 朝 c2 的面
      for (let u = 0; u < 16; u++) for (let v = 0; v < 16; v++) {
        let ps, pt;
        if (a === 0) { ps = srcCoord | (u << 4) | (v << 8); pt = tgtCoord | (u << 4) | (v << 8); }
        else if (a === 1) { ps = u | (srcCoord << 4) | (v << 8); pt = u | (tgtCoord << 4) | (v << 8); }
        else { ps = u | (v << 4) | (srcCoord << 8); pt = u | (v << 4) | (tgtCoord << 8); }
        const tc = c.cells[pt];
        face[pt] = (!c2 || !c2.loaded || cellSolid(tc))
          ? 0 : attenuate(c2.light[ps], cellAttn(tc));
      }
    }

    // 单区块从零求稳态：种子 = 自身发光 + 六面传入，本地 BFS
    recompute(c) {
      const cells = c.cells, light = c.light, inflow = c.inflow;
      const queue = this._queue, flag = this._flag;
      light.fill(0);
      let qh = 0, qt = 0;
      for (let p = 0; p < CV; p++) {
        const cell = cells[p];
        if (cellSolid(cell)) continue;
        let v = packCellEmit(cell);
        for (let d = 0; d < 6; d++) {
          const iv = inflow[d][p];
          if (iv) v = chMax(v, iv);
        }
        if (v) { light[p] = v; queue[qt++] = p; flag[p] = 1; }
      }
      while (qh < qt) {
        const p = queue[qh++];
        flag[p] = 0;
        const L = light[p];
        const base = p * 6;
        for (let d = 0; d < 6; d++) {
          const q = NB[base + d];
          if (q < 0) continue;                 // 跨区块：由面传入负责
          const qc = cells[q];
          if (cellSolid(qc)) continue;         // 实心不传光
          const cand = attenuate(L, cellAttn(qc));
          if (cand && chGt(cand, light[q])) {
            light[q] = chMax(light[q], cand);
            if (!flag[q]) { flag[q] = 1; queue[qt++] = q; }
          }
        }
      }
    }

    mark(c) {
      if (!this._mark[c.id]) { this._mark[c.id] = 1; this._dirty.push(c); }
    }

    // 迭代到区块间不动点：面传入变化才会重新点亮邻区
    settle() {
      const dirty = this._dirty, mark = this._mark;
      let guard = 0;
      while (dirty.length) {
        const c = dirty.shift();
        mark[c.id] = 0;
        if (!c.loaded) continue;
        this.recompute(c);
        for (let d = 0; d < 6; d++) {
          const c2 = this.neighbor(c, d);
          if (!c2 || !c2.loaded) continue;
          const a = AXIS_OF[d], s = SIGN_OF[d];
          const srcCoord = s > 0 ? 15 : 0;    // c 朝 c2 的面
          const tgtCoord = s > 0 ? 0 : 15;    // c2 朝 c 的面
          const face = c2.inflow[d ^ 1];
          let changed = false;
          for (let u = 0; u < 16; u++) for (let v = 0; v < 16; v++) {
            let ps, pt;
            if (a === 0) { ps = srcCoord | (u << 4) | (v << 8); pt = tgtCoord | (u << 4) | (v << 8); }
            else if (a === 1) { ps = u | (srcCoord << 4) | (v << 8); pt = u | (tgtCoord << 4) | (v << 8); }
            else { ps = u | (v << 4) | (srcCoord << 8); pt = u | (v << 4) | (tgtCoord << 8); }
            const tc = c2.cells[pt];
            const nv = cellSolid(tc) ? 0 : attenuate(c.light[ps], cellAttn(tc));
            if (face[pt] !== nv) { face[pt] = nv; changed = true; }
          }
          if (changed) this.mark(c2);
        }
        if (++guard > 4096) { this.errors.push('传播迭代未收敛，已强制停止'); break; }
      }
    }

    _snapshot(cands) {
      for (const c of cands) c.snap.set(c.light);
    }

    _ensurePool(add) {
      const need = this.poolLen + add;
      if (need <= this.pool.length) return;
      let n = this.pool.length;
      while (n < need) n *= 2;
      const np = new Uint16Array(n);
      np.set(this.pool.subarray(0, this.poolLen));
      this.pool = np;
    }

    // 对比候选区块；仅记录前后都加载且光值有变化的区块
    _diff(cands, beforeLoaded, rec) {
      for (const c of cands) {
        if (!beforeLoaded[c.id] || !c.loaded) continue;
        const snap = c.snap, light = c.light;
        const start = this.poolLen;
        let n = 0;
        this._ensurePool(CV * 3);
        for (let p = 0; p < CV; p++) {
          if (snap[p] !== light[p]) {
            const off = this.poolLen;
            this.pool[off] = p; this.pool[off + 1] = snap[p]; this.pool[off + 2] = light[p];
            this.poolLen += 3; n++;
          }
        }
        if (n) rec.changes.push({ id: c.id, key: c.key, off: start, len: n });
      }
    }

    _candidates(c) {
      const out = [c];
      for (let d = 0; d < 6; d++) {
        const c2 = this.neighbor(c, d);
        if (c2) out.push(c2);
      }
      return out;
    }

    _loadedFlags(cands) {
      const m = new Uint8Array(MAX_CHUNKS);
      for (const c of cands) m[c.id] = c.loaded ? 1 : 0;
      return m;
    }

    load(data, opts) {
      this.reset();
      const d = data || {};
      this.onStep = (opts && typeof opts.onStep === 'function') ? opts.onStep : null;
      const chunks = Array.isArray(d.chunks) ? d.chunks : [];
      const events = Array.isArray(d.events) ? d.events : [];

      // ---- 初始区块与格子 ----
      for (const ch of chunks) {
        if (!ch || !Array.isArray(ch.at)) { this.errors.push('存在缺少 at 的区块定义，已跳过'); continue; }
        const c = this.ensureChunk(ch.at[0] | 0, ch.at[1] | 0, ch.at[2] | 0, true);
        if (!c) continue;
        if (ch.loaded === false) c.loaded = false;
        for (const cell of (Array.isArray(ch.cells) ? ch.cells : [])) {
          if (!cell || !Array.isArray(cell.at)) { this.errors.push('区块 (' + ch.at + ') 存在缺少 at 的格子，已跳过'); continue; }
          const p = idxOf(cell.at[0], cell.at[1], cell.at[2]);
          c.cells[p] = packCell(!!cell.solid, cell.emit, cell.attn || cell.attenuation);
        }
      }

      // ---- 初始面传入 + 全局稳态 ----
      for (const c of this.list) {
        if (!c.loaded) continue;
        for (let dd = 0; dd < 6; dd++) this.refreshFace(c, dd);
        this.mark(c);
      }
      this.settle();
      const initRec = { idx: 0, kind: 'init', target: null, label: '初始状态', changes: [] };
      this.steps.push(initRec);
      if (this.onStep) this.onStep(0, initRec);

      // ---- 逐条事件 ----
      const total = Math.min(events.length, MAX_EVENTS);
      if (events.length > MAX_EVENTS) this.errors.push('事件数超过 ' + MAX_EVENTS + '，多余事件已忽略');
      for (let i = 0; i < total; i++) {
        const ev = events[i] || {};
        const op = String(ev.op || '').toLowerCase();
        if (op === 'unload' || op === 'load') {
          if (!Array.isArray(ev.chunk)) { this._badEvent(i, ev, '缺少 chunk 坐标'); continue; }
          let c = this.ensureChunk(ev.chunk[0] | 0, ev.chunk[1] | 0, ev.chunk[2] | 0, op === 'load');
          if (!c) { this._badEvent(i, ev, '区块不存在且无法创建'); continue; }
          this._eventLoadUnload(i, op, c, ev);
        } else if (op === 'set' || op === 'cell' || op === 'edit' || op === 'update' || op === 'put' || op === 'remove') {
          if (!Array.isArray(ev.chunk) || !Array.isArray(ev.at)) { this._badEvent(i, ev, '缺少 chunk/at 坐标'); continue; }
          const c = this.ensureChunk(ev.chunk[0] | 0, ev.chunk[1] | 0, ev.chunk[2] | 0, true);
          if (!c) continue;
          this._eventSet(i, op, c, ev);
        } else {
          this._badEvent(i, ev, '未知 op: ' + ev.op);
        }
      }
      return {
        chunks: this.list.length,
        events: total,
        steps: this.steps.length,
        poolLen: this.poolLen,
        errors: this.errors
      };
    }

    _badEvent(i, ev, why) {
      this.errors.push('事件 #' + (i + 1) + ' (' + (ev.op || '?') + ')：' + why);
      this.steps.push({ idx: this.steps.length, kind: 'error', target: null, label: '事件 #' + (i + 1) + ' 已跳过：' + why, changes: [] });
    }

    _eventLoadUnload(i, op, c, ev) {
      const rec = { idx: this.steps.length, kind: op, target: [c.cx, c.cy, c.cz], label: '', changes: [] };
      rec.label = (op === 'unload' ? '卸载' : '装载') + ' 区块 (' + c.cx + ',' + c.cy + ',' + c.cz + ')';
      const cands = this._candidates(c);
      const before = this._loadedFlags(cands);
      this._snapshot(cands);

      if (op === 'unload') {
        if (!c.loaded) { rec.label += '（本就未装载）'; }
        c.loaded = false;
        for (let d = 0; d < 6; d++) {
          const c2 = this.neighbor(c, d);
          // 对 c2 而言 c 在它的 -d 侧，要重算的是 c2 的 d^1 面（此时 c 已卸载，应清零）
          if (c2 && c2.loaded) { this.refreshFace(c2, d ^ 1); this.mark(c2); }
        }
        this.settle();
        c.light.fill(0);
      } else {
        c.loaded = true; // 重载：cells 原样保留；light 此前被清零，由 recompute 从 cells 重建
        for (let d = 0; d < 6; d++) this.refreshFace(c, d);
        this.mark(c);
        this.settle();                       // 先让 c 自身从 cells/inflow 恢复灯光
        for (let d = 0; d < 6; d++) {
          const c2 = this.neighbor(c, d);
          if (c2 && c2.loaded) { this.refreshFace(c2, d ^ 1); this.mark(c2); }
        }
        this.settle();                       // 再把恢复后的灯光推回邻居
      }
      this._diff(cands, before, rec);
      this.steps.push(rec);
      if (this.onStep) this.onStep(rec.idx, rec);
    }

    _eventSet(i, op, c, ev) {
      const p = idxOf(ev.at[0], ev.at[1], ev.at[2]);
      const rec = { idx: this.steps.length, kind: 'set', target: [c.cx, c.cy, c.cz], at: ev.at.slice(), label: '', changes: [] };
      const solid = op === 'remove' ? false : !!ev.solid;
      const em = op === 'remove' ? [0, 0, 0] : (Array.isArray(ev.emit) ? ev.emit : [0, 0, 0]);
      const attn = ev.attn || ev.attenuation || [1, 1, 1];
      const before = cellEmit(c.cells[p]);
      rec.label = '改格 (' + ev.at.join(',') + ') @ (' + c.cx + ',' + c.cy + ',' + c.cz + ')：emit '
        + before.join('/') + ' → ' + em.join('/') + (solid ? ' [实心]' : '');

      const cands = this._candidates(c);
      const flags = this._loadedFlags(cands);
      this._snapshot(cands);
      c.cells[p] = packCell(solid, em, attn);

      if (c.loaded) {
        const lx = ev.at[0] & 15, ly = ev.at[1] & 15, lz = ev.at[2] & 15;
        // 格属性变化只可能改变它所在面上的传入
        for (let d = 0; d < 6; d++) {
          const a = AXIS_OF[d], s = SIGN_OF[d];
          const coord = a === 0 ? lx : a === 1 ? ly : lz;
          if ((s < 0 && coord === 0) || (s > 0 && coord === 15)) this.refreshFace(c, d);
        }
        this.mark(c);
        this.settle();
      }
      this._diff(cands, flags, rec);
      this.steps.push(rec);
      if (this.onStep) this.onStep(rec.idx, rec);
    }

    // 裸 RGB 字节：通道交错，坐标 x、y、z 从快到慢
    exportRawRGB(c) {
      const buf = new Uint8Array(CV * 3);
      const light = c.light;
      let k = 0;
      for (let z = 0; z < 16; z++) for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
        const L = light[idxOf(x, y, z)];
        buf[k++] = (L & 15) * 17;
        buf[k++] = ((L >> 4) & 15) * 17;
        buf[k++] = ((L >> 8) & 15) * 17;
      }
      return buf;
    }

    // 造压力样本：64 个空区块，单灯各通道 ≤4，反复开关 2 万次
    static buildStress(turns) {
      turns = turns || MAX_EVENTS;
      const chunks = [];
      let n = 0;
      for (let x = 0; x < 4 && n < MAX_CHUNKS; x++)
        for (let y = 0; y < 4 && n < MAX_CHUNKS; y++)
          for (let z = 0; z < 4 && n < MAX_CHUNKS; z++) { chunks.push({ at: [x, y, z], cells: [] }); n++; }
      const events = [];
      for (let i = 0; i < turns; i++) {
        events.push(i % 2 === 0
          ? { op: 'set', chunk: [0, 0, 0], at: [8, 8, 8], emit: [4, 3, 2] }
          : { op: 'set', chunk: [0, 0, 0], at: [8, 8, 8], emit: [0, 0, 0] });
      }
      return { chunks, events };
    }
  }

  function packCellEmit(cell) {
    return ((cell >>> 1) & 15) | (((cell >>> 5) & 15) << 4) | (((cell >>> 9) & 15) << 8);
  }

  LightEngine.CS = CS;
  LightEngine.CV = CV;
  LightEngine.MAX_CHUNKS = MAX_CHUNKS;
  LightEngine.MAX_EVENTS = MAX_EVENTS;
  LightEngine.packCell = packCell;
  LightEngine.cellEmit = cellEmit;
  LightEngine.cellAttn = cellAttn;
  LightEngine.cellSolid = cellSolid;
  LightEngine.idxOf = idxOf;
  LightEngine.unpackKey = unpackKey;
  LightEngine.keyOf = keyOf;
  LightEngine.attenuate = attenuate;
  LightEngine.packLight = packLight;

  if (typeof module !== 'undefined' && module.exports) module.exports = { LightEngine };
  else global.LightEngine = LightEngine;
})(typeof globalThis !== 'undefined' ? globalThis : this);
