// SFNT 容器解析、表目录与校验和验证
import { Reader, checksum4, FontError } from './binary.js';

export const MAX_FILE_BYTES = 16 * 1024 * 1024; // 16 MiB
export const MAX_GLYPHS = 4096;
export const FILE_CHECK_MAGIC = 0xb1b0afba >>> 0;

export const REQUIRED_TABLES = ['head', 'maxp', 'hhea', 'hmtx', 'cmap', 'loca', 'glyf'];

/**
 * 解析 SFNT 外壳。不解析各表内部（由各模块按需解析）。
 * 返回 FontDoc：保留原始字节与每张表的原始 blob（导出时可原样复用）。
 */
export function parseSFNT(input, { fileName = '' } = {}) {
  const u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (u8.length > MAX_FILE_BYTES) {
    throw new FontError(`字体文件 ${(u8.length / 1048576).toFixed(2)} MiB 超过 16 MiB 上限`, { table: 'SFNT' });
  }
  if (u8.length < 12) throw new FontError('文件过短，不是有效的 SFNT 字体', { table: 'SFNT' });
  const r = new Reader(u8);
  const sfntVersion = r.u32(0);
  if (sfntVersion !== 0x00010000 && sfntVersion !== 0x74727565 /* 'true' */) {
    const tag = String.fromCharCode((sfntVersion >> 24) & 255, (sfntVersion >> 16) & 255, (sfntVersion >> 8) & 255, sfntVersion & 255);
    throw new FontError(`不支持的 sfnt 版本 0x${sfntVersion.toString(16).padStart(8, '0')}（'${tag}'）：本工具仅支持 TrueType glyf 轮廓（0x00010000 / true）`, { table: 'SFNT' });
  }
  const numTables = r.u16(4);
  if (numTables === 0 || numTables > 256) throw new FontError(`表数量异常: ${numTables}`, { table: 'SFNT' });

  const tables = new Map();
  const records = [];
  for (let i = 0; i < numTables; i++) {
    const o = 12 + 16 * i;
    if (o + 16 > u8.length) throw new FontError(`表目录记录 ${i} 越界`, { table: 'SFNT', offset: o });
    const tag = r.tag(o);
    const recordChecksum = r.u32(o + 4);
    const offset = r.u32(o + 8);
    const length = r.u32(o + 12);
    if (offset + length > u8.length || offset > u8.length) {
      throw new FontError(`表 '${tag}' 数据越界: offset=${offset} length=${length} 文件长度=${u8.length}`, { table: tag, offset });
    }
    if (tables.has(tag)) throw new FontError(`表 '${tag}' 在目录中重复`, { table: tag });
    const raw = u8.subarray(offset, offset + length);
    tables.set(tag, { tag, offset, length, recordChecksum, raw });
    records.push({ tag, offset, length, recordChecksum });
  }

  for (const t of REQUIRED_TABLES) {
    if (!tables.has(t)) throw new FontError(`缺少必需表 '${t}'`, { table: t });
  }

  // head / maxp / hhea 基础字段
  const head = tables.get('head').raw;
  if (head.length < 54) throw new FontError("head 表长度不足 54 字节", { table: 'head' });
  const unitsPerEm = new Reader(head).u16(18);
  const indexToLocFormat = new Reader(head).s16(50);
  const checkSumAdjustment = new Reader(head).u32(8);
  if (unitsPerEm < 16 || unitsPerEm > 16384) throw new FontError(`head.unitsPerEm=${unitsPerEm} 异常`, { table: 'head' });
  if (indexToLocFormat !== 0 && indexToLocFormat !== 1) {
    throw new FontError(`head.indexToLocFormat=${indexToLocFormat} 非法（仅支持 0 短 loca / 1 长 loca）`, { table: 'head' });
  }

  const maxp = tables.get('maxp').raw;
  if (maxp.length < 6) throw new FontError('maxp 表长度不足', { table: 'maxp' });
  const numGlyphs = new Reader(maxp).u16(4);
  if (numGlyphs === 0) throw new FontError('maxp.numGlyphs=0', { table: 'maxp' });
  if (numGlyphs > MAX_GLYPHS) throw new FontError(`numGlyphs=${numGlyphs} 超过 4096 字形上限`, { table: 'maxp', gid: numGlyphs - 1 });

  const hhea = tables.get('hhea').raw;
  if (hhea.length < 36) throw new FontError('hhea 表长度不足 36 字节', { table: 'hhea' });
  const numberOfHMetrics = new Reader(hhea).u16(34);
  if (numberOfHMetrics === 0 || numberOfHMetrics > numGlyphs) {
    throw new FontError(`hhea.numberOfHMetrics=${numberOfHMetrics} 与 numGlyphs=${numGlyphs} 矛盾`, { table: 'hhea' });
  }

  // loca 长度与格式一致性
  const loca = tables.get('loca').raw;
  const locaEntryBytes = indexToLocFormat === 0 ? 2 : 4;
  const expectedLocaLen = (numGlyphs + 1) * locaEntryBytes;
  if (loca.length < expectedLocaLen) {
    throw new FontError(`loca 表长度 ${loca.length} < 应有 ${expectedLocaLen}（${numGlyphs}+1 项 × ${locaEntryBytes}）`, { table: 'loca' });
  }

  const doc = {
    fileName,
    bytes: u8,                 // 原始字体字节（永不修改；导出总是生成新缓冲）
    sfntVersion,
    numTables,
    records,
    tables,
    unitsPerEm,
    numGlyphs,
    numberOfHMetrics,
    indexToLocFormat,
    checkSumAdjustment,
    ascender: new Reader(hhea).s16(4),
    descender: new Reader(hhea).s16(6),
    hheaLineGap: new Reader(hhea).s16(8),
    headBBox: {
      xMin: new Reader(head).s16(36), yMin: new Reader(head).s16(38),
      xMax: new Reader(head).s16(40), yMax: new Reader(head).s16(42),
    },
    validation: null,
  };
  doc.validation = verifyChecksums(doc);
  return doc;
}

