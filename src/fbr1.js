/*
 * fbr1.js —— FBR1 双值档案逐行编解码核心（无第三方依赖，浏览器与 Node 通用）
 *
 * 格式（小端，坐标与行号从 0 起）：
 *   "FBR1" + u16 宽 + u16 高 + u16 锚间隔 K(1..256)
 *   每行目录项：u32 绝对载荷偏移、u32 字节数、u32 CRC32（标准 CRC32）
 *   行号为 K 的倍数即锚行；锚行不得引用上一行
 *   命令：00 x0:u16 x1:u16        追加黑段 [x0,x1)
 *         01 idx:u16              复制上一行第 idx 段
 *         02 idx:u16 d:i8         复制并整体平移 d（同时加在两端）
 *         03 idx:u16 n:u16(n>0)   复制上一行从 idx 起连续 n 段
 *   黑段半开 [x0,x1)，0<=x0<x1<=宽，后继段起点严格大于前段终点（不相邻）
 */
(function (global, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  global.FBR1 = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const MAX_W = 4096;
  const MAX_H = 8192;
  const MAX_SEGMENTS_TOTAL = 1_000_000;
  const EMPTY = new Uint8Array(0);

  // 坏行原因（与规范措辞对应）
  const REASON = {
    BAD_OFFSET: '非法偏移',
    OVERLAP: '载荷与其他行重叠',
    BAD_CRC: '坏CRC',
    TRUNCATED: '命令截断',
    OPCODE: '未知命令',
    BOUNDS: '越界',
    ORDER: '黑段未按位置递增或相邻',
    REF: '非法引用',
    CASCADE: '上一行未知，到下一锚行前不再解释',
    DIR_TRUNCATED: '目录截断',
    HEADER: '文件头非法'
  };

  // ---------- 标准 CRC32（与 zlib crc32 一致，空字节序列为 0） ----------
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = ((c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)) >>> 0;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) {
      c = (CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8)) >>> 0;
    }
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  // ---------- 小端读写 ----------
  function rd16(b, o) { return b[o] | (b[o + 1] << 8); }
  function rd32(b, o) {
    return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
  }
  function wr16(b, o, v) { b[o] = v & 0xFF; b[o + 1] = (v >> 8) & 0xFF; }
  function wr32(b, o, v) {
    b[o] = v & 0xFF; b[o + 1] = (v >>> 8) & 0xFF;
    b[o + 2] = (v >>> 16) & 0xFF; b[o + 3] = (v >>> 24) & 0xFF;
  }

  // ================================================================
  // 解码
  // 返回 { width, height, K, rows:[{segments, commands, bad, reason,
  //          badOffset, anchor, offset, length, crc, crcOk}], badRows:[rowIndex],
  //          rejected, rejectReason }
  // ================================================================
  function decodeFBR(buf) {
    const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    const fail = (reason) => ({
      rejected: true, rejectReason: reason,
      width: 0, height: 0, K: 0, rows: [], badRows: []
    });
    if (b.length < 10 || b[0] !== 0x46 || b[1] !== 0x42 || b[2] !== 0x52 || b[3] !== 0x31) {
      return fail(REASON.HEADER);
    }
    const width = rd16(b, 4);
    const height = rd16(b, 6);
    const K = rd16(b, 8);
    if (width === 0 || width > MAX_W || height === 0 || height > MAX_H || K < 1 || K > 256) {
      return fail(REASON.HEADER);
    }
    const dirEnd = 10 + 12 * height;
    if (b.length < dirEnd) return fail(REASON.DIR_TRUNCATED);

    const rows = new Array(height);
    for (let r = 0; r < height; r++) {
      const base = 10 + 12 * r;
      rows[r] = {
        row: r,
        anchor: (r % K) === 0,
        offset: rd32(b, base),
        length: rd32(b, base + 4),
        crc: rd32(b, base + 8),
        crcOk: false,
        segments: [],
        commands: [],
        bad: false,
        reason: '',
        badOffset: -1
      };
    }

    const mark = (r, reason, badOffset) => {
      const row = rows[r];
      row.bad = true;
      row.reason = reason;
      row.badOffset = badOffset;
    };

    // 1) 偏移合法性 + 重叠检测（仅非空载荷；零长度为空行，不参与重叠）
    const nonEmpty = [];
    for (let r = 0; r < height; r++) {
      const row = rows[r];
      if (row.length === 0) continue;
      const end = row.offset + row.length;
      if (row.offset < dirEnd || end > b.length || end < row.offset) {
        mark(r, REASON.BAD_OFFSET, row.offset);
      } else {
        nonEmpty.push(row);
      }
    }
    nonEmpty.sort((a, c) => (a.offset - c.offset) || (a.row - c.row));
    for (let i = 1; i < nonEmpty.length; i++) {
      const prev = nonEmpty[i - 1], cur = nonEmpty[i];
      if (cur.offset < prev.offset + prev.length) {
        if (!cur.bad) mark(cur.row, REASON.OVERLAP, cur.offset);
        if (!prev.bad) mark(prev.row, REASON.OVERLAP, prev.offset);
      }
    }

    // 2) 逐行解释（坏行后到下一锚行前级联为未知，锚行独立判定）
    let prevKnown = false;
    let prevSegs = [];
    for (let r = 0; r < height; r++) {
      const row = rows[r];
      const isAnchor = row.anchor;

      if (!row.bad) {
        if (row.length === 0) {
          // 空行：仍需校验目录 CRC（空载荷标准 CRC32 = 0）
          row.crcOk = row.crc === crc32(EMPTY);
          if (!row.crcOk) mark(r, REASON.BAD_CRC, row.offset);
        } else if (!isAnchor && !prevKnown) {
          // 上一行未知：到下一锚行前不再解释，载荷不解析、不当白色
          mark(r, REASON.CASCADE, row.offset);
        } else {
          const payload = b.subarray(row.offset, row.offset + row.length);
          row.crcOk = row.crc === crc32(payload);
          if (!row.crcOk) {
            mark(r, REASON.BAD_CRC, row.offset);
          } else {
            parsePayload(row, payload, width, isAnchor, prevKnown, prevSegs);
          }
        }
      }

      if (row.bad) {
        prevKnown = false;
        prevSegs = [];
      } else {
        prevKnown = true;
        prevSegs = row.segments;
      }
    }

    const badRows = [];
    for (let r = 0; r < height; r++) if (rows[r].bad) badRows.push(r);
    return { rejected: false, rejectReason: '', width, height, K, rows, badRows };
  }

  // 解释一条已通过 CRC 的载荷；出错即标记整行未知
  function parsePayload(row, p, width, isAnchor, prevKnown, prevSegs) {
    const segs = [];
    const cmds = [];
    let pos = 0;
    const fail = (reason, at) => {
      row.bad = true;
      row.reason = reason;
      row.badOffset = row.offset + at;
      row.segments = [];
      row.commands = cmds;
    };
    while (pos < p.length) {
      const opAt = pos;
      const op = p[pos++];
      if (op === 0) {
        if (pos + 4 > p.length) return fail(REASON.TRUNCATED, opAt);
        const x0 = rd16(p, pos), x1 = rd16(p, pos + 2);
        pos += 4;
        if (!(x0 < x1) || x0 >= width || x1 > width) return fail(REASON.BOUNDS, opAt);
        if (segs.length && x0 <= segs[segs.length - 1][1]) return fail(REASON.ORDER, opAt);
        segs.push([x0, x1]);
        cmds.push({ op: 0, bytes: 5, x0, x1 });
      } else if (op === 1 || op === 2 || op === 3) {
        if (isAnchor) return fail(REASON.REF, opAt); // 锚行不能引用上一行
        if (!prevKnown) return fail(REASON.REF, opAt);
        const need = op === 1 ? 2 : 3;
        if (pos + need > p.length) return fail(REASON.TRUNCATED, opAt);
        const idx = rd16(p, pos); pos += 2;
        if (idx >= prevSegs.length) return fail(REASON.REF, opAt);
        if (op === 1) {
          const s = prevSegs[idx];
          if (segs.length && s[0] <= segs[segs.length - 1][1]) return fail(REASON.ORDER, opAt);
          segs.push([s[0], s[1]]);
          cmds.push({ op: 1, bytes: 3, index: idx });
        } else if (op === 2) {
          const d = p[pos] << 24 >> 24; pos += 1; // i8
          const s = prevSegs[idx];
          const x0 = s[0] + d, x1 = s[1] + d;
          if (x0 < 0 || x1 > width || !(x0 < x1)) return fail(REASON.BOUNDS, opAt);
          if (segs.length && x0 <= segs[segs.length - 1][1]) return fail(REASON.ORDER, opAt);
          segs.push([x0, x1]);
          cmds.push({ op: 2, bytes: 4, index: idx, delta: d });
        } else {
          const n = rd16(p, pos); pos += 2;
          if (n === 0) return fail(REASON.REF, opAt);
          if (idx + n > prevSegs.length) return fail(REASON.REF, opAt);
          for (let j = 0; j < n; j++) {
            const s = prevSegs[idx + j];
            if (s[0] >= width || s[1] > width) return fail(REASON.BOUNDS, opAt);
            if (segs.length && s[0] <= segs[segs.length - 1][1]) return fail(REASON.ORDER, opAt);
            segs.push([s[0], s[1]]);
          }
          cmds.push({ op: 3, bytes: 5, index: idx, count: n });
        }
      } else {
        return fail(REASON.OPCODE, opAt);
      }
    }
    row.segments = segs;
    row.commands = cmds;
  }

  // ================================================================
  // 编码
  // 每行先取载荷字节数最少的合法指令串，同长取无符号字节字典序最小者。
  // segments: 每行 [[x0,x1], ...]，已保证递增不相邻（调用前校验）。
  // ================================================================
  // 跨行复用的编码暂存池（避免每行重复分配，降低 GC 压力）
  const SCRATCH = {
    cap: 0, gen: 0,
    byX0: null, byX0Gen: null, head: null, headGen: null, link: null, order: null,
    runLen: null, cost: null, pred: null,
    edgeOp: null, edgeIdx: null, edgeA: null, edgeN: null, edgeBytes: null
  };
  function ensureScratch(n, prevLen, maxCoord) {
    const cap = Math.max(n, prevLen, maxCoord + 1, SCRATCH.cap);
    if (cap === SCRATCH.cap && SCRATCH.cost) return;
    SCRATCH.cap = cap;
    SCRATCH.byX0 = new Int32Array(cap);
    SCRATCH.byX0Gen = new Int32Array(cap);
    SCRATCH.head = new Int32Array(cap);
    SCRATCH.headGen = new Int32Array(cap);
    SCRATCH.link = new Int32Array(cap);
    SCRATCH.order = new Int32Array(cap);
    SCRATCH.runLen = new Int32Array(cap);
    SCRATCH.cost = new Int32Array(cap + 1);
    SCRATCH.pred = new Int32Array(cap + 1);
    SCRATCH.edgeOp = new Uint8Array(cap + 1);
    SCRATCH.edgeIdx = new Uint16Array(cap + 1);
    SCRATCH.edgeA = new Int16Array(cap + 1);
    SCRATCH.edgeN = new Uint16Array(cap + 1);
    SCRATCH.edgeBytes = new Uint8Array((cap + 1) * 5);
  }
  const EDGE_LEN = [5, 3, 4, 5];

  function encodeRow(segs, isAnchor, prevSegs) {
    const n = segs.length;
    if (n === 0) return EMPTY;
    const prevLen = prevSegs.length;

    let maxCoord = 0;
    if (!isAnchor) for (const s of prevSegs) if (s[1] > maxCoord) maxCoord = s[1];
    ensureScratch(n, prevLen, maxCoord);
    const { byX0, byX0Gen, head, headGen, link, order, runLen, cost, pred,
            edgeOp, edgeIdx, edgeA, edgeN, edgeBytes } = SCRATCH;
    const gen = ++SCRATCH.gen;
    const lookupX0 = (x) => (x <= maxCoord && byX0Gen[x] === gen) ? byX0[x] : -1;

    // DP 状态复位（只清用到的槽位；-1 表示不可达）
    for (let i = 0; i <= n; i++) { cost[i] = -1; pred[i] = -1; }
    cost[0] = 0;

    if (isAnchor) {
      // 锚行只能用 cmd00，直接顺序写出，无需 DP
      const out = new Uint8Array(n * 5);
      for (let i = 0; i < n; i++) {
        const base = i * 5, s = segs[i];
        out[base] = 0; wr16(out, base + 1, s[0]); wr16(out, base + 3, s[1]);
      }
      return out;
    }

    // 上一行索引（合法行内 x0 唯一）。版本号判新鲜，无需全量清零。
    for (let i = 0; i < prevLen; i++) {
      const s = prevSegs[i];
      byX0[s[0]] = i;
      byX0Gen[s[0]] = gen;
      const len = s[1] - s[0];
      link[i] = (headGen[len] === gen) ? head[len] : -1;
      head[len] = i;
      headGen[len] = gen; // 头插（降序），用 order 反转成 idx 升序
    }

    // 快路径：整行与上一行完全相同 => 单条 cmd03（n>1；n=1 用更短的 cmd01）
    if (n > 1 && n === prevLen) {
      let same = true;
      for (let i = 0; i < n; i++) {
        if (segs[i][0] !== prevSegs[i][0] || segs[i][1] !== prevSegs[i][1]) { same = false; break; }
      }
      if (same) {
        const out = new Uint8Array(5);
        out[0] = 3; wr16(out, 1, 0); wr16(out, 3, n);
        return out;
      }
    }

    // cmd03 最大连续段数
    for (let i = n - 1; i >= 0; i--) {
      const s = segs[i];
      const idx = lookupX0(s[0]);
      if (idx === -1 || prevSegs[idx][1] !== s[1]) { runLen[i] = 0; continue; }
      if (i + 1 < n) {
        const idxNext = lookupX0(segs[i + 1][0]);
        runLen[i] = (idxNext === idx + 1 && runLen[i + 1] > 0) ? runLen[i + 1] + 1 : 1;
      } else {
        runLen[i] = 1;
      }
    }

    // 候选边字节缓冲（字典序比较用）
    const c0 = new Uint8Array(5), c1 = new Uint8Array(3), c2 = new Uint8Array(4), c3 = new Uint8Array(5);

    // 候选路径（candBuf/candLen + 起点 i）与到达 j 的现路径做无符号字节字典序比较
    const lexBetter = (i, candBuf, candLen, j) => {
      let ia = i, ib = pred[j];
      let xbBase = j * 5;
      let oa = 0, ob = 0;
      const curLen = EDGE_LEN[edgeOp[j]];
      for (;;) {
        let va;
        if (oa < candLen) {
          va = candBuf[oa];
        } else {
          if (ia === 0) return false;
          ia = pred[ia]; oa = 0;
          va = edgeBytes[ia * 5];
        }
        let vb;
        if (ob < curLen) {
          vb = edgeBytes[xbBase + ob];
        } else {
          if (ib === -1) return false;
          ib = pred[ib]; ob = 0;
          xbBase = ib * 5;
          vb = edgeBytes[xbBase];
        }
        if (va !== vb) return va < vb;
        oa++; ob++;
      }
    };

    const commit = (j, i, op, candBuf) => {
      const bytes = EDGE_LEN[op];
      const nc = cost[i] + bytes;
      let take = false;
      if (cost[j] === -1 || nc < cost[j]) take = true;
      else if (nc === cost[j]) take = lexBetter(i, candBuf, bytes, j);
      if (!take) return;
      cost[j] = nc;
      pred[j] = i;
      edgeOp[j] = op;
      edgeIdx[j] = candBuf[1] | (candBuf[2] << 8);
      if (op === 2) edgeA[j] = (candBuf[3] << 24) >> 24;
      if (op === 3) edgeN[j] = candBuf[3] | (candBuf[4] << 8);
      edgeBytes.set(candBuf.subarray(0, bytes), j * 5);
    };

    for (let i = 0; i < n; i++) {
      if (cost[i] === -1) continue;
      const s = segs[i];
      const idxSame = lookupX0(s[0]);
      const hasSame = idxSame !== -1 && prevSegs[idxSame][1] === s[1];

      // cmd01（3B）严格支配 cmd00（5B）：完全相同段存在时跳过 cmd00
      if (!hasSame) {
        c0[0] = 0; wr16(c0, 1, s[0]); wr16(c0, 3, s[1]);
        commit(i + 1, i, 0, c0);
      } else {
        c1[0] = 1; wr16(c1, 1, idxSame);
        commit(i + 1, i, 1, c1);
      }

      // cmd02：同长度桶按 idx 升序（头插为降序，order 反转）
      const len = s[1] - s[0];
      if (len <= maxCoord && headGen[len] === gen) {
        let cntB = 0;
        for (let q = head[len]; q !== -1; q = link[q]) order[cntB++] = q;
        for (let k = cntB - 1; k >= 0; k--) {
          const idx = order[k];
          const d = s[0] - prevSegs[idx][0];
          if (d >= -128 && d <= 127 && d !== 0) {
            c2[0] = 2; wr16(c2, 1, idx); c2[3] = d & 0xFF;
            commit(i + 1, i, 2, c2);
          }
        }
      }

      // cmd03 最大连续段（>1 才可能优于逐段）
      if (runLen[i] > 1) {
        const idx0 = lookupX0(s[0]);
        c3[0] = 3; wr16(c3, 1, idx0); wr16(c3, 3, runLen[i]);
        commit(i + runLen[i], i, 3, c3);
      }
    }

    // 回溯拼接
    let total = 0;
    for (let j = n; j > 0; j = pred[j]) total += EDGE_LEN[edgeOp[j]];
    const out = new Uint8Array(total);
    let off = total;
    for (let j = n; j > 0; j = pred[j]) {
      const bl = EDGE_LEN[edgeOp[j]];
      off -= bl;
      out.set(edgeBytes.subarray(j * 5, j * 5 + bl), off);
    }
    return out;
  }

  function validateRows(rows, width, height) {
    if (width < 1 || width > MAX_W) throw new Error('宽度超出 1..4096');
    if (height < 1 || height > MAX_H) throw new Error('高度超出 1..8192');
    if (rows.length !== height) throw new Error('行数与高度不符');
    let total = 0;
    for (let r = 0; r < height; r++) {
      const segs = rows[r];
      let lastEnd = -1;
      for (const s of segs) {
        const [x0, x1] = s;
        if (!(Number.isInteger(x0) && Number.isInteger(x1)) ||
            x0 < 0 || x1 <= x0 || x1 > width) {
          throw new Error(`第 ${r} 行存在越界或非法黑段 [${x0},${x1})`);
        }
        if (x0 <= lastEnd) throw new Error(`第 ${r} 行黑段未递增或相邻`);
        lastEnd = x1;
      }
      total += segs.length;
      if (total > MAX_SEGMENTS_TOTAL) throw new Error('黑段总数超过 100 万');
    }
  }

  function encodeFBR(width, height, K, rows) {
    if (!Number.isInteger(K) || K < 1 || K > 256) throw new Error('锚间隔 K 须在 1..256');
    validateRows(rows, width, height);

    const payloads = new Array(height);
    let prevSegs = [];
    for (let r = 0; r < height; r++) {
      const isAnchor = (r % K) === 0;
      payloads[r] = encodeRow(rows[r], isAnchor, prevSegs);
      prevSegs = rows[r];
    }

    const dirEnd = 10 + 12 * height;
    let cursor = dirEnd;
    const offsets = new Uint32Array(height);
    const lengths = new Uint32Array(height);
    const crcs = new Uint32Array(height);
    let total = dirEnd;
    for (let r = 0; r < height; r++) {
      lengths[r] = payloads[r].length;
      crcs[r] = crc32(payloads[r]);
      if (payloads[r].length) {
        offsets[r] = cursor;          // 非空载荷紧凑排列、互不重叠
        cursor += payloads[r].length;
        total += payloads[r].length;
      } else {
        offsets[r] = 0;               // 零长度为空行，不占载荷空间
      }
    }

    const out = new Uint8Array(total);
    out[0] = 0x46; out[1] = 0x42; out[2] = 0x52; out[3] = 0x31;
    wr16(out, 4, width); wr16(out, 6, height); wr16(out, 8, K);
    for (let r = 0; r < height; r++) {
      const base = 10 + 12 * r;
      wr32(out, base, offsets[r]);
      wr32(out, base + 4, lengths[r]);
      wr32(out, base + 8, crcs[r]);
      if (payloads[r].length) out.set(payloads[r], offsets[r]);
    }
    return out;
  }

  // ================================================================
  // P4（便携位图，二进制 1=黑，高位在先，尾字节空位补 0）
  // ================================================================
  function parseP4(buf) {
    const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let pos = 0;
    const skipWs = () => {
      while (pos < b.length) {
        const c = b[pos];
        if (c === 35) { // 注释到行尾
          while (pos < b.length && b[pos] !== 10 && b[pos] !== 13) pos++;
        } else if (c === 32 || c === 9 || c === 10 || c === 13) {
          pos++;
        } else break;
      }
    };
    const readToken = () => {
      skipWs();
      const start = pos;
      while (pos < b.length && b[pos] > 32) pos++;
      if (pos === start) throw new Error('P4 头部不完整');
      return String.fromCharCode(...b.subarray(start, pos));
    };
    const magic = readToken();
    if (magic !== 'P4') throw new Error('不是 P4 文件（魔数应为 P4）');
    const width = parseInt(readToken(), 10);
    const height = parseInt(readToken(), 10);
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      throw new Error('P4 宽高非法');
    }
    if (width > MAX_W || height > MAX_H) throw new Error('P4 尺寸超过 4096×8192');
    // 头与位图之间恰好一个空白字符（P4 规范）；位图从下一字符开始，其中的空白是像素数据
    if (pos >= b.length || ![32, 9, 10, 13].includes(b[pos])) {
      throw new Error('P4 头与位图之间缺少空白分隔符');
    }
    pos++;
    const stride = Math.ceil(width / 8);
    const need = stride * height;
    if (b.length - pos !== need) {
      throw new Error(`P4 位图字节数不符：应为 ${need}，实有 ${b.length - pos}`);
    }
    const rows = new Array(height);
    let total = 0;
    for (let r = 0; r < height; r++) {
      const segs = [];
      const rowStart = pos + r * stride;
      let x = 0;
      while (x < width) {
        const byte = b[rowStart + (x >> 3)];
        if (byte & (0x80 >> (x & 7))) {
          const x0 = x;
          while (x < width && (b[rowStart + (x >> 3)] & (0x80 >> (x & 7)))) x++;
          segs.push([x0, x]);
        } else x++;
      }
      // 尾字节空位必须补 0
      const padBits = (8 - (width & 7)) & 7;
      if (padBits && (b[rowStart + stride - 1] & ((1 << padBits) - 1))) {
        throw new Error(`第 ${r} 行尾字节空位未补 0`);
      }
      total += segs.length;
      if (total > MAX_SEGMENTS_TOTAL) throw new Error('黑段总数超过 100 万');
      rows[r] = segs;
    }
    return { width, height, rows };
  }

  function buildP4(width, rows, crop) {
    let x0 = 0, y0 = 0, cw = width, ch = rows.length;
    if (crop) {
      ({ x0, y0 } = crop);
      cw = crop.x1 - crop.x0;
      ch = crop.y1 - crop.y0;
      if (x0 < 0 || y0 < 0 || crop.x1 > width || crop.y1 > rows.length || cw <= 0 || ch <= 0) {
        throw new Error('裁区越界');
      }
    }
    const stride = Math.ceil(cw / 8);
    const out = new Uint8Array(stride * ch);
    const header = new TextEncoder().encode(`P4\n${cw} ${ch}\n`);
    for (let r = 0; r < ch; r++) {
      const segs = rows[y0 + r];
      const base = r * stride;
      for (const [sx0, sx1] of segs) {
        const a = Math.max(sx0, x0), z = Math.min(sx1, x0 + cw);
        for (let x = a; x < z; x++) out[base + ((x - x0) >> 3)] |= 0x80 >> ((x - x0) & 7);
      }
    }
    const full = new Uint8Array(header.length + out.length);
    full.set(header, 0);
    full.set(out, header.length);
    return full;
  }

  // 压力输入：4096×500，每行 2000 个单像素黑段，合计 100 万段
  function makeStressRows() {
    const width = 4096, height = 500;
    const rows = new Array(height);
    for (let r = 0; r < height; r++) {
      const segs = new Array(2000);
      for (let i = 0; i < 2000; i++) segs[i] = [2 * i, 2 * i + 1];
      rows[r] = segs;
    }
    return { width, height, rows };
  }

  return {
    MAX_W, MAX_H, MAX_SEGMENTS_TOTAL, REASON,
    crc32, decodeFBR, encodeRow, encodeFBR,
    parseP4, buildP4, makeStressRows
  };
});
