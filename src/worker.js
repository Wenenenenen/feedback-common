/*
 * Worker 封装：在后台线程跑 TileEngine，避免大图像索引阻塞 UI。
 * 索引版本 token 单调递增——换边长或掩膜触发新 build 后，旧 token 的
 * 查询/导出请求一律拒绝，保证查询与导出不会混用旧分组。
 *
 * 单文件构建时本文件与 engine.js 被拼接进同一个 Blob，TileEngine 已存在；
 * 独立文件部署（dist 同目录或开发服务器）时才走 importScripts。
 */
if (typeof self.TileEngine === 'undefined' && typeof importScripts === 'function') {
  importScripts('engine.js');
}
const engine = self.TileEngine;
let index = null;
let indexToken = 0; // 0 表示尚无索引
let buildGeneration = 0;
let exportSeq = 0;

function makeProgress(generation) {
  let last = 0;
  return function (phase, frac) {
    const now = Date.now();
    if (now - last > 120 || frac >= 1) {
      last = now;
      self.postMessage({
        type: 'progress',
        generation: generation,
        phase: phase,
        frac: Math.max(0, Math.min(1, frac)),
      });
    }
  };
}

self.onmessage = function (ev) {
  const msg = ev.data;
  try {
    if (msg.type === 'build') {
      const gen = ++buildGeneration;
      const next = new engine.TileIndex();
      next.build({
        width: msg.width,
        height: msg.height,
        size: msg.size,
        pixels: msg.pixels,
        mask: msg.mask || null,
        onProgress: makeProgress(gen),
        shouldCancel: function () { return buildGeneration !== gen; },
      });
      // 只有最新一次 build 生效
      if (gen !== buildGeneration) {
        next.dispose();
        return;
      }
      if (index) index.dispose();
      index = next;
      indexToken++;
      self.postMessage({
        type: 'built',
        token: indexToken,
        generation: gen,
        stats: index.stats(),
      });
      return;
    }

    if (msg.type === 'cancel') {
      // 提升代际：进行中的 build 下一次 shouldCancel 检查时抛 CancelledError
      buildGeneration++;
      return;
    }

    if (msg.type === 'dispose') {
      if (index) { index.dispose(); index = null; }
      indexToken = 0;
      self.postMessage({ type: 'disposed' });
      return;
    }

    if (!index) {
      self.postMessage({ type: 'error', reqId: msg.reqId, message: '尚未建立索引' });
      return;
    }
    if (msg.token !== indexToken) {
      self.postMessage({
        type: 'stale',
        reqId: msg.reqId,
        message: '索引已过期（边长或掩膜已变更），请重新建立索引',
      });
      return;
    }

    if (msg.type === 'query') {
      const res = index.query(msg.x, msg.y, msg.offset || 0, msg.limit || 200);
      self.postMessage({ type: 'result', reqId: msg.reqId, token: indexToken, result: res });
    } else if (msg.type === 'overview') {
      const res = index.overview(msg.offset || 0, msg.limit || 100);
      self.postMessage({ type: 'result', reqId: msg.reqId, token: indexToken, result: res });
    } else if (msg.type === 'export') {
      const seq = ++exportSeq;
      const chunks = [];
      let bytes = 0;
      for (const part of index.exportChunks({
        format: msg.format || 'txt',
        includeSingletons: !!msg.includeSingletons,
      })) {
        if (seq !== exportSeq) return; // 新导出任务取代旧任务
        chunks.push(part);
        bytes += part.length;
        if (bytes >= 512 * 1024) {
          self.postMessage({ type: 'export-chunk', reqId: msg.reqId, seq: seq, text: chunks.join('') });
          chunks.length = 0;
          bytes = 0;
        }
      }
      self.postMessage({
        type: 'export-done',
        reqId: msg.reqId,
        seq: seq,
        text: chunks.join(''),
        token: indexToken,
      });
    } else {
      self.postMessage({ type: 'error', reqId: msg.reqId, message: '未知请求类型: ' + msg.type });
    }
  } catch (err) {
    if (err && err.cancelled) {
      self.postMessage({ type: 'cancelled', generation: buildGeneration });
    } else {
      self.postMessage({
        type: 'error',
        reqId: msg.reqId,
        generation: msg.generation,
        message: (err && err.message) ? err.message : String(err),
      });
    }
  }
};
