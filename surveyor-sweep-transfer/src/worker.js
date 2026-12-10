// 测绘断面后台计算 Worker（经典 Worker，由 build.mjs 原样发布到 dist/data/worker.js）。
//
// 传输预算约定：页面每次重算只把“所选的一道断面”交给本 Worker，
// 即 1024 个四字节 Float32 高程（1024 * 4 = 4096 字节）。
// 消息形状为 { reqId, rows: [Float32Array] }；同时兼容直接发送 Float32Array。
//
// 统计口径（与验收基准一致）：
//   - 偶数个采样（1024）的中位数取排序后中间两个值的均值 (s[511] + s[512]) / 2；
//   - 最高点号取最大值第一次出现的 1 基序号（重复最高点取靠前点号）。

function sectionStats(values) {
  const a = values instanceof Float32Array ? values : Float32Array.from(values);
  const sorted = Array.from(a).sort((x, y) => x - y);
  const mid = sorted.length >> 1;
  const med = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;

  let maxValue = a[0];
  let peak = 1;
  for (let i = 1; i < a.length; i += 1) {
    if (a[i] > maxValue) {
      maxValue = a[i];
      peak = i + 1;
    }
  }
  return { med, peak };
}

self.onmessage = (event) => {
  const data = event.data || {};
  const reqId = data.reqId;
  const section = Array.isArray(data.rows) ? data.rows[0] : data;
  try {
    const { med, peak } = sectionStats(section);
    self.postMessage({ reqId, ok: true, med, peak });
  } catch (error) {
    self.postMessage({ reqId, ok: false, error: String(error && error.message ? error.message : error) });
  }
};
