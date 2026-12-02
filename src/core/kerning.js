// 水平度量与字距：hmtx 尾项复用、kern Format 0、GPOS PairPos Lookup Type 2
// 支持 Format 1（PairSet 精确对）与 Format 2（Coverage + ClassDef 类别矩阵）
import { Reader, FontError } from './binary.js';

/** hmtx：gid < numberOfHMetrics 读自身 (advance,lsb)；否则复用末项 advance、读自身 lsb */
export function getMetrics(doc, gid) {
  const hm = doc.tables.get('hmtx').raw;
  const r = new Reader(hm);
  const n = doc.numberOfHMetrics;
  let advance, lsb;
  if (gid < n) {
    advance = r.u16(4 * gid);
    lsb = r.s16(4 * gid + 2);
  } else {
    advance = r.u16(4 * (n - 1)); // 复用第 n-1 项 advanceWidth
    lsb = r.s16(4 * n + 2 * (gid - n));
  }
  return { advanceWidth: advance, lsb };
}

function valueSize(vf) {
  let s = 0;
  if (vf & 0x0001) s += 2; // xPlacement
  if (vf & 0x0002) s += 2; // yPlacement
  if (vf & 0x0004) s += 2; // xAdvance
  if (vf & 0x0008) s += 2; // yAdvance
  if (vf & 0x0010) s += 2; // xPlaDevice
  if (vf & 0x0020) s += 2; // yPlaDevice
  if (vf & 0x0040) s += 2; // xAdvDevice
  if (vf & 0x0080) s += 2; // yAdvDevice
  return s;
}
/** xAdvance(0x0004) 在 ValueRecord 内的字节偏移 */
function xAdvOffsetInRecord(vf) {
  return ((vf & 0x0001) ? 2 : 0) + ((vf & 0x0002) ? 2 : 0);
}
function readXAdvanceAt(d, o, vf) {
  if (!(vf & 0x0004)) return 0;
  return new Reader(d).s16(o + xAdvOffsetInRecord(vf));
}

function parseCoverage(d, o) {
  const r = new Reader(d);
  const fmt = r.u16(o);
  if (fmt === 1) {
    const n = r.u16(o + 2);
    const gids = [];
    for (let i = 0; i < n; i++) gids.push(r.u16(o + 4 + 2 * i));
    return { format: 1, gids, has: g => gids.includes(g) };
  }
  if (fmt === 2) {
    const n = r.u16(o + 2);
    const ranges = [];
    const gids = [];
    for (let i = 0; i < n; i++) {
      const g = o + 4 + 6 * i;
      const start = r.u16(g), end = r.u16(g + 2), idx = r.u16(g + 4);
      ranges.push({ start, end, startIndex: idx });
      for (let gid = start; gid <= end; gid++) gids.push(gid);
    }
    const set = new Set(gids);
    return { format: 2, ranges, gids, has: g => set.has(g) };
  }
  throw new FontError(`Coverage 格式 ${fmt} 不支持`, { table: 'GPOS' });
}

function parseClassDef(d, o) {
  const r = new Reader(d);
  const fmt = r.u16(o);
  if (fmt === 1) {
    const startGid = r.u16(o + 2);
    const count = r.u16(o + 4);
    const classes = [];
    for (let i = 0; i < count; i++) classes.push(r.u16(o + 6 + 2 * i));
    return {
      format: 1, startGid, count, classes,
      classOf: g => (g >= startGid && g < startGid + count) ? classes[g - startGid] : 0,
      describe: () => ({ format: 1, startGid, classes }),
    };
  }
  if (fmt === 2) {
    const n = r.u16(o + 2);
    const ranges = [];
    for (let i = 0; i < n; i++) {
      const g = o + 4 + 6 * i;
      ranges.push({ start: r.u16(g), end: r.u16(g + 2), class: r.u16(g + 4) });
    }
    return {
      format: 2, ranges,
      classOf: g => { for (const rg of ranges) if (g >= rg.start && g <= rg.end) return rg.class; return 0; },
      describe: () => ({ format: 2, ranges }),
    };
  }
  throw new FontError(`ClassDef 格式 ${fmt} 不支持`, { table: 'GPOS' });
}

