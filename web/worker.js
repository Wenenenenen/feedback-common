/*
 * 计算 Worker：主线程把 WAV 字节与配置 JSON 发来，这里校验并跑两种模式。
 * 取消通过 runId 代际控制：新 run 开始即作废旧 run；旧结果永不覆盖新状态。
 */
'use strict';

importScripts('engine-core.js');

let currentRunId = 0;
let signal = { cancelled: false };

self.onmessage = async (ev) => {
  const msg = ev.data;
  if (msg.type === 'cancel') {
    signal.cancelled = true;
    return;
  }
  if (msg.type !== 'run') return;

  const runId = ++currentRunId;
  signal = { cancelled: false };
  const mySignal = signal;

  try {
    let config;
    try {
      config = self.MorphEngine.validateConfig(msg.config);
    } catch (e) {
      post({ type: 'error', stage: 'config', message: e.message, where: e.where || null });
      return;
    }
    let wav;
    try {
      wav = self.MorphEngine.parseWav(new Uint8Array(msg.wav));
    } catch (e) {
      post({ type: 'error', stage: 'wav', message: e.message, where: e.where || null });
      return;
    }
    for (const ev2 of config.events) {
      if (ev2.frame >= wav.frames) {
        post({
          type: 'error', stage: 'config',
          message: `events[${ev2.order}].frame=${ev2.frame} 超出总帧数 ${wav.frames}`,
          where: `events[${ev2.order}]`,
        });
        return;
      }
    }

    post({ type: 'status', runId, stage: 'parse-ok', frames: wav.frames, channels: wav.channels });

    const t0 = Date.now();
    const result = await self.MorphEngine.processAll(wav, config, {
      signal: mySignal,
      onProgress: (p) => {
        if (runId === currentRunId) {
          post({ type: 'progress', runId, progress: p });
        }
      },
    });
    if (runId !== currentRunId) return; // 已被新 run 取代
    const elapsed = Date.now() - t0;

    // 转移缓冲所有权，零拷贝交给主线程
    const transfer = [];
    const collect = (set) => {
      for (const k of ['out', 'v', 'd', 'z']) {
        for (const arr of set[k]) transfer.push(arr.buffer);
      }
    };
    collect(result.integral);
    collect(result.direct);
    transfer.push(result.gainTbl.buffer, result.curveTbl.buffer, result.resetTbl.buffer);

    post({
      type: 'done',
      runId,
      elapsed,
      frames: result.frames,
      channels: result.channels,
      integral: result.integral,
      direct: result.direct,
      gainTbl: result.gainTbl,
      curveTbl: result.curveTbl,
      resetTbl: result.resetTbl,
    }, transfer);
  } catch (e) {
    if (e && e.cancelled) {
      if (runId === currentRunId) post({ type: 'cancelled', runId });
    } else {
      post({ type: 'error', stage: 'engine', message: String(e && e.message || e), where: null });
    }
  }

  function post(m, transfers) {
    if (runId !== currentRunId && m.type !== 'error') return;
    self.postMessage(Object.assign({ runId }, m), transfers || []);
  }
};
