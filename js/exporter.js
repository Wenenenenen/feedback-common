/*
 * exporter.js — 结果导出：spec §6 逐块 JSON 与重构 P5 PGM，以及浏览器下载辅助。
 * 纯数据映射 + DOM 下载（download 函数在无 DOM 的 Node 中不调用即可）。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.IntraExporter = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const PGM = (typeof require === 'function') ? (function () {
    try { return require('./pgm.js'); } catch (e) { return globalThis.IntraPGM || null; }
  })() : (globalThis.IntraPGM || null);

  /**
   * 生成 spec §6 规定的导出对象（字段严格一致，顺序按全局编码序）。
   * @param {object} report engine.runEncode 的返回
   * @param {object} [opts] { roundPsnr?: number }
   */
  function buildReportJSON(report, opts) {
    opts = opts || {};
    let psnr = report.psnr;
    if (psnr !== null && opts.roundPsnr) psnr = Number(psnr.toFixed(opts.roundPsnr));

    const blocks = report.blocks.map((b) => ({
      bx: b.bx,
      by: b.by,
      slice_id: b.slice_id,
      avail_flags: {
        L: b.avail_flags.L,
        T: b.avail_flags.T,
        TR: b.avail_flags.TR,
        TL: b.avail_flags.TL
      },
      mpm: b.mpm,
      mode: b.mode,
      satd: b.satd,
      cost: b.cost
    }));

    return {
      width: report.width,
      height: report.height,
      qp: report.qp,
      lambda: report.lambda,
      psnr,
      total_satd: report.total_satd,
      total_mode_bits: report.total_mode_bits,
      blocks
    };
  }

  function reportToJSONText(report) {
    return JSON.stringify(buildReportJSON(report), null, 2);
  }

  /** 完整调试 JSON（含配置、qstep、耗时、候选代价与参考值；供高级排错）。 */
  function buildDebugJSON(report, diffStats) {
    return {
      ...buildReportJSON(report),
      format: 'intra-mode-lab-debug/v1',
      qstep: report.qstep,
      compute_ms: Number(report.compute_ms.toFixed(2)),
      diff: diffStats || null,
      mb_slices: report.mb_slices,
      locked_modes: report.locked_modes,
      blocks: report.blocks.map((b) => ({
        order_index: b.order_index,
        bx: b.bx, by: b.by, z: b.z,
        mbx: b.mbx, mby: b.mby,
        slice_id: b.slice_id,
        avail_flags: b.avail_flags,
        mpm: b.mpm,
        mode: b.mode,
        mode_bits: b.mode_bits,
        satd: b.satd,
        cost: b.cost,
        rdo_mode: b.rdo_mode,
        rdo_cost: b.rdo_cost,
        locked: b.locked,
        change: b.change,
        refs: b.refs,
        candidates: b.candidates
      }))
    };
  }

  function reconstructedPGMBytes(report) {
    if (PGM && PGM.buildPGM) return PGM.buildPGM(report.width, report.height, report.rec);
    // 兜底（理论上浏览器先加载 pgm.js）
    const header = `P5\n${report.width} ${report.height}\n255\n`;
    const hb = new TextEncoder().encode(header);
    const out = new Uint8Array(hb.length + report.rec.length);
    out.set(hb, 0);
    out.set(report.rec, hb.length);
    return out;
  }

  function downloadBytes(filename, bytes, mime) {
    if (typeof document === 'undefined' || typeof Blob === 'undefined') {
      throw new Error('downloadBytes 仅能在浏览器环境调用');
    }
    const blob = new Blob([bytes], { type: mime || 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 2000);
    return { filename, size: blob.size };
  }

  function downloadText(filename, text, mime) {
    return downloadBytes(filename, new TextEncoder().encode(text), mime || 'application/json');
  }

  function timestamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  }

  return {
    buildReportJSON,
    reportToJSONText,
    buildDebugJSON,
    reconstructedPGMBytes,
    downloadBytes,
    downloadText,
    timestamp
  };
});
