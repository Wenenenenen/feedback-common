// spec §5 导出 JSON
function round4(v) {
  return Math.round(v * 1e4) / 1e4;
}
function roundArr(a) {
  return a.map(round4);
}

export function buildExportJSON(state) {
  const { data, mode, faults, trace, inspection } = state;
  return {
    grid_size: data.N,
    mode,
    trace_params: data.params,
    faults: {
      reversed_over_order: !!faults.swapOrder,
      clamp_out_of_bounds: !!faults.clampOOB,
      zero_start_bias: !!faults.zeroBias,
    },
    surface_size: { width: data.surface.width, height: data.surface.height },
    pixels_rgb: trace.pixels.map((p) => (p === null ? null : roundArr(p))),
    inspected_pixel: inspection ? {
      x: inspection.x,
      y: inspection.y,
      pos: roundArr(inspection.pos),
      normal: roundArr(inspection.normal),
      rgb: roundArr(inspection.rgb),
      cones: inspection.cones.map((c) => ({
        index: c.index,
        weight: c.weight,
        dir: roundArr(c.dir),
        rgb: roundArr(c.rgb),
        alpha: round4(c.alpha),
        stop_reason: c.reason,
        steps: c.steps.map((s) => ({
          dist: round4(s.dist),
          pos: roundArr(s.pos),
          mip: round4(s.mip),
          sample_rgba: roundArr(s.sample_rgba),
          accum_rgba: roundArr(s.accum_rgba),
        })),
      })),
    } : null,
    generated_at: new Date().toISOString(),
  };
}

// 优先触发下载；沙箱拦截时返回 false，由调用方展示文本兜底
export function downloadJSON(obj, filename) {
  try {
    const text = JSON.stringify(obj, null, 2);
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  } catch {
    return false;
  }
}
