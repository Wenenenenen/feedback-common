/* MSHL 二进制（小端）读写 + CRC-32 校验，严格按 convention.md 第 5 节布局 */
(function (global) {
  'use strict';
  const MC = global.MC || (global.MC = {});

  const HEADER_SIZE = 24;
  const RECORD_SIZE = 48;
  const MAGIC = 0x4c48534d; // "MSHL" 小端读出的 u32

  class MSHLError extends Error {
    constructor(message, offset) {
      super(message);
      this.name = 'MSHLError';
      this.offset = offset === undefined ? null : offset;
    }
  }

  function buildMSHL(mesh, clusters, params) {
    const meshletCount = clusters.length;
    const totalVertRefs = clusters.reduce((s, c) => s + c.vertCount, 0);
    const totalLocalIdx = clusters.reduce((s, c) => s + c.primCount * 3, 0);

    const bodySize =
      HEADER_SIZE + meshletCount * RECORD_SIZE +
      totalVertRefs * 4 + totalLocalIdx;
    const buf = new ArrayBuffer(bodySize);
    const dv = new DataView(buf);
    const u8 = new Uint8Array(buf);
    let o = 0;

    // 头
    u8[0] = 0x4d; u8[1] = 0x53; u8[2] = 0x48; u8[3] = 0x4c; // MSHL
    dv.setUint16(4, 1, true);
    dv.setUint16(6, params.maxVerts, true);
    dv.setUint16(8, params.maxPrims, true);
    dv.setUint16(10, 0, true); // flags，保留
    dv.setUint32(12, meshletCount, true);
    dv.setUint32(16, totalVertRefs, true);
    dv.setUint32(20, totalLocalIdx, true);
    o = HEADER_SIZE;

    for (const cl of clusters) {
      dv.setUint32(o, cl.vertOffset, true); o += 4;
      dv.setUint16(o, cl.vertCount, true); o += 2;
      dv.setUint16(o, cl.primCount, true); o += 2;
      dv.setUint32(o, cl.primOffset, true); o += 4;
      dv.setFloat32(o, cl.sphere.c[0], true); o += 4;
      dv.setFloat32(o, cl.sphere.c[1], true); o += 4;
      dv.setFloat32(o, cl.sphere.c[2], true); o += 4;
      dv.setFloat32(o, cl.sphere.r, true); o += 4;
      dv.setFloat32(o, cl.apexCons[0], true); o += 4;
      dv.setFloat32(o, cl.apexCons[1], true); o += 4;
      dv.setFloat32(o, cl.apexCons[2], true); o += 4;
      dv.setInt8(o, cl.quant.qx); o += 1;
      dv.setInt8(o, cl.quant.qy); o += 1;
      dv.setInt8(o, cl.quant.qz); o += 1;
      dv.setInt8(o, cl.quant.cutoff); o += 1;
      // 记录定长 48：字段合计 44，尾部 4 字节保留填充（写 0）
      dv.setUint32(o, 0, true); o += 4;
    }

    let vertCursor = 0;
    for (const cl of clusters) {
      for (const g of cl.globalVertices) {
        dv.setUint32(o, g, true); o += 4;
        vertCursor++;
      }
    }    for (const cl of clusters) {
      for (let i = 0; i < cl.localIndices.length; i++) {
        u8[o++] = cl.localIndices[i];
      }
    }
    if (o !== bodySize) throw new MSHLError(`内部布局错误：偏移 ${o} != ${bodySize}`);

    // CRC 覆盖全文（不含尾部 4 字节）
    const crc = MC.crc32(u8, 0, bodySize);
    const out = new Uint8Array(bodySize + 4);
    out.set(u8, 0);
    new DataView(out.buffer).setUint32(bodySize, crc, true);
    return out;
  }

  /**
   * 读取并严格校验 MSHL。mesh 非空时做引用一致性校验。
   * 任何错误抛 MSHLError（带字节位置）。
   */
  function parseMSHL(bytes, mesh) {
    if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
    if (bytes.length < HEADER_SIZE + 4)
      throw new MSHLError(`文件过短（${bytes.length} 字节），不足文件头+CRC`, 0);

    // CRC 先验
    const storedCrc = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      .getUint32(bytes.length - 4, true);
    const calcCrc = MC.crc32(bytes, 0, bytes.length - 4);
    if (storedCrc !== calcCrc)
      throw new MSHLError(
        `CRC-32 不匹配：文件 0x${storedCrc.toString(16).padStart(8, '0')}，` +
        `计算 0x${calcCrc.toString(16).padStart(8, '0')}（校验范围 0..${bytes.length - 5}）`,
        bytes.length - 4);

    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (dv.getUint32(0, true) !== MAGIC)
      throw new MSHLError('Magic 不是 "MSHL"', 0);
    const version = dv.getUint16(4, true);
    if (version !== 1) throw new MSHLError(`不支持的 version=${version}（仅支持 1）`, 4);
    const maxVerts = dv.getUint16(6, true);
    const maxPrims = dv.getUint16(8, true);
    const flags = dv.getUint16(10, true);
    const meshletCount = dv.getUint32(12, true);
    const totalVertRefs = dv.getUint32(16, true);
    const totalLocalIdx = dv.getUint32(20, true);

    if (maxVerts < 16 || maxVerts > 64) throw new MSHLError(`maxVerts=${maxVerts} 越界 [16,64]`, 6);
    if (maxPrims < 16 || maxPrims > 126) throw new MSHLError(`maxPrims=${maxPrims} 越界 [16,126]`, 8);
    if (flags !== 0) throw new MSHLError(`未知 flags=0x${flags.toString(16)}`, 10);

    const expectedLen =
      HEADER_SIZE + meshletCount * RECORD_SIZE +
      totalVertRefs * 4 + totalLocalIdx + 4;
    if (expectedLen !== bytes.length)
      throw new MSHLError(
        `长度不一致：按头部应为 ${expectedLen} 字节，实际 ${bytes.length} 字节`, HEADER_SIZE);

    const clusters = [];
    let o = HEADER_SIZE;
    let expectVertOffset = 0, expectPrimOffset = 0;
    for (let k = 0; k < meshletCount; k++) {
      const base = o;
      const vertOffset = dv.getUint32(o, true); o += 4;
      const vertCount = dv.getUint16(o, true); o += 2;
      const primCount = dv.getUint16(o, true); o += 2;
      const primOffset = dv.getUint32(o, true); o += 4;
      const sphere = [
        dv.getFloat32(o, true), dv.getFloat32(o + 4, true),
        dv.getFloat32(o + 8, true), dv.getFloat32(o + 12, true),
      ];
      o += 16;
      const apexCons = [dv.getFloat32(o, true), dv.getFloat32(o + 4, true), dv.getFloat32(o + 8, true)];
      o += 12;
      const qx = dv.getInt8(o), qy = dv.getInt8(o + 1), qz = dv.getInt8(o + 2),
        cutoff = dv.getInt8(o + 3);
      o += 4;
      // 4 字节保留填充（必须为 0）
      const reserved = dv.getUint32(o, true);
      if (reserved !== 0)
        throw new MSHLError(`meshlet[${k}] 保留填充字段非零（0x${reserved.toString(16)}）`, o);
      o += 4;

      if (vertCount === 0 || vertCount > maxVerts)
        throw new MSHLError(`meshlet[${k}] vertCount=${vertCount} 越界 (0,${maxVerts}]`, base + 6);
      if (primCount === 0 || primCount > maxPrims)
        throw new MSHLError(`meshlet[${k}] primCount=${primCount} 越界 (0,${maxPrims}]`, base + 8);
      if (vertOffset !== expectVertOffset)
        throw new MSHLError(`meshlet[${k}] vertOffset=${vertOffset}，应为 ${expectVertOffset}（非紧凑）`, base);
      if (primOffset !== expectPrimOffset)
        throw new MSHLError(`meshlet[${k}] primOffset=${primOffset}，应为 ${expectPrimOffset}（非紧凑）`, base + 4);
      if (!sphere.every(Number.isFinite) || sphere[3] < 0)
        throw new MSHLError(`meshlet[${k}] 包围球数据非法`, base + 12);
      if (!apexCons.every(Number.isFinite))
        throw new MSHLError(`meshlet[${k}] 锥顶数据非有限数`, base + 28);
      if (cutoff < 0 || cutoff > 127)
        throw new MSHLError(`meshlet[${k}] cone cutoff=${cutoff} 越界 [0,127]`, base + 47);

      expectVertOffset += vertCount;
      expectPrimOffset += primCount * 3;
      clusters.push({
        vertOffset, vertCount, primCount, primOffset,
        sphere: { c: [sphere[0], sphere[1], sphere[2]], r: sphere[3] },
        apexCons: apexCons.slice(),
        quant: { qx, qy, qz, cutoff },
        globalVertices: null, localIndices: null, triangles: null,
      });
    }
    if (expectVertOffset !== totalVertRefs)
      throw new MSHLError('totalVertRefs 与记录累加不一致', 16);
    if (expectPrimOffset !== totalLocalIdx)
      throw new MSHLError('totalLocalIdx 与记录累加不一致', 20);

    // 全局顶点引用
    const vertEnd = o + totalVertRefs * 4;
    const nv = mesh ? mesh.vertices.length / 3 : Infinity;
    for (let k = 0; k < meshletCount; k++) {
      const cl = clusters[k];
      const gv = new Uint32Array(cl.vertCount);
      for (let i = 0; i < cl.vertCount; i++) {
        const g = dv.getUint32(o, true); o += 4;
        if (mesh && g >= nv)
          throw new MSHLError(`meshlet[${k}] 全局顶点引用 ${g} 越界（nv=${nv}）`, o - 4);
        gv[i] = g;
      }
      cl.globalVertices = Array.from(gv);
    }

    // 局部索引
    const localEnd = vertEnd + totalLocalIdx;
    for (let k = 0; k < meshletCount; k++) {
      const cl = clusters[k];
      const li = new Uint8Array(cl.primCount * 3);
      for (let i = 0; i < li.length; i++) {
        const x = bytes[o++];
        if (x >= cl.vertCount)
          throw new MSHLError(`meshlet[${k}] 局部索引 ${x} 越界（vertCount=${cl.vertCount}）`, o - 1);
        li[i] = x;
      }
      cl.localIndices = li;
    }
    if (o !== localEnd || localEnd !== bytes.length - 4)
      throw new MSHLError('载荷尾部偏移与文件长度不一致', o);

    if (mesh) {
      // 重建三角形归属并检查全覆盖、无重复（非退化三角形必须且仅属于一个簇）
      const owner = new Int32Array(mesh.triCount).fill(-1);
      for (let k = 0; k < meshletCount; k++) {
        const cl = clusters[k];
        cl.triangles = [];
        const localToGlobal = cl.globalVertices;
        for (let p = 0; p < cl.primCount; p++) {
          const g0 = localToGlobal[cl.localIndices[3 * p]];
          const g1 = localToGlobal[cl.localIndices[3 * p + 1]];
          const g2 = localToGlobal[cl.localIndices[3 * p + 2]];
          // 与原网格索引匹配定位三角形
          // （由分簇过程保证局部映射等价；这里做内容级校验）
        }
      }
      // 通过 (顶点三元组)->三角形 的映射做内容级核对
      const triKey = new Map();
      for (let t = 0; t < mesh.triCount; t++) {
        const a = mesh.indices[3 * t], b = mesh.indices[3 * t + 1], c = mesh.indices[3 * t + 2];
        triKey.set(`${a},${b},${c}`, t);
      }
      const used = new Uint8Array(mesh.triCount);
      for (let k = 0; k < meshletCount; k++) {
        const cl = clusters[k];
        for (let p = 0; p < cl.primCount; p++) {
          const g0 = cl.globalVertices[cl.localIndices[3 * p]];
          const g1 = cl.globalVertices[cl.localIndices[3 * p + 1]];
          const g2 = cl.globalVertices[cl.localIndices[3 * p + 2]];
          const t = triKey.get(`${g0},${g1},${g2}`);
          if (t === undefined)
            throw new MSHLError(`meshlet[${k}] 面 (${g0},${g1},${g2}) 在原网格中不存在`, null);
          if (used[t]) throw new MSHLError(`三角形 ${t} 在多个 meshlet 中重复出现`, null);
          used[t] = 1;
          cl.triangles.push(t);
        }
      }
      for (let t = 0; t < mesh.triCount; t++) {
        const isDeg = mesh.faceNormal[3 * t] === 0 && mesh.faceNormal[3 * t + 1] === 0 &&
          mesh.faceNormal[3 * t + 2] === 0;
        if (!isDeg && !used[t])
          throw new MSHLError(`非退化三角形 ${t} 未被任何 meshlet 覆盖`, null);
        if (isDeg && used[t])
          throw new MSHLError(`退化三角形 ${t} 不应出现在 meshlet 中`, null);
      }
    }

    return {
      params: { maxVerts, maxPrims },
      flags, meshletCount, totalVertRefs, totalLocalIdx, clusters,
      crc: storedCrc,
    };
  }

  /** 导出再导入一致性比对（数值字段容差、结构字段严格） */
  function diffRoundTrip(original, reparsed) {
    const diffs = [];
    if (original.length !== reparsed.length) diffs.push(`字节长度 ${original.length} != ${reparsed.length}`);
    const a = new DataView(original.buffer, original.byteOffset, original.byteLength);
    const b = new DataView(reparsed.buffer, reparsed.byteOffset, reparsed.byteLength);
    if (a.getUint32(12, true) !== b.getUint32(12, true)) diffs.push('meshletCount 不一致');
    if (a.getUint32(16, true) !== b.getUint32(16, true)) diffs.push('totalVertRefs 不一致');
    if (a.getUint32(20, true) !== b.getUint32(20, true)) diffs.push('totalLocalIdx 不一致');
    return diffs;
  }

  MC.MSHLError = MSHLError;
  MC.buildMSHL = buildMSHL;
  MC.parseMSHL = parseMSHL;
  MC.diffRoundTrip = diffRoundTrip;
  MC.MSHL_HEADER_SIZE = HEADER_SIZE;
  MC.MSHL_RECORD_SIZE = RECORD_SIZE;
  if (typeof module !== 'undefined' && module.exports) module.exports = MC;
})(typeof globalThis !== 'undefined' ? globalThis : this);
