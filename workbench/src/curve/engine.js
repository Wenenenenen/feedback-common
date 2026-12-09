import { CORE_DEVICE_CATALOG } from './catalog-data.js';

export const CURVE_PARAMS = {
  IEC_SI: { name: 'IEC 标准反时限 (SI)', A: 0.14, p: 0.02, B: 0 },
  IEC_VI: { name: 'IEC 非常反时限 (VI)', A: 13.5, p: 1.0, B: 0 },
  IEC_EI: { name: 'IEC 极端反时限 (EI)', A: 80.0, p: 2.0, B: 0 },
  IEEE_MI: { name: 'IEEE 中等反时限 (MI)', A: 0.0515, p: 0.02, B: 0.114 },
  IEEE_VI: { name: 'IEEE 非常反时限 (VI)', A: 19.61, p: 2.0, B: 0.491 },
};

export const INST_TRIP_SEC = 0.035;

const catalogIndex = new Map();
for (const dev of CORE_DEVICE_CATALOG) {
  catalogIndex.set(dev.id, dev);
}

const plottedSeriesCache = new Map();

export function calcTripTimeSec(setting, faultCurrentA) {
  const pickup = Number(setting.pickupA);
  const tms = Number(setting.tms);
  const instMult = Number(setting.instMultiple);
  const curve = CURVE_PARAMS[setting.curveFamily] || CURVE_PARAMS.IEC_SI;
  if (!(pickup > 0) || !(tms > 0) || !(faultCurrentA > pickup)) {
    return Infinity;
  }
  const m = faultCurrentA / pickup;
  const denom = Math.pow(m, curve.p) - 1;
  if (!(denom > 0)) return Infinity;
  const inv = tms * (curve.A / denom + curve.B);
  if (instMult > 1 && m >= instMult) {
    return Math.min(inv, INST_TRIP_SEC);
  }
  return inv;
}

export function evaluateFeederProtection(feeder, incomer) {
  const minF = Math.max(Number(feeder.minFaultA) || 100, 1);
  const maxF = Math.max(Number(feeder.maxFaultA) || minF, minF);
  const ratio = maxF / minF;
  let minMarginMs = Infinity;
  let criticalFaultA = maxF;

  for (let k = 0; k < 15; k++) {
    const faultA = minF * Math.pow(ratio, k / 14);
    const tf = calcTripTimeSec(feeder, faultA);
    const tu = incomer ? calcTripTimeSec(incomer, faultA) : Infinity;
    let marginMs;
    if (!Number.isFinite(tf)) {
      marginMs = -9999;
    } else if (!Number.isFinite(tu)) {
      marginMs = 9999;
    } else {
      marginMs = (tu - tf) * 1000;
    }
    if (marginMs < minMarginMs) {
      minMarginMs = marginMs;
      criticalFaultA = faultA;
    }
  }

  const tMax = calcTripTimeSec(feeder, maxF);
  const sensitivity = Number((minF / Number(feeder.pickupA)).toFixed(2));
  const overloadRatio = Number((Number(feeder.pickupA) / Number(feeder.maxLoadA)).toFixed(2));
  const roundedMargin = Number.isFinite(minMarginMs) ? Math.round(minMarginMs) : -9999;
  const maxFaultTripMs = Number.isFinite(tMax) ? Math.round(tMax * 1000) : null;

  const issues = [];
  let status = 'PASS';

  if (Number(feeder.pickupA) < Number(feeder.maxLoadA) * 1.15) {
    status = 'FAIL';
    issues.push('启动电流低于 1.15 倍最大负荷');
  }
  if (minF / Number(feeder.pickupA) < 1.5) {
    status = 'FAIL';
    issues.push('末端短路灵敏度不足 1.5');
  }
  if (roundedMargin < 200) {
    status = 'FAIL';
    issues.push(`与上级进线配合裕度不足 200ms (${roundedMargin}ms)`);
  }
  if (!Number.isFinite(tMax) || tMax > Number(feeder.thermalLimitSec)) {
    status = 'FAIL';
    issues.push('首端最大故障动作时间超过热稳定限值');
  }

  if (status !== 'FAIL') {
    if (roundedMargin < 300) {
      status = 'WARN';
      issues.push(`配合裕度偏紧 (${roundedMargin}ms < 300ms)`);
    }
    if (minF / Number(feeder.pickupA) < 2.0) {
      status = 'WARN';
      issues.push(`末端灵敏度偏紧 (${sensitivity} < 2.0)`);
    }
  }

  return {
    feederId: feeder.id,
    minMarginMs: roundedMargin,
    criticalFaultA: Math.round(criticalFaultA),
    maxFaultTripMs,
    sensitivity,
    overloadRatio,
    status,
    issues,
  };
}

