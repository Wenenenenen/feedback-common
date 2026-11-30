/*
 * TileEngine — 扫描图重复图块排查核心算法
 *
 * 纯 JavaScript，无 DOM / Worker 依赖，可同时在 Node（module.exports）
 * 与浏览器 Worker（globalThis.TileEngine）中运行。
 *
 * 索引规则（与需求逐条对应）：
 *  - 支持单边 <=1536 的 8/16 位二进制 PGM（P5），可选同尺寸 P5 有效掩膜
 *  - 边长 4..32，每个整数像素位置都是候选；覆盖任一无效像素的整块剔除
 *  - 块内各自减去自身最小值后再比较，因此整体亮度差不影响同组判定
 *  - 比较 0/90/180/270 四种顺时针旋转；只有逐值精确相等才并入同组
 *  - 哈希仅作分桶线索，桶内一律做逐值复核，哈希碰撞不会导致错误合并
 */
(function (global) {
  'use strict';

  const MAX_SIDE = 1536;
  const MIN_SIZE = 4;
  const MAX_SIZE = 32;
  const EMPTY = 0xffffffff;
  const FNV_OFFSET = 0x811c9dc5;
  const FNV_PRIME = 0x01000193;

  class PGMError extends Error {
    constructor(message) {
      super(message);
      this.name = 'PGMError';
    }
  }

  class CancelledError extends Error {
    constructor() {
      super('索引已取消');
      this.name = 'CancelledError';
      this.cancelled = true;
    }
  }

  function isWS(b) {
    return b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
  }

  /**
   * 解析 P5 二进制 PGM。返回 { width, height, maxval, pixels, bytesPerSample }。
   * pixels 为 Uint8Array（8 位）或 Uint16Array（16 位，大端解码）。
   */
  function parsePGM(bytes, label) {
    label = label || 'PGM';
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let i = 0;

    function readToken() {
      while (i < u8.length && isWS(u8[i])) i++;
      while (i < u8.length && u8[i] === 0x23) {
        while (i < u8.length && u8[i] !== 0x0a) i++;
        while (i < u8.length && isWS(u8[i])) i++;
      }
      if (i >= u8.length) throw new PGMError(label + ' 文件头不完整');
      const start = i;
      while (i < u8.length && !isWS(u8[i])) i++;
      // 必须显式按 latin1 解码；直接 parseInt(Uint8Array) 会把数组强转成
      // 逗号分隔字符串并误读第一个字节下标
      let str = '';
      for (let k = start; k < i; k++) str += String.fromCharCode(u8[k]);
      return str;
    }

    const magic = readToken();
    if (magic.length !== 2 || magic.charCodeAt(0) !== 0x50 || magic.charCodeAt(1) !== 0x35) {
      throw new PGMError(label + ' 仅支持二进制 P5 格式的 PGM');
    }
    const width = parseInt(readToken(), 10);
    const height = parseInt(readToken(), 10);
    const maxval = parseInt(readToken(), 10);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      throw new PGMError(label + ' 的宽高无效');
    }
    if (width > MAX_SIDE || height > MAX_SIDE) {
      throw new PGMError(label + ' 单边尺寸 ' + Math.max(width, height) +
        ' 超过上限 ' + MAX_SIDE + ' 像素');
    }
    if (!Number.isFinite(maxval) || maxval <= 0 || maxval > 65535) {
      throw new PGMError(label + ' 的最大灰度值无效（允许 1..65535）');
    }
    // 规范规定 maxval 后恰好一个空白字符，随后是二进制数据
    if (i >= u8.length || !isWS(u8[i])) {
      throw new PGMError(label + ' 文件头格式错误');
    }
    i++;

    const bps = maxval > 255 ? 2 : 1;
    const need = width * height * bps;
    if (u8.length - i < need) {
      throw new PGMError(label + ' 像素数据长度不足，需要 ' + need + ' 字节，实际 ' +
        (u8.length - i));
    }
    let pixels;
    if (bps === 1) {
      pixels = u8.slice(i, i + need);
    } else {
      pixels = new Uint16Array(width * height);
      for (let k = 0; k < pixels.length; k++) {
        pixels[k] = (u8[i] << 8) | u8[i + 1];
        i += 2;
      }
    }
    return { width: width, height: height, maxval: maxval, pixels: pixels, bytesPerSample: bps };
  }

  /**
   * 解析可选有效掩膜（P5，尺寸必须与主图一致）。非零像素为有效。
   * 返回 Uint8Array，1 = 有效，0 = 无效。
   */
  function parseMask(bytes, width, height) {
    const m = parsePGM(bytes, '掩膜');
    if (m.width !== width || m.height !== height) {
      throw new PGMError('掩膜尺寸 ' + m.width + 'x' + m.height +
        ' 与主图 ' + width + 'x' + height + ' 不一致');
    }
    const out = new Uint8Array(width * height);
    const src = m.pixels;
    for (let i = 0; i < out.length; i++) out[i] = src[i] !== 0 ? 1 : 0;
    return out;
  }

  /** 对 s×s 块建立四种顺时针旋转的取数下标表（块内扁平下标） */
  function buildRotationTables(s) {
    const n = s * s;
    const tabs = [new Int32Array(n), new Int32Array(n), new Int32Array(n), new Int32Array(n)];
    let k = 0;
    for (let y = 0; y < s; y++) {
      for (let x = 0; x < s; x++) {
        tabs[0][k] = y * s + x;           // 0°
        tabs[1][k] = (s - 1 - x) * s + y; // 顺时针 90°
        tabs[2][k] = (s - 1 - y) * s + (s - 1 - x); // 180°
        tabs[3][k] = x * s + (s - 1 - y); // 顺时针 270°
        k++;
      }
    }
    return tabs;
  }

  /** FNV-1a（32 位），按值的小端两字节逐字节混合；仅用于分桶 */
  function fnvStep(h, v) {
    h = Math.imul(h ^ (v & 0xff), FNV_PRIME);
    h = Math.imul(h ^ (v >>> 8), FNV_PRIME);
    return h >>> 0;
  }

  function hashKey(h) {
    h = h >>> 0;
    return h === EMPTY ? 0 : h;
  }

  /**
   * TileIndex：一次 build 对应一组不可变的索引结果。
   * 换边长 / 换掩膜必须重新 build，旧查询结果由上层 token 机制隔离。
   */
  class TileIndex {
    constructor() {
      this.disposed = false;
    }

    build(opts) {
      const pixels = opts.pixels;
      const W = opts.width;
      const H = opts.height;
      const s = opts.size;
      const mask = opts.mask || null;
      const onProgress = opts.onProgress || function () {};
      const shouldCancel = opts.shouldCancel || function () { return false; };

      if (!Number.isInteger(s) || s < MIN_SIZE || s > MAX_SIZE) {
        throw new Error('方块边长必须是 ' + MIN_SIZE + '..' + MAX_SIZE + ' 之间的整数');
      }
      if (W < s || H < s) {
        throw new Error('图像尺寸小于方块边长，无法建立索引');
      }
      this.dispose();
      this.disposed = false;

      const N = W * H;
      const nx = W - s + 1;
      const ny = H - s + 1;
      const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();

      // ---------- 1. 无效像素前缀和 ----------
      onProgress('validity', 0.02);
      let invPrefix = null;
      let validBlocks = 0;
      if (mask) {
        const S = W + 1;
        invPrefix = new Int32Array(S * (H + 1));
        for (let y = 0; y < H; y++) {
          const rowBase = y * W;
          const outBase = (y + 1) * S;
          const prevBase = y * S;
          let rowAcc = 0;
          for (let x = 0; x < W; x++) {
            rowAcc += mask[rowBase + x] ? 0 : 1;
            invPrefix[outBase + x + 1] = invPrefix[prevBase + x + 1] + rowAcc;
          }
          if (shouldCancel()) throw new CancelledError();
        }
      }

      // ---------- 2. 滑窗最小值 / 最大值（两次一维单调队列，O(WH)） ----------
      onProgress('sliding', 0.15);
      const hMin = new Uint16Array(N);
      const hMax = new Uint16Array(N);
      const deqA = new Int32Array(Math.max(W, H));
      const deqB = new Int32Array(Math.max(W, H));
      for (let y = 0; y < H; y++) {
        const row = y * W;
        let aHead = 0, aTail = 0, bHead = 0, bTail = 0;
        for (let x = 0; x < W; x++) {
          const v = pixels[row + x];
          while (aTail > aHead && pixels[row + deqA[aTail - 1]] >= v) aTail--;
          deqA[aTail++] = x;
          if (deqA[aHead] <= x - s) aHead++;
          while (bTail > bHead && pixels[row + deqB[bTail - 1]] <= v) bTail--;
          deqB[bTail++] = x;
          if (deqB[bHead] <= x - s) bHead++;
          if (x >= s - 1) {
            const ox = x - s + 1;
            hMin[row + ox] = pixels[row + deqA[aHead]];
            hMax[row + ox] = pixels[row + deqB[bHead]];
          }
        }
        if ((y & 31) === 0 && shouldCancel()) throw new CancelledError();
      }
      const winMin = new Uint16Array(N);
      const winMax = new Uint16Array(N);
      for (let x = 0; x < nx; x++) {
        let aHead = 0, aTail = 0, bHead = 0, bTail = 0;
        for (let y = 0; y < H; y++) {
          const idx = y * W + x;
          const vMin = hMin[idx];
          const vMax = hMax[idx];
          while (aTail > aHead && hMin[deqA[aTail - 1] * W + x] >= vMin) aTail--;
          deqA[aTail++] = y;
          if (deqA[aHead] <= y - s) aHead++;
          while (bTail > bHead && hMax[deqB[bTail - 1] * W + x] <= vMax) bTail--;
          deqB[bTail++] = y;
          if (deqB[bHead] <= y - s) bHead++;
          if (y >= s - 1) {
            const oy = y - s + 1;
            winMin[oy * W + x] = hMin[deqA[aHead] * W + x];
            winMax[oy * W + x] = hMax[deqB[bHead] * W + x];
          }
        }
        if ((x & 31) === 0 && shouldCancel()) throw new CancelledError();
      }
      hMin.fill(0); hMax.fill(0); // 提示引擎可尽快回收
      this._hMin = hMin; this._hMax = hMax; // 显式保活到 dispose

      // ---------- 3. 每个候选块的四旋转哈希 ----------
      onProgress('index', 0.35);
      const localTabs = buildRotationTables(s);
      const ss = s * s;
      // 旋转表给的是块内扁平下标（行跨度 s），像素数组行跨度为 W：
      // 把块内下标换算成相对块左上角的像素数组偏移 ly*W + lx
      const tabs = new Array(4);
      for (let r = 0; r < 4; r++) {
        const lt = localTabs[r];
        const img = new Int32Array(ss);
        for (let k = 0; k < ss; k++) {
          const li = lt[k];
          const ly = (li / s) | 0;
          const lx = li % s;
          img[k] = ly * W + lx;
        }
        tabs[r] = img;
      }
      const H0 = new Uint32Array(N), H1 = new Uint32Array(N),
            H2 = new Uint32Array(N), H3 = new Uint32Array(N);
      const posGroup = new Int32Array(N).fill(-1);
      const posCanRot = new Uint8Array(N);

      // 常量块（块内值全相等）减最小值后全为 0，哈希可预算
      let constHash = FNV_OFFSET;
      for (let k = 0; k < ss; k++) constHash = fnvStep(constHash, 0);
      constHash = hashKey(constHash);

      // 开放寻址哈希表：负载因子 <= 0.5
      let cap = 1;
      while (cap < nx * ny * 2) cap <<= 1;
      const slotMask = cap - 1;
      const slotHash = new Uint32Array(cap).fill(EMPTY);
      const slotGroup = new Int32Array(cap).fill(-1);

      let groupCount = 0;
      const groupMin = new Uint16Array(nx * ny);
      const groupMax = new Uint16Array(nx * ny);
      const groupSize = new Uint32Array(nx * ny);
      const groupFirst = new Int32Array(nx * ny);

      // 逐值复核用的块缓存（FIFO，上限按字节数控制）
      const exemplarCache = new Map();
      let exemplarBytes = 0;
      const EXEMPLAR_BYTE_BUDGET = 16 * 1024 * 1024;
      const scratchA = new Uint16Array(ss);
      const scratchB = new Uint16Array(ss);

      function extractCanon(p, rot, out) {
        const base = p;
        const tab = tabs[rot];
        for (let k = 0; k < ss; k++) out[k] = pixels[base + tab[k]];
      }

      function lexLess(a, b) {
        for (let k = 0; k < ss; k++) {
          if (a[k] !== b[k]) return a[k] < b[k];
        }
        return false;
      }

      function getExemplar(g) {
        let ex = exemplarCache.get(g);
        if (ex) return ex;
        const fp = groupFirst[g];
        const data = new Uint16Array(ss);
        extractCanon(fp, posCanRot[fp], data);
        ex = { mn: winMin[fp], data: data };
        exemplarCache.set(g, ex);
        exemplarBytes += data.byteLength;
        while (exemplarBytes > EXEMPLAR_BYTE_BUDGET && exemplarCache.size > 1) {
          const oldest = exemplarCache.keys().next().value;
          const old = exemplarCache.get(oldest);
          exemplarBytes -= old.data.byteLength;
          exemplarCache.delete(oldest);
        }
        return ex;
      }

      // 精确复核：候选块与组代表块减各自最小值后逐值相等
      function verify(g, p, mn, mx, canRot) {
        const gmin = groupMin[g], gmax = groupMax[g];
        if (gmin === gmax) {
          return mn === mx && mn === gmin;
        }
        if (mn === mx) return false;
        const ex = getExemplar(g);
        extractCanon(p, canRot, scratchA);
        const exd = ex.data;
        const exmn = ex.mn;
        for (let k = 0; k < ss; k++) {
          if ((scratchA[k] - mn) !== (exd[k] - exmn)) return false;
        }
        return true;
      }

      const tieScratch = new Uint16Array(ss);
      for (let y = 0; y < ny; y++) {
        const row = y * W;
        for (let x = 0; x < nx; x++) {
          const p = row + x;
          if (invPrefix) {
            const bad = invPrefix[(y + s) * (W + 1) + (x + s)] -
              invPrefix[y * (W + 1) + (x + s)] -
              invPrefix[(y + s) * (W + 1) + x] +
              invPrefix[y * (W + 1) + x];
            if (bad > 0) continue;
          }
          validBlocks++;
          const mn = winMin[p], mx = winMax[p];
          let canRot = 0;
          let h;
          if (mn === mx) {
            h = constHash;
            H0[p] = h; H1[p] = h; H2[p] = h; H3[p] = h;
          } else {
            let h0 = FNV_OFFSET, h1 = FNV_OFFSET, h2 = FNV_OFFSET, h3 = FNV_OFFSET;
            const t01 = tabs[0], t11 = tabs[1], t21 = tabs[2], t31 = tabs[3];
            const base = p;
            for (let k = 0; k < ss; k++) {
              const v0 = pixels[base + t01[k]] - mn;
              const v1 = pixels[base + t11[k]] - mn;
              const v2 = pixels[base + t21[k]] - mn;
              const v3 = pixels[base + t31[k]] - mn;
              h0 = fnvStep(h0, v0);
              h1 = fnvStep(h1, v1);
              h2 = fnvStep(h2, v2);
              h3 = fnvStep(h3, v3);
            }
            h0 = hashKey(h0); h1 = hashKey(h1); h2 = hashKey(h2); h3 = hashKey(h3);
            H0[p] = h0; H1[p] = h1; H2[p] = h2; H3[p] = h3;
            // 规范旋转取最小哈希；哈希并列时退化为逐值字典序（极少发生）
            let best = h0;
            canRot = 0;
            if (h1 < best) { best = h1; canRot = 1; }
            if (h2 < best) { best = h2; canRot = 2; }
            if (h3 < best) { best = h3; canRot = 3; }
            const ties = [];
            if (h0 === best) ties.push(0);
            if (h1 === best) ties.push(1);
            if (h2 === best) ties.push(2);
            if (h3 === best) ties.push(3);
            if (ties.length > 1) {
              extractCanon(p, ties[0], scratchA);
              let bestRot = ties[0];
              for (let ti = 1; ti < ties.length; ti++) {
                extractCanon(p, ties[ti], tieScratch);
                if (lexLess(tieScratch, scratchA)) {
                  scratchA.set(tieScratch);
                  bestRot = ties[ti];
                }
              }
              canRot = bestRot;
            }
            h = best;
          }
          posCanRot[p] = canRot;

          // 沿探测序列找内容精确相等的已有组；同哈希不同内容会落到后续槽位
          let idx = h & slotMask;
          let assigned = -1;
          while (slotHash[idx] !== EMPTY) {
            if (slotHash[idx] === h) {
              const g = slotGroup[idx];
              if (verify(g, p, mn, mx, canRot)) { assigned = g; break; }
            }
            idx = (idx + 1) & slotMask;
          }
          if (assigned < 0) {
            const g = groupCount++;
            slotHash[idx] = h;
            slotGroup[idx] = g;
            groupMin[g] = mn;
            groupMax[g] = mx;
            groupSize[g] = 1;
            groupFirst[g] = p;
            assigned = g;
          } else {
            groupSize[assigned]++;
          }
          posGroup[p] = assigned;
        }
        if ((y & 15) === 0) {
          onProgress('index', 0.35 + 0.55 * (y / ny));
          if (shouldCancel()) throw new CancelledError();
        }
      }

      // ---------- 4. 汇总 ----------
      onProgress('finalize', 0.94);
      let dupGroups = 0;
      let dupMembers = 0;
      for (let g = 0; g < groupCount; g++) {
        if (groupSize[g] >= 2) {
          dupGroups++;
          dupMembers += groupSize[g];
        }
      }

      Object.assign(this, {
        width: W, height: H, size: s, mask: mask,
        pixels: pixels,
        nx: nx, ny: ny,
        winMin: winMin, winMax: winMax,
        tabs: tabs,
        H: [H0, H1, H2, H3],
        posGroup: posGroup,
        posCanRot: posCanRot,
        groupMin: groupMin, groupMax: groupMax,
        groupSize: groupSize, groupFirst: groupFirst,
        groupCount: groupCount,
        validBlocks: validBlocks,
        dupGroups: dupGroups,
        dupMembers: dupMembers,
        memberCache: new Map(),
        dupSorted: null,
        scratchA: new Uint16Array(ss),
        scratchB: new Uint16Array(ss),
        exemplarCache: exemplarCache,
      });
      this._scratchBuild = scratchA;
      const t1 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      this.buildMs = t1 - t0;
      onProgress('done', 1);
      return this;
    }

    stats() {
      return {
        width: this.width,
        height: this.height,
        size: this.size,
        candidateBlocks: this.nx * this.ny,
        validBlocks: this.validBlocks,
        groupCount: this.groupCount,
        dupGroups: this.dupGroups,
        dupMembers: this.dupMembers,
        singletonGroups: this.groupCount - this.dupGroups,
        buildMs: Math.round(this.buildMs),
        hasMask: !!this.mask,
      };
    }

    /** 块位置是否合法且有效（未被掩膜剔除） */
    isValidPos(x, y) {
      if (x < 0 || y < 0 || x >= this.nx || y >= this.ny) return false;
      return this.posGroup[y * this.width + x] >= 0;
    }

    _dupGroupOrder() {
      if (this.dupSorted) return this.dupSorted;
      const ids = new Int32Array(this.dupGroups);
      let k = 0;
      for (let g = 0; g < this.groupCount; g++) {
        if (this.groupSize[g] >= 2) ids[k++] = g;
      }
      const size = this.groupSize;
      Array.prototype.sort.call(ids, function (a, b) {
        const d = size[b] - size[a];
        return d !== 0 ? d : a - b;
      });
      this.dupSorted = ids;
      return ids;
    }

    /** 总览：成员数 >=2 的组按成员数降序分页 */
    overview(offset, limit) {
      offset = Math.max(0, offset | 0);
      limit = Math.max(1, limit | 0);
      const ids = this._dupGroupOrder();
      offset = Math.min(offset, ids.length);
      const end = Math.min(ids.length, offset + limit);
      const rows = new Array(Math.max(0, end - offset));
      for (let i = offset; i < end; i++) {
        const g = ids[i];
        const p = this.groupFirst[g];
        rows[i - offset] = {
          groupId: g,
          size: this.groupSize[g],
          firstX: p % this.width,
          firstY: (p / this.width) | 0,
          min: this.groupMin[g],
          max: this.groupMax[g],
        };
      }
      return { rows: rows, total: ids.length, offset: offset, limit: limit };
    }

    _membersOf(g) {
      let members = this.memberCache.get(g);
      if (members) return members;
      members = new Int32Array(this.groupSize[g]);
      const pg = this.posGroup;
      let k = 0;
      for (let p = 0; p < pg.length; p++) {
        if (pg[p] === g) members[k++] = p;
      }
      this.memberCache.set(g, members);
      return members;
    }

    /**
     * 查询一个块：列出同组中与它不重叠（刚好共边也算不重叠）的成员，
     * 以及每个成员可对齐的全部顺时针旋转角度与亮度差（min(本块)-min(成员)）。
     */
    query(x, y, offset, limit) {
      const W = this.width, s = this.size;
      offset = Math.max(0, (offset | 0) || 0);
      limit = Math.max(1, (limit | 0) || 200);
      if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 ||
          x >= this.nx || y >= this.ny) {
        return { ok: false, reason: '坐标超出可选范围（0..' + (this.nx - 1) +
          ', 0..' + (this.ny - 1) + '）' };
      }
      const p = y * W + x;
      const g = this.posGroup[p];
      if (g < 0) {
        return { ok: true, invalid: true, x: x, y: y, size: s,
          reason: '该块覆盖了无效像素，未参与索引' };
      }
      const members = this._membersOf(g);
      const mnP = this.winMin[p], mxP = this.winMax[p];
      const H = this.H;
      const tabs = this.tabs;
      const pixels = this.pixels;
      const ss = s * s;
      const sa = this.scratchA, sb = this.scratchB;
      const baseP = p;

      const all = [];
      let overlapCount = 0;
      for (let i = 0; i < members.length; i++) {
        const q = members[i];
        const qx = q % W, qy = (q / W) | 0;
        const dx = Math.abs(qx - x), dy = Math.abs(qy - y);
        if (dx < s && dy < s) { overlapCount++; continue; } // 含自身；共边 dx|dy==s 放行
        const mnQ = this.winMin[q];
        const baseQ = q;
        const tab0 = tabs[0];
        const rotations = [];
        for (let r = 0; r < 4; r++) {
          if (H[r][p] !== H[0][q]) continue; // 哈希线索不符，必然不相等
          // 哈希相符仍逐值精确复核，杜绝碰撞误报
          const tab = tabs[r];
          let equal = true;
          for (let k = 0; k < ss; k++) {
            sa[k] = pixels[baseP + tab[k]];
            sb[k] = pixels[baseQ + tab0[k]];
          }
          for (let k = 0; k < ss; k++) {
            if ((sa[k] - mnP) !== (sb[k] - mnQ)) { equal = false; break; }
          }
          if (equal) {
            rotations.push({ rotation: r * 90, delta: mnP - mnQ, memberMin: mnQ, selfMin: mnP });
          }
        }
        all.push({ x: qx, y: qy, rotations: rotations });
      }
      all.sort(function (a, b) { return a.y - b.y || a.x - b.x; });

      const end = Math.min(all.length, offset + limit);
      const page = new Array(end - offset);
      for (let i = offset; i < end; i++) page[i - offset] = all[i];
      return {
        ok: true,
        invalid: false,
        x: x, y: y, size: s,
        groupId: g,
        groupSize: this.groupSize[g],
        overlapCount: overlapCount,
        totalMatches: all.length,
        offset: offset, limit: limit,
        min: mnP, max: mxP,
        matches: page,
      };
    }

    /**
     * 导出：每个组只列一次，每个成员坐标只出现一次。
     * 生成器分块产出字符串，避免一次性拼接超大文本。
     */
    *exportChunks(opts) {
      opts = opts || {};
      const includeSingletons = !!opts.includeSingletons;
      const format = opts.format === 'csv' ? 'csv' : 'txt';
      const W = this.width;
      const ids = includeSingletons
        ? (function (idx) {
            const a = new Int32Array(idx.groupCount);
            for (let g = 0; g < idx.groupCount; g++) a[g] = g;
            const size = idx.groupSize;
            Array.prototype.sort.call(a, function (u, v) {
              const d = size[v] - size[u];
              return d !== 0 ? d : u - v;
            });
            return a;
          })(this)
        : this._dupGroupOrder();

      if (format === 'csv') {
        yield 'group_id,members,x,y,block_min,block_max\n';
        const buf = [];
        for (let i = 0; i < ids.length; i++) {
          const g = ids[i];
          const members = this._membersOf(g);
          const n = this.groupSize[g];
          for (let k = 0; k < members.length; k++) {
            const p = members[k];
            buf.push(g + ',' + n + ',' + (p % W) + ',' + ((p / W) | 0) + ',' +
              this.groupMin[g] + ',' + this.groupMax[g] + '\n');
            if (buf.length >= 4096) { yield buf.join(''); buf.length = 0; }
          }
        }
        if (buf.length) yield buf.join('');
        return;
      }

      yield '# 重复图块分组导出\n' +
        '# 图像尺寸: ' + this.width + 'x' + this.height + '\n' +
        '# 方块边长: ' + this.size + '\n' +
        '# 有效候选块: ' + this.validBlocks + '\n' +
        '# 导出组数: ' + ids.length +
        (includeSingletons ? '（含单成员组）' : '（仅成员数 >= 2）') + '\n' +
        '# 坐标为块左上角像素，亮度差比较基准为块内最小值\n\n';
      const buf = [];
      for (let i = 0; i < ids.length; i++) {
        const g = ids[i];
        const members = this._membersOf(g);
        buf.push('[组 ' + g + '] 成员数=' + this.groupSize[g] +
          ' 块内最小值=' + this.groupMin[g] + ' 最大值=' + this.groupMax[g] + '\n');
        for (let k = 0; k < members.length; k++) {
          const p = members[k];
          buf.push('(' + (p % W) + ', ' + ((p / W) | 0) + ')\n');
          if (buf.length >= 4096) { yield buf.join(''); buf.length = 0; }
        }
        buf.push('\n');
      }
      if (buf.length) yield buf.join('');
    }

    dispose() {
      this.disposed = true;
      const keys = ['winMin', 'winMax', 'H', 'posGroup', 'posCanRot', 'groupMin',
        'groupMax', 'groupSize', 'groupFirst', 'memberCache', 'dupSorted',
        'scratchA', 'scratchB', 'exemplarCache', 'tabs', '_hMin', '_hMax',
        '_scratchBuild', 'pixels', 'mask'];
      for (const k of keys) this[k] = null;
    }
  }

  const API = {
    MAX_SIDE: MAX_SIDE,
    MIN_SIZE: MIN_SIZE,
    MAX_SIZE: MAX_SIZE,
    PGMError: PGMError,
    CancelledError: CancelledError,
    parsePGM: parsePGM,
    parseMask: parseMask,
    TileIndex: TileIndex,
    buildRotationTables: buildRotationTables,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  if (global) global.TileEngine = API;
})(typeof globalThis !== 'undefined' ? globalThis : this);
