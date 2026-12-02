// cmap 解析：Format 4（含非零 idRangeOffset 自相对查表）与 Format 12（UCS-4）
import { Reader, FontError } from './binary.js';

/**
 * 构建码位 → gid 映射器。
 * 优先 Format 12（平台 3/编码 10 或平台 0/编码 4，也接受任意 Format12），
 * 回退 Format 4（平台 3/编码 1，或任意 Format4）。未映射返回 0（.notdef）。
 */
export function createCmap(doc) {
  const t = doc.tables.get('cmap');
  if (!t) throw new FontError('缺少 cmap 表', { table: 'cmap' });
  const d = t.raw;
  const r = new Reader(d);
  const numSub = r.u16(2);
  const subs = [];
  for (let i = 0; i < numSub; i++) {
    const o = 4 + 8 * i;
    const platformID = r.u16(o);
    const encodingID = r.u16(o + 2);
    const offset = r.u32(o + 4);
    if (offset >= d.length) throw new FontError(`cmap 子表 ${i} 偏移越界`, { table: 'cmap' });
    const format = new Reader(d).u16(offset);
    subs.push({ platformID, encodingID, offset, format });
  }

  const f12 = subs.filter(s => s.format === 12)
    .sort((a, b) => score12(b) - score12(a))[0];
  const f4 = subs.filter(s => s.format === 4)
    .sort((a, b) => score4(b) - score4(a))[0];

  const map12 = f12 ? parseFormat12(d, f12.offset) : null;
  const map4 = f4 ? parseFormat4(d, f4.offset, doc.numGlyphs) : null;

  function score12(s) {
    if (s.platformID === 3 && s.encodingID === 10) return 100;
    if (s.platformID === 0 && s.encodingID === 4) return 90;
    if (s.platformID === 0) return 80;
    return 10;
  }
  function score4(s) {
    if (s.platformID === 3 && s.encodingID === 1) return 100;
    if (s.platformID === 0 && (s.encodingID === 3 || s.encodingID === 1)) return 90;
    return 10;
  }

  /** @returns {number} gid（未映射为 0） */
  function map(cp) {
    if (map12) {
      const g = map12.lookup(cp);
      if (g !== null) return g;
    }
    if (map4) {
      const g = map4.lookup(cp);
      if (g !== null) return g;
    }
    return 0;
  }

  return {
    map,
    subtableInfo: subs.map(s => ({ platformID: s.platformID, encodingID: s.encodingID, format: s.format, offset: s.offset, selected: (s === f12 || s === f4) })),
    format4: map4 ? map4.describe() : null,
    format12: map12 ? map12.describe() : null,
  };
}

function parseFormat12(d, o) {
  const r = new Reader(d);
  const format = r.u16(o);
  const reserved = r.u16(o + 2);
  const length = r.u32(o + 4);
  const language = r.u32(o + 8);
  const numGroups = r.u32(o + 12);
  if (format !== 12) throw new FontError(`cmap Format12 标记错误 format=${format}`, { table: 'cmap' });
  if (o + length > d.length) throw new FontError(`cmap Format12 长度 ${length} 越界（表长 ${d.length}）`, { table: 'cmap' });
  const groups = [];
  for (let i = 0; i < numGroups; i++) {
    const g = o + 16 + 12 * i;
    if (g + 12 > d.length) throw new FontError(`cmap Format12 group ${i} 越界`, { table: 'cmap' });
    const startChar = r.u32(g);
    const endChar = r.u32(g + 4);
    const startGlyph = r.u32(g + 8);
    if (endChar < startChar) throw new FontError(`cmap Format12 group ${i} 码位范围反转 U+${startChar.toString(16)}..U+${endChar.toString(16)}`, { table: 'cmap' });
    groups.push({ startChar, endChar, startGlyph });
  }
  // 按 startChar 排序以便二分（生成器通常已有序）
  groups.sort((a, b) => a.startChar - b.startChar);

  function lookup(cp) {
    let lo = 0, hi = groups.length - 1, hit = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const g = groups[mid];
      if (cp < g.startChar) hi = mid - 1;
      else if (cp > g.endChar) lo = mid + 1;
      else { hit = g; break; }
    }
    if (!hit) return null;
    return hit.startGlyph + (cp - hit.startChar);
  }
  return {
    lookup,
    describe: () => ({ format: 12, length, language, numGroups, groups: groups.map(g => ({ ...g })) }),
  };
}

function parseFormat4(d, o, numGlyphs) {
  const r = new Reader(d);
  const format = r.u16(o);
  const length = r.u16(o + 2);
  const language = r.u16(o + 4);
  const segCountX2 = r.u16(o + 6);
  const segCount = segCountX2 / 2;
  if (format !== 4) throw new FontError(`cmap Format4 标记错误 format=${format}`, { table: 'cmap' });
  if (segCountX2 & 1) throw new FontError(`cmap Format4 segCountX2=${segCountX2} 为奇数`, { table: 'cmap' });
  if (o + length > d.length) throw new FontError(`cmap Format4 长度 ${length} 越界（cmap 表长 ${d.length}）`, { table: 'cmap' });

  const endCodeO = o + 14;
  const startCodeO = endCodeO + segCountX2 + 2; // 跳过保留 u16
  const idDeltaO = startCodeO + segCountX2;
  const idRangeOffsetO = idDeltaO + segCountX2;
  const glyphArrayO = idRangeOffsetO + segCountX2;

  const segments = [];
  for (let i = 0; i < segCount; i++) {
    const endCode = r.u16(endCodeO + 2 * i);
    const startCode = r.u16(startCodeO + 2 * i);
    const idDelta = r.s16(idDeltaO + 2 * i);
    const idRangeOffset = r.u16(idRangeOffsetO + 2 * i);
    segments.push({ i, startCode, endCode, idDelta, idRangeOffset, fieldAddr: idRangeOffsetO + 2 * i });
  }

  function lookup(cp) {
    if (cp > 0xFFFF) return null; // Format4 仅 BMP
    // 段很少，线性查找即可（也可二分）
    for (const s of segments) {
      if (cp < s.startCode || cp > s.endCode) continue;
      if (s.idRangeOffset === 0) {
        return (cp + s.idDelta) & 0xFFFF;
      }
      // 自相对查表：地址 = &idRangeOffset[i] + idRangeOffset + 2*(c - startCode)
      const p = s.fieldAddr + s.idRangeOffset + 2 * (cp - s.startCode);
      if (p + 2 > d.length) {
        throw new FontError(
          `cmap Format4 非零 idRangeOffset 查表越界: 段 ${s.i} U+${cp.toString(16).toUpperCase()} 地址 ${p} 超出 cmap 表 ${d.length} 字节`,
          { table: 'cmap', codepoint: cp, offset: p });
      }
      return r.u16(p); // 直接就是 glyph id，不再加 idDelta
    }
    return null;
  }

  return {
    lookup,
    describe: () => ({
      format: 4, length, language, segCount,
      segments: segments.map(s => ({ startCode: s.startCode, endCode: s.endCode, idDelta: s.idDelta, idRangeOffset: s.idRangeOffset })),
      glyphArrayO,
    }),
  };
}