export function computeStationMatrix(station) {
  const incomerMap = new Map(station.incomers.map((inc) => [inc.id, inc]));
  const evalMap = new Map();
  const feeders = station.feeders;
  let crossChecks = 0;

  for (let i = 0; i < feeders.length; i++) {
    const f = feeders[i];
    const inc = incomerMap.get(f.upstreamId);
    evalMap.set(f.id, evaluateFeederProtection(f, inc));

    for (let j = 0; j < feeders.length; j++) {
      const other = feeders[j];
      const probeStart = Math.max(f.pickupA, other.pickupA) * 1.25;
      for (let s = 0; s < 64; s++) {
        const cur = probeStart * (1 + s * 0.3);
        const t1 = calcTripTimeSec(f, cur);
        const t2 = calcTripTimeSec(other, cur);
        if (Math.abs(t1 - t2) < 0.05) {
          crossChecks++;
        }
      }
    }
  }
  return { evalMap, crossChecks };
}

export function getCoreDeviceCatalog() {
  return CORE_DEVICE_CATALOG;
}

export function lookupCatalogDevice(deviceId, extraDevices = []) {
  if (catalogIndex.has(deviceId)) return catalogIndex.get(deviceId);
  return extraDevices.find((d) => d.id === deviceId) || CORE_DEVICE_CATALOG[0];
}

export function interpolateDeviceTimeSec(device, faultCurrentA) {
  if (!device || !Array.isArray(device.points) || device.points.length === 0) return Infinity;
  const pts = device.points;
  if (faultCurrentA < pts[0][0]) return Infinity;
  if (faultCurrentA >= pts[pts.length - 1][0]) return pts[pts.length - 1][2] / 1000;
  for (let i = 1; i < pts.length; i++) {
    const [i0, , t0] = pts[i - 1];
    const [i1, , t1] = pts[i];
    if (faultCurrentA >= i0 && faultCurrentA <= i1) {
      const u = (Math.log10(faultCurrentA) - Math.log10(i0)) / Math.max(1e-9, Math.log10(i1) - Math.log10(i0));
      const logT = Math.log10(Math.max(1, t0)) * (1 - u) + Math.log10(Math.max(1, t1)) * u;
      return Math.pow(10, logT) / 1000;
    }
  }
  return Infinity;
}

export function buildPlotSeries(feeder, incomer) {
  if (plottedSeriesCache.has(feeder.id)) {
    return plottedSeriesCache.get(feeder.id);
  }
  const currents = [];
  for (let k = 0; k < 90; k++) {
    currents.push(100 * Math.pow(200, k / 89));
  }
  const feederPts = currents
    .map((cur) => [cur, calcTripTimeSec(feeder, cur)])
    .filter(([, t]) => Number.isFinite(t) && t >= 0.01 && t <= 100);
  const incomerPts = incomer
    ? currents
        .map((cur) => [cur, calcTripTimeSec(incomer, cur)])
        .filter(([, t]) => Number.isFinite(t) && t >= 0.01 && t <= 100)
    : [];
  const evalResult = evaluateFeederProtection(feeder, incomer);
  const series = {
    feederSnapshot: {
      pickupA: feeder.pickupA,
      tms: feeder.tms,
      curveFamily: feeder.curveFamily,
      instMultiple: feeder.instMultiple,
    },
    feederPts,
    incomerPts,
    evalResult,
  };
  plottedSeriesCache.set(feeder.id, series);
  return series;
}

