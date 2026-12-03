// 结果导出：含路径与起帧范围的 JSON，以及按行的 WebVTT。

export function buildExportJSON(score, model, result) {
  const stateNames = [];
  for (let k = 0; k < model.P; k++) stateNames.push('_', model.phones[k]);
  stateNames.push('_');
  return {
    totalCost: result.totalCost,
    feasible: result.feasible,
    frameSeconds: 0.01,
    stateFlow: Array.from(result.path).map((s) => ({
      state: s,
      label: stateNames[s],
    })),
    phones: model.phones.map((phone, k) => ({
      index: k,
      phone,
      // 实际半开区间 [start, end)
      startFrame: result.intervals[k][0],
      endFrame: result.intervals[k][1],
      startSeconds: frameToSeconds(result.intervals[k][0]),
      endSeconds: frameToSeconds(result.intervals[k][1]),
      // 所有最优路径上的最早 / 最晚起帧（闭区间含义）
      earliestStartFrame: result.earliest[k],
      latestStartFrame: result.latest[k],
      earliestStartSeconds: frameToSeconds(result.earliest[k]),
      latestStartSeconds: frameToSeconds(result.latest[k]),
    })),
    locks: score.locks || {},
  };
}

export function frameToSeconds(frame) {
  // 每帧 10 毫秒，时间从 0 起
  return frame * 0.01;
}

function pad(n, w = 2) {
  return String(n).padStart(w, '0');
}

export function formatVttTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const ms = Math.round(seconds * 1000);
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const milli = ms % 1000;
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(milli, 3)}`;
}

// 字幕按 10 毫秒一帧，取每行第一音素起帧到最后音素结束帧（结束帧不含）。
export function buildWebVTT(score, model, result) {
  const lines = score.lines || [];
  const cues = [];
  for (const line of lines) {
    const from = line.from;
    const to = line.to - 1; // 半开区间 -> 最后一个音素下标
    if (from < 0 || to >= model.P || from > to) continue;
    const first = result.intervals[from];
    const last = result.intervals[to];
    if (!first || !last) continue;
    const startSec = frameToSeconds(first[0]);
    const endSec = frameToSeconds(last[1]); // 结束帧不含，直接用半开右端
    cues.push({
      start: formatVttTime(startSec),
      end: formatVttTime(endSec),
      text: line.text ?? '',
    });
  }
  const body = cues.map((c, i) => `${i + 1}\n${c.start} --> ${c.end}\n${c.text}`).join('\n\n');
  return `WEBVTT\n\n${body}\n`;
}

export function downloadText(filename, text, mime = 'application/json') {
  const blob = new Blob([text], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
