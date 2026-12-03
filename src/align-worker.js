// Web Worker：把对齐计算移出主线程，保证 3 万帧规模下页面仍可交互。
import { prepareModel, align } from './alignment.js';

self.onmessage = (e) => {
  const { id, score } = e.data;
  try {
    const model = prepareModel(score);
    const result = align(model);
    // 传输可结构化克隆的普通对象（TypedArray 可直接克隆）
    self.postMessage({
      id,
      ok: true,
      model: {
        phones: model.phones,
        P: model.P,
        T: model.T,
        labels: model.labels,
        phoneLab: Array.from(model.phoneLab),
        blankLab: model.blankLab,
        L: model.L,
        warnings: model.warnings,
      },
      result: {
        feasible: result.feasible,
        reason: result.reason ?? null,
        totalCost: result.totalCost,
        path: result.path,
        intervals: result.intervals,
        earliest: Array.from(result.earliest),
        latest: Array.from(result.latest),
        elapsedMs: result.elapsedMs,
      },
    });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.stack || err) });
  }
};
