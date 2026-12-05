/*
 * Voxel Lantern Stream —— 区块灯光回放核心
 * 纯 JavaScript，无依赖：浏览器挂在 window.VLCore，Node 下 module.exports。
 *
 * 语义（与验收约定一致）：
 *  - 每个区块 16^3 = 4096 格；坐标索引 i = x + 16*y + 256*z（x 最快，z 最慢）。
 *  - 每格每通道有：自身发光 emit[3]（0..15）、目标衰减 atten[3]（1..15，默认 1）、
 *    实心标志 solid（实心格不发光、也不作为传播目标/路径）。
 *  - 固定点方程（每通道独立）：
 *      L[c] = max(E[c], max_{n∈六邻, 双方非实心且区块已加载} max(0, L[n] - A[c]))
 *    即“传入值扣目标格对应通道衰减”，衰减挂在接收格上。
 *  - 卸载即时把该区块移出传播图（邻接表仍在，但 loaded=false）；
 *    格子设置（emit/atten/solid）持久保留，重载后按设置重新求解。
 *  - 每步变化清单只收录“本步前后都处于加载状态”且光值确有变化的区块。
 *  - 导出裸 RGB：12288 字节，通道交错，顺序 x→y→z 从快到慢，默认写字面灯值 0..15。
 */