/**
 * 解析字距模型。
 * @param {Object} sources { kern?: Uint8Array, GPOS?: Uint8Array } 可传入打补丁后的表字节；
 *        缺省从 doc.tables 读取原始字节。
 */
export function createKerningModel(doc, sources = {}) {
  const kernBytes = sources.kern || doc.tables.get('kern')?.raw || null;
  const gposBytes = sources.GPOS || doc.tables.get('GPOS')?.raw || null;

  const kernPairs = new Map(); // key=(l<<16)|r → entry
  const kernEntries = [];
  if (kernBytes) parseKern(kernBytes, kernPairs, kernEntries);

  const gposLookups = []; // 按 Lookup/Subtable 顺序的可命中结构
  const gposEntries = []; // 供 UI 编辑的全部值条目（带 valueOffset）
  const gposFeatures = [];
  if (gposBytes) parseGPOS(gposBytes, gposLookups, gposEntries, gposFeatures, doc);

  const kernFeatureLookupSet = new Set();
  for (const f of gposFeatures) if (f.tag === 'kern') for (const li of f.lookupIndices) kernFeatureLookupSet.add(li);
  const activeLookups = gposLookups.filter(lk => kernFeatureLookupSet.size === 0 || kernFeatureLookupSet.has(lk.index));

  function kernLookup(l, r) {
    const e = kernPairs.get(((l & 0xFFFF) << 16) | (r & 0xFFFF));
    return e ? { value: e.value, entry: e } : null;
  }

  /** 按 Lookup 顺序、Subtable 顺序查找首个结构命中 */
  function gposLookup(l, r) {
    for (const lk of activeLookups) {
      for (const st of lk.subtables) {
        if (st.format === 1) {
          const ci = st.coverage.gids.indexOf(l);
          if (ci < 0) continue;
          const ps = st.pairSets[ci];
          if (!ps) continue;
          for (const pv of ps.pairs) {
            if (pv.secondGid === r) return { value: pv.value, entry: pv.entry, subtable: st, lookup: lk };
          }
        } else if (st.format === 2) {
          if (!st.coverage.has(l)) continue;
          const c1 = st.classDef1.classOf(l);
          const c2 = st.classDef2.classOf(r);
          if (c1 >= st.classCount1 || c2 >= st.classCount2) continue;
          const cell = st.matrix[c1 * st.classCount2 + c2];
          return { value: cell ? cell.value : 0, entry: cell ? cell.entry : null, subtable: st, lookup: lk };
        }
      }
    }
    return null;
  }

  /**
   * 排版字距解析。
   * @param {'gpos-first'|'kern-only'|'none'} mode
   * @returns {{value:number, source:null|'kern'|'gpos-f1'|'gpos-f2', detail?:Object, hit:boolean}}
   */
  function resolve(l, r, mode) {
    if (mode === 'none') return { value: 0, source: null, hit: false };
    if (mode === 'kern-only') {
      const k = kernLookup(l, r);
      return k ? { value: k.value, source: 'kern', detail: k.entry, hit: true } : { value: 0, source: null, hit: false };
    }
    // gpos-first：GPOS 首个结构命中（含值为 0 的类别矩阵命中）优先；未命中再回退 kern
    const g = gposLookup(l, r);
    if (g) return { value: g.value, source: g.entry.kind === 'gpos-f1' ? 'gpos-f1' : 'gpos-f2', detail: g.entry, hit: true };
    const k = kernLookup(l, r);
    if (k) return { value: k.value, source: 'kern', detail: k.entry, hit: true };
    return { value: 0, source: null, hit: false };
  }

  return {
    resolve, kernLookup, gposLookup,
    kernEntries, gposEntries, gposLookups, gposFeatures,
    hasKern: !!kernBytes, hasGPOS: !!gposBytes,
  };
}