/**
 * 校验全部表校验和与整文件 checkSumAdjustment。
 * head 表按约定：计算单表校验和时先把偏移 8..11 的 checkSumAdjustment 置 0。
 */
export function verifyChecksums(doc) {
  const tableReports = [];
  let allTableOk = true;
  for (const rec of doc.records) {
    const t = doc.tables.get(rec.tag);
    let data = t.raw;
    let computed;
    if (rec.tag === 'head') {
      const tmp = new Uint8Array(t.raw);
      new DataView(tmp.buffer, tmp.byteOffset, tmp.byteLength).setUint32(8, 0, false);
      computed = checksum4(tmp);
    } else {
      computed = checksum4(data);
    }
    const ok = computed === rec.recordChecksum;
    if (!ok) allTableOk = false;
    tableReports.push({ tag: rec.tag, offset: rec.offset, length: rec.length, expected: rec.recordChecksum, computed, ok });
  }
  // 整文件校验：head.checkSumAdjustment 置 0 后对整个文件求校验和
  const fileZeroed = new Uint8Array(doc.bytes);
  const headRec = doc.tables.get('head');
  new DataView(fileZeroed.buffer, fileZeroed.byteOffset + headRec.offset + 8, 4).setUint32(0, 0, false);
  const fileSum = checksum4(fileZeroed);
  const fileMagic = (fileSum + doc.checkSumAdjustment) >>> 0;
  const fileOk = fileMagic === FILE_CHECK_MAGIC;
  return { tables: tableReports, allTableOk, fileSum, fileMagic, fileOk, checksumValid: allTableOk && fileOk };
}

/** 读取 name 表中的字体名（尽力而为，失败返回 ''） */
export function readFontName(doc) {
  const t = doc.tables.get('name');
  if (!t) return '';
  try {
    const d = t.raw;
    const count = new Reader(d).u16(2);
    const strOff = new Reader(d).u16(4);
    let family = '';
    for (let i = 0; i < count; i++) {
      const o = 6 + 12 * i;
      const pid = new Reader(d).u16(o);
      const nid = new Reader(d).u16(o + 6);
      const len = new Reader(d).u16(o + 8);
      const off = new Reader(d).u16(o + 10);
      if (nid !== 1 && nid !== 4) continue;
      const raw = d.subarray(strOff + off, strOff + off + len);
      let text;
      if (pid === 0 || pid === 3) text = new TextDecoder('utf-16be').decode(raw).replace(/\0/g, '');
      else text = new TextDecoder('latin1').decode(raw);
      if (nid === 1 && !family) family = text;
      if (nid === 4) return text;
    }
    return family;
  } catch { return ''; }
}