'use strict';

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.VLCore = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {

  const CHUNK = 16;
  const CELLS = CHUNK * CHUNK * CHUNK; // 4096
  const RGB_BYTES = CELLS * 3;          // 12288
  const MAX_CHUNKS = 64;
  const MAX_EVENTS = 20000;
  const MAX_LEVEL = 15;
  const DIRS = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];

  // 堆节点编码：高位存灯值(0..15)，低位存全局格 id（cid*4096+i，<2^18）。
  const HEAP_SHIFT = 20;
  const HEAP_MASK = (1 << HEAP_SHIFT) - 1;
  const GID_BITS = 12; // log2(4096)

  class VLDataError extends Error {
    constructor(message) {
      super(message);
      this.name = 'VLDataError';
    }
  }

  const cellIndex = (x, y, z) => x + CHUNK * y + CHUNK * CHUNK * z;
  const chunkKey = (cx, cy, cz) => cx + ',' + cy + ',' + cz;

  function isInt(n) {
    return typeof n === 'number' && Number.isInteger(n);
  }

  // 把 [r,g,b] / 单数字 / 其它形态归一为长度 3 的整数数组；range 为允许范围。
  function asTriple(v, what, lo, hi) {
    if (v === null || v === undefined) return null;
    let arr;
    if (typeof v === 'number') arr = [v, v, v];
    else if (Array.isArray(v)) arr = v.slice(0, 3);
    else if (typeof v === 'object') {
      arr = [v.r ?? v.R ?? v[0], v.g ?? v.G ?? v[1], v.b ?? v.B ?? v[2]];
    } else {
      throw new VLDataError(what + ' 必须是 [r,g,b] 三元组或数字，收到 ' + JSON.stringify(v));
    }
    if (arr.length !== 3) throw new VLDataError(what + ' 必须有 3 个通道，收到 ' + JSON.stringify(v));
    return arr.map((n) => {
      if (!isInt(n) || n < lo || n > hi) {
        throw new VLDataError(what + ' 各通道必须是 ' + lo + '..' + hi + ' 的整数，收到 ' + JSON.stringify(v));
      }
      return n;
    });
  }

  function parseXYZ(v, what, local) {
    if (v == null) return null;
    let a;
    if (Array.isArray(v)) a = v.slice(0, 3);
    else if (typeof v === 'object') a = [v.x ?? v[0], v.y ?? v[1], v.z ?? v[2]];
    else if (typeof v === 'string') a = v.split(/[,\s]+/).map(Number);
    else throw new VLDataError(what + ' 坐标必须是 [x,y,z]，收到 ' + JSON.stringify(v));
    if (a.length !== 3 || !a.every(isInt)) {
      throw new VLDataError(what + ' 坐标必须是 3 个整数，收到 ' + JSON.stringify(v));
    }
    if (local) {
      for (const n of a) {
        if (n < 0 || n >= CHUNK) throw new VLDataError(what + ' 局部坐标必须在 0..15，收到 ' + JSON.stringify(v));
      }
    }
    return a;
  }

  function parseChunkRef(v, what) {
    const a = parseXYZ(v, what + ' 区块坐标', false);
    if (!a) return null;
    return a;
  }

  function alias(obj, names) {
    for (const n of names) {
      if (obj[n] !== undefined && obj[n] !== null) return obj[n];
    }
    return undefined;
  }

  function createChunk(at, id) {
    return {
      id,
      at: at.slice(),
      key: chunkKey(at[0], at[1], at[2]),
      loaded: true,
      // 设置（卸载后持久保留）
      emit: new Uint8Array(RGB_BYTES),          // 自身发光 0..15，交错
      atten: new Uint8Array(RGB_BYTES).fill(1), // 每通道目标衰减 1..15，默认 1
      solid: new Uint8Array(CELLS),             // 1=实心
      emitFlag: new Uint8Array(CELLS),          // 该格是否曾出现发光定义（种子遍历用）
      emitList: [],                             // emitFlag 去重后的格索引
      // 当前帧 / 求解缓冲（双缓冲）
      light: new Uint8Array(RGB_BYTES),
      work: new Uint8Array(RGB_BYTES),
      active: [],       // light 中至少一个通道非零的格索引
      scratchActive: [],// 本次求解写入的非零格
      stamp: new Uint32Array(CELLS),
      diffStamp: new Uint32Array(CELLS),
      // 静态六邻接表（buildAdjacency 填充）
      nbId: new Uint8Array(CELLS * 6).fill(255),
      nbIdx: new Uint16Array(CELLS * 6),
    };
  }

  function applyCellDescriptor(ch, desc) {
    const at = parseXYZ(desc.at ?? desc.pos ?? desc.xyz ?? desc.coords ?? desc.cellAt, '格子', true);
    if (!at) throw new VLDataError('改格操作缺少 at 局部坐标');
    const i = cellIndex(at[0], at[1], at[2]);
    const base = i * 3;

    const emitRaw = alias(desc, ['emit', 'emission', 'light', 'rgb', 'color', 'glow', 'lantern', 'value']);
    if (emitRaw !== undefined) {
      const e = asTriple(emitRaw, '发光 emit', 0, MAX_LEVEL);
      ch.emit[base] = e[0]; ch.emit[base + 1] = e[1]; ch.emit[base + 2] = e[2];
      if ((e[0] || e[1] || e[2]) && !ch.emitFlag[i]) {
        ch.emitFlag[i] = 1;
        ch.emitList.push(i);
      }
    }

    const attenRaw = alias(desc, ['atten', 'attenuation', 'decay', 'att', 'loss', 'damping']);
    if (attenRaw !== undefined) {
      const a = asTriple(attenRaw, '衰减 atten', 1, MAX_LEVEL);
      ch.atten[base] = a[0]; ch.atten[base + 1] = a[1]; ch.atten[base + 2] = a[2];
    }

    const solidRaw = alias(desc, ['solid', 'opaque', 'filled', 'isSolid', 'block']);
    if (solidRaw !== undefined) {
      if (typeof solidRaw === 'boolean') ch.solid[i] = solidRaw ? 1 : 0;
      else if (typeof solidRaw === 'number') ch.solid[i] = solidRaw ? 1 : 0;
      else if (typeof solidRaw === 'string') ch.solid[i] = /^(solid|stone|block|opaque|filled|1|true|yes)$/i.test(solidRaw.trim()) ? 1 : 0;
      else if (typeof solidRaw === 'object') ch.solid[i] = solidRaw.solid || solidRaw.opaque ? 1 : 0;
    }
  }

  function resetCell(ch, at) {
    const p = parseXYZ(at, '删除格子', true);
    const i = cellIndex(p[0], p[1], p[2]);
    const b = i * 3;
    ch.emit[b] = ch.emit[b + 1] = ch.emit[b + 2] = 0;
    ch.atten[b] = ch.atten[b + 1] = ch.atten[b + 2] = 1;
    ch.solid[i] = 0;
  }

  function normalizeEvent(ev, index) {
    if (!ev || typeof ev !== 'object') throw new VLDataError('第 ' + (index + 1) + ' 条操作不是对象');
    const opRaw = String(ev.op ?? ev.type ?? ev.action ?? ev.kind ?? '').toLowerCase();
    const op = opRaw.replace(/[_\-\s]/g, '');

    const cellNested = ev.cell && typeof ev.cell === 'object' ? ev.cell : null;

    if (op === 'load' || op === 'loadchunk' || op === 'show' || op === 'enter' || op === 'appear') {
      const ref = ev.chunk ?? ev.chunkAt ?? ev.chunkCoord ?? ev.region ?? ev.c ?? ev.at;
      const at = parseChunkRef(ref, '加载操作');
      if (!at) throw new VLDataError('第 ' + (index + 1) + ' 条 load 操作缺少 chunk 坐标');
      return { kind: 'load', chunk: at, label: '加载区块 [' + at.join(',') + ']' };
    }
    if (op === 'unload' || op === 'unloadchunk' || op === 'hide' || op === 'leave' || op === 'dispose') {
      const ref = ev.chunk ?? ev.chunkAt ?? ev.chunkCoord ?? ev.region ?? ev.c ?? ev.at;
      const at = parseChunkRef(ref, '卸载操作');
      if (!at) throw new VLDataError('第 ' + (index + 1) + ' 条 unload 操作缺少 chunk 坐标');
      return { kind: 'unload', chunk: at, label: '卸载区块 [' + at.join(',') + ']（即时断开传播）' };
    }
    if (op === 'remove' || op === 'delete' || op === 'removecell' || op === 'deletecell' || op === 'clear' || op === 'erase') {
      const chunkRef = ev.chunk ?? ev.chunkAt ?? ev.region ?? ev.c;
      const chunk = parseChunkRef(chunkRef, '删除操作');
      const at = ev.at ?? ev.pos ?? ev.xyz ?? ev.cellAt ?? (cellNested && cellNested.at) ?? ev.coords;
      const p = parseXYZ(at, '删除操作格子', true);
      if (!chunk) throw new VLDataError('第 ' + (index + 1) + ' 条 remove 操作缺少 chunk');
      return { kind: 'remove', chunk, at: p, label: '删除格 区块[' + chunk.join(',') + '] 局部[' + p.join(',') + ']' };
    }

    // 其余一律按“改格”处理（set / setCell / cell / edit / update / modify / put / write / change / block ...）
    const chunkRef = ev.chunk ?? ev.chunkAt ?? ev.chunkCoord ?? ev.region ?? ev.c;
    const chunk = parseChunkRef(chunkRef, '改格操作');
    let atRaw = ev.at ?? ev.pos ?? ev.xyz ?? ev.cellAt ?? ev.coords ?? (cellNested && cellNested.at);
    let at = parseXYZ(atRaw, '改格操作格子', true);
    if (!at && isInt(ev.x) && isInt(ev.y) && isInt(ev.z)) at = parseXYZ([ev.x, ev.y, ev.z], '改格操作格子', true);
    if (!chunk) throw new VLDataError('第 ' + (index + 1) + ' 条「' + opRaw + '」操作缺少 chunk 坐标');
    if (!at) throw new VLDataError('第 ' + (index + 1) + ' 条改格操作缺少 at 局部坐标');

    const desc = { at };
    const merged = cellNested ? Object.assign({}, cellNested, { at: cellNested.at || at }) : ev;
    const emitRaw = alias(merged, ['emit', 'emission', 'light', 'rgb', 'color', 'glow', 'lantern', 'value']);
    if (emitRaw !== undefined) desc.emit = emitRaw;
    const attenRaw = alias(merged, ['atten', 'attenuation', 'decay', 'att', 'loss', 'damping']);
    if (attenRaw !== undefined) desc.atten = attenRaw;
    const solidRaw = alias(merged, ['solid', 'opaque', 'filled', 'isSolid', 'block']);
    if (solidRaw !== undefined) desc.solid = solidRaw;

    const parts = ['改格 区块[' + chunk.join(',') + '] 局部[' + at.join(',') + ']'];
    if (desc.emit !== undefined) parts.push('emit=' + JSON.stringify(asTriple(desc.emit, '发光 emit', 0, MAX_LEVEL)));
    if (desc.atten !== undefined) parts.push('atten=' + JSON.stringify(asTriple(desc.atten, '衰减 atten', 1, MAX_LEVEL)));
    if (desc.solid !== undefined) parts.push('solid=' + JSON.stringify(desc.solid));
    return { kind: 'set', chunk, at, desc, label: parts.join(' ') };
  }

  function normalizeData(data) {
    if (!data || typeof data !== 'object') throw new VLDataError('导入内容必须是 JSON 对象');
    if (!Array.isArray(data.chunks)) throw new VLDataError('JSON 缺少 chunks 数组（格式见 samples/block-light.json）');
    if (data.chunks.length > MAX_CHUNKS) {
      throw new VLDataError('区块数 ' + data.chunks.length + ' 超过上限 ' + MAX_CHUNKS);
    }
    const chunks = data.chunks.map((cd, ci) => {
      if (!cd || typeof cd !== 'object') throw new VLDataError('chunks[' + ci + '] 不是对象');
      const at = parseChunkRef(cd.at ?? cd.coord ?? cd.pos, 'chunks[' + ci + ']');
      if (!at) throw new VLDataError('chunks[' + ci + '] 缺少 at 区块坐标');
      const cells = Array.isArray(cd.cells) ? cd.cells : [];
      if (cells.length > CELLS) throw new VLDataError('区块[' + at.join(',') + '] 格子定义超过 4096');
      return { at, cells };
    });
    const eventsRaw = Array.isArray(data.events) ? data.events : (Array.isArray(data.ops) ? data.ops : []);
    if (eventsRaw.length > MAX_EVENTS) throw new VLDataError('操作数 ' + eventsRaw.length + ' 超过上限 ' + MAX_EVENTS);
    const events = eventsRaw.map((ev, i) => normalizeEvent(ev, i));
    return { chunks, events };
  }

  // ---------- 堆 ----------
  function heapPush(h, node) {
    h.push(node);
    let i = h.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (h[p] >= h[i]) break;
      const t = h[p]; h[p] = h[i]; h[i] = t;
      i = p;
    }
  }
  function heapPopMax(h) {
    const top = h[0];
    const last = h.pop();
    if (h.length > 0) {
      h[0] = last;
      let i = 0;
      const n = h.length;
      for (;;) {
        const l = (i << 1) + 1, r = l + 1;
        let m = i;
        if (l < n && h[l] > h[m]) m = l;
        if (r < n && h[r] > h[m]) m = r;
        if (m === i) break;
        const t = h[i]; h[i] = h[m]; h[m] = t;
        i = m;
      }
    }
    return top;
  }

  function createEngine() {
    const engine = {
      sourceData: null,
      norm: null,
      chunks: new Map(),   // key -> chunk
      byId: [],           // cid -> chunk
      loadedList: [],      // 当前已加载 chunk（recompute 用）
      events: [],
      entries: [],        // 逐步变化清单，entries[i] 对应第 i+1 条操作
      pos: 0,             // 当前已应用的操作数（0 = 初始帧）
      gen: 0,
      diffGen: 0,
      adjDirty: false,
      lastRunMs: null,
    };

    function ensureChunk(at) {
      const key = chunkKey(at[0], at[1], at[2]);
      let ch = engine.chunks.get(key);
      if (!ch) {
        if (engine.chunks.size >= MAX_CHUNKS) {
          throw new VLDataError('不同区块总数超过上限 ' + MAX_CHUNKS + '（事件引用了未声明区块）');
        }
        ch = createChunk(at, engine.byId.length);
        engine.chunks.set(key, ch);
        engine.byId.push(ch);
        engine.adjDirty = true;
      }
      return ch;
    }

    function buildAdjacency() {
      const coordMap = new Map();
      for (const ch of engine.chunks.values()) coordMap.set(ch.key, ch);
      for (const ch of engine.chunks.values()) {
        const [cx, cy, cz] = ch.at;
        for (let i = 0; i < CELLS; i++) {
          const x = i & 15, y = (i >> 4) & 15, z = i >> 8;
          for (let d = 0; d < 6; d++) {
            const dx = DIRS[d][0], dy = DIRS[d][1], dz = DIRS[d][2];
            const nx = x + dx, ny = y + dy, nz = z + dz;
            let nch = ch;
            let lx = nx, ly = ny, lz = nz;
            let ncx = cx, ncy = cy, ncz = cz;
            if (nx < 0 || nx >= CHUNK || ny < 0 || ny >= CHUNK || nz < 0 || nz >= CHUNK) {
              lx = (nx + CHUNK) & 15; ly = (ny + CHUNK) & 15; lz = (nz + CHUNK) & 15;
              ncx = cx + dx; ncy = cy + dy; ncz = cz + dz;
              nch = coordMap.get(chunkKey(ncx, ncy, ncz)) || null;
            }
            const e = i * 6 + d;
            if (nch) {
              ch.nbId[e] = nch.id;
              ch.nbIdx[e] = cellIndex(lx, ly, lz);
            } else {
              ch.nbId[e] = 255;
              ch.nbIdx[e] = 0;
            }
          }
        }
      }
      engine.adjDirty = false;
    }

    function refreshLoadedList() {
      engine.loadedList = [];
      for (const ch of engine.chunks.values()) if (ch.loaded) engine.loadedList.push(ch);
    }

    // 从归一化数据重建整个世界（保留 entries 由调用方决定）。
    function rebuildWorld(norm) {
      engine.chunks = new Map();
      engine.byId = [];
      engine.loadedList = [];
      engine.adjDirty = false;
      engine.gen = 0;
      engine.diffGen = 0;
      for (const cd of norm.chunks) {
        const ch = ensureChunk(cd.at);
        ch.loaded = true;
        for (const desc of cd.cells) applyCellDescriptor(ch, desc);
      }
      engine.events = norm.events;
      buildAdjacency();
      refreshLoadedList();
      primeFrame();
    }

    // 首次传播：把结果写进 work 并交换到 light。
    function primeFrame() {
      recompute();
      for (const ch of engine.chunks.values()) {
        const tl = ch.light; ch.light = ch.work; ch.work = tl;
        const ta = ch.active; ch.active = ch.scratchActive; ch.scratchActive = ta;
      }
    }

    // 全局六邻固定点求解，结果写入各已加载区块的 work 缓冲。
    function recompute() {
      if (engine.adjDirty) buildAdjacency();
      const gen = ++engine.gen;
      const loaded = engine.loadedList;
      for (let k = 0; k < loaded.length; k++) {
        const ch = loaded[k];
        ch.work.fill(0);
        ch.scratchActive.length = 0;
      }
      const heap = [];
      for (let channel = 0; channel < 3; channel++) {
        heap.length = 0;
        // 种子：所有有自身发光的非实心格
        for (let k = 0; k < loaded.length; k++) {
          const ch = loaded[k];
          const cid = ch.id;
          const list = ch.emitList;
          for (let t = 0; t < list.length; t++) {
            const i = list[t];
            if (ch.solid[i]) continue;
            const e = ch.emit[i * 3 + channel];
            if (e <= 0) continue;
            const base = i * 3 + channel;
            ch.work[base] = e;
            if (ch.stamp[i] !== gen) { ch.stamp[i] = gen; ch.scratchActive.push(i); }
            heapPush(heap, (e << HEAP_SHIFT) | (cid * CELLS + i));
          }
        }
        // 最大堆 Dijkstra：灯值从高到低 settled；边代价 = 目标格该通道衰减。
        while (heap.length > 0) {
          const node = heapPopMax(heap);
          const v = node >> HEAP_SHIFT;
          const gid = node & HEAP_MASK;
          const cid = gid >> GID_BITS;
          const i = gid & (CELLS - 1);
          const ch = engine.byId[cid];
          if (!ch || !ch.loaded) continue;
          const base = i * 3 + channel;
          if (v !== ch.work[base]) continue; // 过期条目
          const edgeBase = i * 6;
          for (let d = 0; d < 6; d++) {
            const e = edgeBase + d;
            const nid = ch.nbId[e];
            if (nid === 255) continue;
            const nch = engine.byId[nid];
            if (!nch || !nch.loaded) continue;          // 卸载即时断开
            const ni = ch.nbIdx[e];
            if (nch.solid[ni]) continue;               // 实心格不传光
            const cand = v - nch.atten[ni * 3 + channel];
            const cv = cand < 0 ? 0 : cand;
            const nb = ni * 3 + channel;
            if (cv > nch.work[nb]) {
              nch.work[nb] = cv;
              if (cv > 0 && nch.stamp[ni] !== gen) {
                nch.stamp[ni] = gen;
                nch.scratchActive.push(ni);
              }
              if (cv > 0) heapPush(heap, (cv << HEAP_SHIFT) | (nid * CELLS + ni));
            }
          }
        }
      }
    }

    function applyEvent(ev) {
      if (ev.kind === 'load') {
        const ch = ensureChunk(ev.chunk);
        ch.loaded = true;
        refreshLoadedList();
      } else if (ev.kind === 'unload') {
        const ch = engine.chunks.get(chunkKey(ev.chunk[0], ev.chunk[1], ev.chunk[2]));
        if (ch) { ch.loaded = false; refreshLoadedList(); }
        // 未声明过的区块卸载：无状态可断，直接忽略
      } else if (ev.kind === 'set') {
        const ch = ensureChunk(ev.chunk);
        applyCellDescriptor(ch, ev.desc);
        if (!ch.loaded) { ch.loaded = true; refreshLoadedList(); }
      } else if (ev.kind === 'remove') {
        const ch = ensureChunk(ev.chunk);
        resetCell(ch, ev.at);
        if (!ch.loaded) { ch.loaded = true; refreshLoadedList(); }
      }
    }

    // 应用第 pos 条操作，计算本步变化清单并交换缓冲。
    function advance() {
      if (engine.pos >= engine.events.length) return null;
      const ev = engine.events[engine.pos];
      const prevLoaded = new Set();
      for (const ch of engine.chunks.values()) if (ch.loaded) prevLoaded.add(ch.key);

      applyEvent(ev);
      recompute();

      const diffGen = ++engine.diffGen;
      const entry = { i: engine.pos + 1, kind: ev.kind, label: ev.label, chunks: [] };

      // 仅“前后都加载”的区块参与变化判定
      for (const key of prevLoaded) {
        const ch = engine.chunks.get(key);
        if (!ch || !ch.loaded) continue;
        const rec = { key, at: ch.at.slice(), cells: 0, indices: [] };
        const mark = ch.diffStamp;
        const consider = (i) => {
          const b = i * 3;
          if (ch.light[b] !== ch.work[b] || ch.light[b + 1] !== ch.work[b + 1] || ch.light[b + 2] !== ch.work[b + 2]) {
            if (mark[i] !== diffGen) {
              mark[i] = diffGen;
              rec.indices.push(i);
              rec.cells++;
            }
          }
        };
        for (let t = 0; t < ch.active.length; t++) consider(ch.active[t]);
        for (let t = 0; t < ch.scratchActive.length; t++) consider(ch.scratchActive[t]);
        if (rec.cells > 0) entry.chunks.push(rec);
        // 交换双缓冲
        const tl = ch.light; ch.light = ch.work; ch.work = tl;
        const ta = ch.active; ch.active = ch.scratchActive; ch.scratchActive = ta;
      }
      // 本步新加载的区块：结果直接就位（不进变化清单）
      for (const ch of engine.chunks.values()) {
        if (ch.loaded && !prevLoaded.has(ch.key)) {
          const tl = ch.light; ch.light = ch.work; ch.work = tl;
          const ta = ch.active; ch.active = ch.scratchActive; ch.scratchActive = ta;
        }
      }

      engine.entries[engine.pos] = entry;
      engine.pos++;
      return entry;
    }

    // ---------- 对外 API ----------
    engine.loadData = function (data) {
      const norm = normalizeData(data);
      engine.sourceData = data;
      engine.norm = norm;
      engine.entries = [];
      engine.pos = 0;
      engine.lastRunMs = null;
      rebuildWorld(norm);
      return engine.summary();
    };

    engine.loadJSON = function (text) {
      let data;
      try { data = JSON.parse(text); }
      catch (e) { throw new VLDataError('JSON 解析失败：' + e.message); }
      return engine.loadData(data);
    };

    engine.reset = function () {
      if (!engine.norm) return null;
      engine.entries = [];
      engine.pos = 0;
      rebuildWorld(engine.norm);
      return engine.summary();
    };

    engine.step = function () { return advance(); };

    // 跳到第 k 步（k=0 初始帧）：从归一化数据重建后重放前 k 条（确定性）。
    engine.goto = function (k) {
      if (!engine.norm) return engine.pos;
      k = Math.max(0, Math.min(engine.events.length, k | 0));
      rebuildWorld(engine.norm);
      engine.pos = 0;
      // 不清空 entries：重放按索引覆盖前 k 条；runAll 构建的完整清单始终保留。
      for (let i = 0; i < k; i++) advance();
      return engine.pos;
    };

    engine.runAll = function () {
      if (!engine.norm) throw new VLDataError('尚未导入数据');
      const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      while (engine.pos < engine.events.length) advance();
      const t1 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      engine.lastRunMs = t1 - t0;
      return { ms: engine.lastRunMs, steps: engine.events.length, entries: engine.entries };
    };

    engine.summary = function () {
      let loaded = 0;
      for (const ch of engine.chunks.values()) if (ch.loaded) loaded++;
      return {
        chunks: engine.chunks.size,
        loaded: loaded,
        events: engine.events.length,
        pos: engine.pos,
        entries: engine.entries.length,
        lastRunMs: engine.lastRunMs,
      };
    };

    engine.getChunk = function (keyOrAt) {
      const key = Array.isArray(keyOrAt) ? chunkKey(keyOrAt[0], keyOrAt[1], keyOrAt[2]) : String(keyOrAt);
      return engine.chunks.get(key) || null;
    };

    engine.getCell = function (chunkRef, at) {
      let key;
      if (Array.isArray(chunkRef)) key = chunkKey(chunkRef[0], chunkRef[1], chunkRef[2]);
      else key = String(chunkRef);
      const ch = engine.chunks.get(key);
      if (!ch) return null;
      const p = parseXYZ(at, '查询格子', true);
      const i = cellIndex(p[0], p[1], p[2]);
      const b = i * 3;
      return {
        chunk: ch.key,
        at: [p[0], p[1], p[2]],
        world: [ch.at[0] * CHUNK + p[0], ch.at[1] * CHUNK + p[1], ch.at[2] * CHUNK + p[2]],
        solid: !!ch.solid[i],
        emit: [ch.emit[b], ch.emit[b + 1], ch.emit[b + 2]],
        atten: [ch.atten[b], ch.atten[b + 1], ch.atten[b + 2]],
        light: [ch.light[b], ch.light[b + 1], ch.light[b + 2]],
        byte: [ch.light[b] * 17, ch.light[b + 1] * 17, ch.light[b + 2] * 17],
      };
    };

    // 导出当前区块裸 RGB：交错、x 最快；scale8=true 时把 0..15 线性量化到 0..255（×17）。
    engine.exportRGB = function (chunkRef, opts) {
      const o = opts || {};
      let key;
      if (Array.isArray(chunkRef)) key = chunkKey(chunkRef[0], chunkRef[1], chunkRef[2]);
      else key = String(chunkRef);
      const ch = engine.chunks.get(key);
      if (!ch) throw new VLDataError('导出失败：找不到区块 ' + key);
      const out = new Uint8Array(RGB_BYTES);
      if (o.scale8) {
        for (let b = 0; b < RGB_BYTES; b++) out[b] = Math.min(255, ch.light[b] * 17);
      } else {
        out.set(ch.light);
      }
      return out;
    };

    engine.chunkKeys = function () {
      return Array.from(engine.chunks.keys());
    };

    return engine;
  }

  // 验收第 5 条的标准压测数据：4×4×4=64 个空区块，
  // 区块 [0,0,0] 局部 [8,8,8] 交替写 (4,0,0) / (0,0,0)，共 20000 步（偶数步末帧全黑）。
  function benchmarkData() {
    const chunks = [];
    for (let x = 0; x < 4; x++) {
      for (let y = 0; y < 4; y++) {
        for (let z = 0; z < 4; z++) chunks.push({ at: [x, y, z], cells: [] });
      }
    }
    const events = new Array(MAX_EVENTS);
    for (let i = 0; i < MAX_EVENTS; i++) {
      const on = (i % 2 === 0); // 第 1 步开，第 2 步关 … 第 20000 步关
      events[i] = { op: 'set', chunk: [0, 0, 0], at: [8, 8, 8], emit: on ? [4, 0, 0] : [0, 0, 0] };
    }
    return { chunks, events };
  }

  // 一键压测：载入 → 全量回放 → 校验不变量 → 返回报告（ms 为回放核心耗时）。
  function benchmarkRun() {
    const engine = createEngine();
    const data = benchmarkData();
    engine.loadData(data);
    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const r = engine.runAll();
    const t1 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();

    let allBlack = true;
    for (const key of engine.chunkKeys()) {
      const ch = engine.getChunk(key);
      for (let b = 0; b < RGB_BYTES; b++) if (ch.light[b] !== 0) { allBlack = false; break; }
      if (!allBlack) break;
    }
    let onlyLampChunk = true;
    for (const e of engine.entries) {
      if (e.chunks.length !== 1 || e.chunks[0].key !== '0,0,0') { onlyLampChunk = false; break; }
    }
    const lamp = engine.getCell([0, 0, 0], [8, 8, 8]);
    return {
      ms: r.ms,
      totalMs: t1 - t0,
      steps: r.steps,
      ledgerCount: engine.entries.length,
      allBlack,
      onlyLampChunk,
      finalLampLight: lamp.light,
      under8s: r.ms < 8000,
      engine,
    };
  }

  return {
    createEngine,
    benchmarkData,
    benchmarkRun,
    normalizeData,
    cellIndex,
    chunkKey,
    CHUNK,
    CELLS,
    RGB_BYTES,
    MAX_CHUNKS,
    MAX_EVENTS,
    VLDataError,
  };
});