function parseKern(d, kernPairs, kernEntries) {
  const r = new Reader(d);
  if (d.length < 4) return;
  const version = r.u16(0);
  const numTables = r.u16(2);
  let p = 4;
  for (let t = 0; t < numTables; t++) {
    if (p + 6 > d.length) throw new FontError('kern 子表头越界', { table: 'kern' });
    const subVersion = r.u16(p);
    const length = r.u16(p + 2);
    const coverage = r.u16(p + 4);
    const format = coverage >> 8;
    const flags = coverage & 0xFF;
    if (length < 6 || p + length > d.length) throw new FontError(`kern 子表 ${t} 长度 ${length} 越界`, { table: 'kern' });
    if (format === 0 && subVersion === 0) {
      const q = p + 6;
      const nPairs = r.u16(q);
      // searchRange/entrySelector/rangeShift 各 u16
      let qq = q + 8;
      for (let i = 0; i < nPairs; i++) {
        if (qq + 6 > d.length) throw new FontError(`kern Format0 第 ${i} 对越界`, { table: 'kern' });
        const left = r.u16(qq), right = r.u16(qq + 2);
        const valueOffset = qq + 4;
        const value = r.s16(valueOffset);
        const entry = { kind: 'kern-f0', table: 'kern', subtable: t, index: i, left, right, value, valueOffset, flags };
        kernPairs.set(((left & 0xFFFF) << 16) | (right & 0xFFFF), entry);
        kernEntries.push(entry);
        qq += 6;
      }
    }
    p += length;
  }
}

function parseGPOS(d, lookupsOut, entriesOut, featuresOut, doc) {
  const r = new Reader(d);
  if (d.length < 10) throw new FontError('GPOS 头过短', { table: 'GPOS' });
  const version = r.u16(0);
  const scriptOff = r.u16(4);
  const featureListOff = r.u16(6);
  const lookupListOff = r.u16(8);

  // FeatureList
  if (featureListOff + 2 <= d.length) {
    const featCount = r.u16(featureListOff);
    for (let i = 0; i < featCount; i++) {
      const rec = featureListOff + 2 + 6 * i;
      if (rec + 6 > d.length) throw new FontError(`GPOS FeatureRecord ${i} 越界`, { table: 'GPOS' });
      const tag = String.fromCharCode(...d.subarray(rec, rec + 4));
      const featOff = r.u16(rec + 4);
      const fa = featureListOff + featOff;
      if (fa + 4 > d.length) throw new FontError(`GPOS Feature '${tag}' 表越界`, { table: 'GPOS' });
      const lookupCount = r.u16(fa + 2);
      const lookupIndices = [];
      for (let k = 0; k < lookupCount; k++) lookupIndices.push(r.u16(fa + 4 + 2 * k));
      featuresOut.push({ tag, index: i, lookupIndices });
    }
  }

  // LookupList
  if (lookupListOff + 2 > d.length) throw new FontError('GPOS LookupList 越界', { table: 'GPOS' });
  const lookupCount = r.u16(lookupListOff);
  for (let li = 0; li < lookupCount; li++) {
    const loOff = r.u16(lookupListOff + 2 + 2 * li);
    const la = lookupListOff + loOff;
    if (la + 6 > d.length) throw new FontError(`GPOS Lookup[${li}] 头越界`, { table: 'GPOS' });
    const type = r.u16(la);
    const flag = r.u16(la + 2);
    const subCount = r.u16(la + 4);
    const lookup = { index: li, type, flag, subtables: [] };
    for (let si = 0; si < subCount; si++) {
      const so = r.u16(la + 6 + 2 * si);
      const sa = la + so;
      if (sa + 2 > d.length) throw new FontError(`GPOS Lookup[${li}] Subtable[${si}] 越界`, { table: 'GPOS' });
      const fmt = r.u16(sa);
      if (type !== 2) continue; // 本工具聚焦 PairPos
      if (fmt === 1) lookup.subtables.push(parsePairPosF1(d, sa, li, si, entriesOut));
      else if (fmt === 2) lookup.subtables.push(parsePairPosF2(d, sa, li, si, entriesOut));
      else throw new FontError(`GPOS PairPos 子表格式 ${fmt} 不支持（Lookup ${li} Subtable ${si}）`, { table: 'GPOS' });
    }
    lookupsOut.push(lookup);
  }
}