export function renderCoordinationSvg(series, feeder, refDevice, cursorFaultA) {
  const W = 760;
  const H = 340;
  const pad = { top: 22, right: 28, bottom: 42, left: 64 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;

  const minI = 100;
  const maxI = 20000;
  const minT = 0.01;
  const maxT = 100;

  const xOf = (cur) => {
    const clamped = Math.max(minI, Math.min(maxI, cur));
    return pad.left + ((Math.log10(clamped) - Math.log10(minI)) / (Math.log10(maxI) - Math.log10(minI))) * plotW;
  };
  const yOf = (sec) => {
    const clamped = Math.max(minT, Math.min(maxT, sec));
    return pad.top + plotH - ((Math.log10(clamped) - Math.log10(minT)) / (Math.log10(maxT) - Math.log10(minT))) * plotH;
  };

  const toPath = (pts) =>
    pts.map(([c, t], idx) => `${idx === 0 ? 'M' : 'L'}${xOf(c).toFixed(1)},${yOf(t).toFixed(1)}`).join(' ');

  const refPts = refDevice
    ? refDevice.points
        .map(([c, , maxMs]) => [c, maxMs / 1000])
        .filter(([c, t]) => c >= minI && c <= maxI && t >= minT && t <= maxT)
    : [];

  const gridX = [100, 200, 500, 1000, 2000, 5000, 10000, 20000];
  const gridY = [0.01, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 50, 100];

  const xLines = gridX
    .map(
      (v) =>
        `<line x1="${xOf(v).toFixed(1)}" y1="${pad.top}" x2="${xOf(v).toFixed(1)}" y2="${pad.top + plotH}" stroke="#e2e8f0" stroke-width="1"/>` +
        `<text x="${xOf(v).toFixed(1)}" y="${H - 16}" text-anchor="middle" fill="#475569" font-size="11">${v >= 1000 ? `${v / 1000}kA` : `${v}A`}</text>`
    )
    .join('');

  const yLines = gridY
    .map(
      (v) =>
        `<line x1="${pad.left}" y1="${yOf(v).toFixed(1)}" x2="${pad.left + plotW}" y2="${yOf(v).toFixed(1)}" stroke="#e2e8f0" stroke-width="1"/>` +
        `<text x="${pad.left - 8}" y="${(yOf(v) + 4).toFixed(1)}" text-anchor="end" fill="#475569" font-size="11">${v}s</text>`
    )
    .join('');

  const curX = xOf(cursorFaultA).toFixed(1);
  const minFX = xOf(feeder.minFaultA).toFixed(1);
  const maxFX = xOf(feeder.maxFaultA).toFixed(1);

  return `
    <svg class="tcc-svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="反时限保护配合曲线图">
      <rect x="${pad.left}" y="${pad.top}" width="${plotW}" height="${plotH}" fill="#ffffff" stroke="#cbd5e1"/>
      ${xLines}
      ${yLines}
      <line x1="${minFX}" y1="${pad.top}" x2="${minFX}" y2="${pad.top + plotH}" stroke="#94a3b8" stroke-dasharray="4 3"/>
      <line x1="${maxFX}" y1="${pad.top}" x2="${maxFX}" y2="${pad.top + plotH}" stroke="#64748b" stroke-dasharray="4 3"/>
      <line x1="${curX}" y1="${pad.top}" x2="${curX}" y2="${pad.top + plotH}" stroke="#0f766e" stroke-width="1.5"/>
      <path d="${toPath(series.incomerPts)}" fill="none" stroke="#d97706" stroke-width="2.5"/>
      <path d="${toPath(series.feederPts)}" fill="none" stroke="#2563eb" stroke-width="2.5"/>
      ${refPts.length > 1 ? `<path d="${toPath(refPts)}" fill="none" stroke="#059669" stroke-width="2" stroke-dasharray="6 4"/>` : ''}
      <text x="${W / 2}" y="${H - 2}" text-anchor="middle" fill="#334155" font-size="12">故障电流 I_f (对数刻度)</text>
      <text x="16" y="${H / 2}" text-anchor="middle" fill="#334155" font-size="12" transform="rotate(-90 16 ${H / 2})">动作时间 t (s)</text>
    </svg>
  `;
}
