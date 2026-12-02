// 自有 .ttf 导出：外科式补丁 + 全表重排 + 有效表校验和 + head.checkSumAdjustment
import { checksum4, patchU32, patchS16, FontError } from './binary.js';
import { encodeGlyfWithEdits } from './glyf.js';
import { applyValuePatches } from './kerning.js';
import { FILE_CHECK_MAGIC } from './sfnt.js';

function asMap(patches) {
  if (!patches) return new Map();
  if (patches instanceof Map) return patches;
  return new Map(Object.entries(patches).map(([k, v]) => [Number(k), Number(v)]));
}

/**
 * 生成导出字体字节。
 * @param {Object} doc parseSFNT 得到的 FontDoc（原始字节始终保留）
 * @param {Object} edits { composite: Object<`gid:ci`, patch>, kern: Map<offset,value>, GPOS: Map<offset,value> }
 * @returns {{ bytes: Uint8Array, changedTables: string[], switchedToLongLoca: boolean, editedGids: number[] }}
 */
export function exportTTF(doc, edits = {}) {
  const compositeEdits = edits.composite || {};
  const kernPatches = asMap(edits.kern);
  const gposPatches = asMap(edits.GPOS);

  /** @type {Map<string, Uint8Array>} 表标签 → 新字节（未列出的表沿用原始 blob） */
  const overrides = new Map();
  const changedTables = [];
  let switchedToLongLoca = false;
  let editedGids = [];

  if (Object.keys(compositeEdits).length > 0) {
    const res = encodeGlyfWithEdits(doc, compositeEdits);
    overrides.set('glyf', res.glyf);
    overrides.set('loca', res.loca);
    switchedToLongLoca = true;
    editedGids = res.editedGids;
    changedTables.push('glyf', 'loca');
  }
  const kernOrig = doc.tables.get('kern')?.raw;
  if (kernOrig && kernPatches.size > 0) {
    overrides.set('kern', applyValuePatches(kernOrig, kernPatches));
    changedTables.push('kern');
  }
  const gposOrig = doc.tables.get('GPOS')?.raw;
  if (gposOrig && gposPatches.size > 0) {
    overrides.set('GPOS', applyValuePatches(gposOrig, gposPatches));
    changedTables.push('GPOS');
  }

  // head：复制并把 checkSumAdjustment 置 0（稍后按整文件校验重算）；必要时切换 loca 格式
  const headOrig = doc.tables.get('head').raw;
  const headBlob = new Uint8Array(headOrig);
  const hd = new DataView(headBlob.buffer, headBlob.byteOffset, headBlob.byteLength);
  hd.setUint32(8, 0, false); // checkSumAdjustment = 0
  if (switchedToLongLoca) hd.setInt16(50, 1, false); // indexToLocFormat = long
  overrides.set('head', headBlob);
  changedTables.push('head');

  const records = doc.records; // 保持原表顺序
  const n = records.length;
  const headerSize = 12 + 16 * n;

  // 计算布局（4 字节对齐）
  const layout = [];
  let cursor = headerSize;
  for (const rec of records) {
    if (cursor & 3) cursor += 4 - (cursor & 3);
    const blob = overrides.get(rec.tag) || doc.tables.get(rec.tag).raw;
    layout.push({ rec, blob, offset: cursor, length: blob.length });
    cursor += blob.length;
    cursor += (4 - (blob.length & 3)) & 3; // 表内零填充
  }
  const total = cursor;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);

  // SFNT 头
  dv.setUint32(0, doc.sfntVersion >>> 0, false);
  dv.setUint16(4, n, false);
  const maxPow2 = 1 << Math.floor(Math.log2(n));
  dv.setUint16(6, maxPow2 * 16, false); // searchRange
  dv.setUint16(8, Math.log2(maxPow2), false); // entrySelector
  dv.setUint16(10, n * 16 - maxPow2 * 16, false); // rangeShift

  // 表目录 + 表数据
  layout.forEach((item, i) => {
    const o = 12 + 16 * i;
    const tagBytes = new TextEncoder().encode(item.rec.tag);
    out.set(tagBytes.subarray(0, 4), o);
    const checksum = checksum4(item.blob); // head blob 的 adjustment 已为 0
    dv.setUint32(o + 4, checksum >>> 0, false);
    dv.setUint32(o + 8, item.offset >>> 0, false);
    dv.setUint32(o + 12, item.length >>> 0, false);
    out.set(item.blob, item.offset);
  });

  // 计算 head.checkSumAdjustment：使 (adj + sum_u32(file with adj=0)) & 0xFFFFFFFF == 0xB1B0AFBA
  const fileSum = checksum4(out);
  const adj = (FILE_CHECK_MAGIC - fileSum) >>> 0;
  const headLayout = layout.find(it => it.rec.tag === 'head');
  dv.setUint32(headLayout.offset + 8, adj, false);

  // 自检
  const verifySum = checksum4(out);
  if ((verifySum) >>> 0 !== FILE_CHECK_MAGIC) {
    throw new FontError('导出后整文件校验和自检失败', { table: 'SFNT' });
  }
  return { bytes: out, changedTables: [...new Set(changedTables)], switchedToLongLoca, editedGids };
}

/** 触发浏览器下载（仅 UI 层使用；Node 测试不调用） */
export function downloadBytes(bytes, filename, mime = 'font/ttf') {
  const blob = new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export { patchU32, patchS16 };