function parsePairPosF1(d, sa, li, si, entriesOut) {
  const r = new Reader(d);
  const coverageOff = r.u16(sa + 2);
  const vf1 = r.u16(sa + 4);
  const vf2 = r.u16(sa + 6);
  const pairSetCount = r.u16(sa + 8);
  const coverage = parseCoverage(d, sa + coverageOff);
  const sub = { format: 1, lookup: li, index: si, coverage, valueFormat1: vf1, valueFormat2: vf2, pairSets: [] };
  const sz1 = valueSize(vf1), sz2 = valueSize(vf2);
  for (let i = 0; i < pairSetCount; i++) {
    const psOff = r.u16(sa + 10 + 2 * i);
    const psa = sa + psOff;
    if (psa + 2 > d.length) throw new FontError(`GPOS PairSet[${i}] 越界`, { table: 'GPOS' });
    const count = r.u16(psa);
    const firstGid = coverage.gids[i];
    const pairs = [];
    let q = psa + 2;
    for (let j = 0; j < count; j++) {
      if (q + 2 + sz1 + sz2 > d.length) throw new FontError(`GPOS PairSet[${i}] Pair[${j}] 越界`, { table: 'GPOS' });
      const secondGid = r.u16(q);
      const rec1 = q + 2;
      const value = readXAdvanceAt(d, rec1, vf1);
      const valueOffset = (vf1 & 0x0004) ? rec1 + xAdvOffsetInRecord(vf1) : null;
      const entry = { kind: 'gpos-f1', table: 'GPOS', lookup: li, subtable: si, pairSet: i, pairIndex: j, firstGid, secondGid, value, valueOffset };
      pairs.push({ secondGid, value, entry });
      if (valueOffset !== null) entriesOut.push(entry);
      q = rec1 + sz1 + sz2;
    }
    sub.pairSets.push({ firstGid, pairs });
  }
  return sub;
}

function parsePairPosF2(d, sa, li, si, entriesOut) {
  const r = new Reader(d);
  const coverageOff = r.u16(sa + 2);
  const vf1 = r.u16(sa + 4);
  const vf2 = r.u16(sa + 6);
  const classDef1Off = r.u16(sa + 8);
  const classDef2Off = r.u16(sa + 10);
  const classCount1 = r.u16(sa + 12);
  const classCount2 = r.u16(sa + 14);
  const coverage = parseCoverage(d, sa + coverageOff);
  const classDef1 = parseClassDef(d, sa + classDef1Off);
  const classDef2 = parseClassDef(d, sa + classDef2Off);
  const sub = { format: 2, lookup: li, index: si, coverage, classDef1, classDef2, classCount1, classCount2, valueFormat1: vf1, valueFormat2: vf2, matrix: [] };
  const sz1 = valueSize(vf1), sz2 = valueSize(vf2);
  let q = sa + 16;
  for (let a = 0; a < classCount1; a++) {
    for (let b = 0; b < classCount2; b++) {
      if (q + sz1 + sz2 > d.length) throw new FontError(`GPOS PairPosF2 矩阵单元 (${a},${b}) 越界`, { table: 'GPOS' });
      const rec1 = q;
      const value = readXAdvanceAt(d, rec1, vf1);
      const valueOffset = (vf1 & 0x0004) ? rec1 + xAdvOffsetInRecord(vf1) : null;
      const entry = { kind: 'gpos-f2', table: 'GPOS', lookup: li, subtable: si, class1: a, class2: b, value, valueOffset };
      sub.matrix.push({ class1: a, class2: b, value, entry });
      if (valueOffset !== null) entriesOut.push(entry);
      q += sz1 + sz2;
    }
  }
  return sub;
}

/** 把字距值补丁应用到表字节副本；patches: Map<offset, value(s16)> */
export function applyValuePatches(bytes, patches) {
  if (!patches || patches.size === 0) return bytes;
  const out = new Uint8Array(bytes);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  for (const [off, val] of patches) {
    if (off < 0 || off + 2 > out.length) throw new FontError(`字距补丁偏移 ${off} 超出表长 ${out.length}`, { table: 'kern/GPOS', offset: off });
    dv.setInt16(off, val | 0, false);
  }
  return out;
}
