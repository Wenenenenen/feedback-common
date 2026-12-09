import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rng = mulberry32(20261209);
const randInt = (lo, hi) => Math.floor(rng() * (hi - lo + 1)) + lo;
const pick = (arr) => arr[Math.floor(rng() * arr.length)];
const round = (v, digits = 3) => Number(v.toFixed(digits));

const CURVES = ['IEC_SI', 'IEC_VI', 'IEC_EI', 'IEEE_MI', 'IEEE_VI'];
const CT_RATIOS = ['200/5', '300/5', '400/5', '600/5', '800/5', '1200/5', '1500/5'];
const LINE_TYPES = ['主变出线', '工业专线', '市政环网', '配电干线', '泵站专线', '商业中心', '数据机房', '轨道牵引', '冷链园区', '储能并网'];

function generateCatalogDevices(count, prefix, startIdx) {
  const vendors = ['ABB-REF', 'SIEMENS-7SJ', 'NARI-PCS', 'SIFANG-CSC', 'SCHNEIDER-P5', 'GE-F650', 'EATON-BUSS', 'MERSEN-NH'];
  const categories = ['过流继电器', '限流熔断器', '塑壳断路器', '电机热模型', '主变热耐受'];
  const devices = [];
  for (let i = 0; i < count; i++) {
    const idx = startIdx + i;
    const vendor = vendors[idx % vendors.length];
    const category = categories[idx % categories.length];
    const ratedA = [63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250][idx % 14];
    const id = `${prefix}-${String(idx + 1).padStart(3, '0')}-${ratedA}A`;
    const baseK = 14 + rng() * 68;
    const expP = 0.85 + rng() * 1.35;
    const floorMs = 14 + rng() * 32;
    const points = [];
    for (let k = 0; k < 54; k++) {
      const ratio = 1.12 * Math.pow(18.5, k / 53);
      const currentA = round(ratedA * ratio, 2);
      const jitter = 0.94 + rng() * 0.12;
      const minMs = round(floorMs + (baseK * 1000 * jitter) / Math.pow(ratio - 0.92, expP), 2);
      const spread = 1.08 + rng() * 0.19;
      const maxMs = round(minMs * spread, 2);
      const i2t = round((currentA * currentA * minMs) / 1e6, 3);
      points.push([currentA, minMs, maxMs, i2t]);
    }
    devices.push({
      id,
      name: `${vendor} ${category} ${ratedA}A`,
      vendor,
      category,
      ratedA,
      voltageKv: pick([10, 10, 35, 110]),
      tolerancePct: round(3.5 + rng() * 6.5, 2),
      thermalConstK: round(42 + rng() * 115, 2),
      breakingKa: round(16 + rng() * 24, 1),
      points,
    });
  }
  return devices;
}

function generateClauses(count) {
  const standards = ['GB-50062', 'DLT-584', 'IEC-60255', 'GB-14285', 'DLT-559'];
  const categories = ['灵敏度校核', '级差配合', '热稳定限值', '过负荷躲过', 'CT饱和校验', '速断整定'];
  const severities = ['mandatory', 'advisory', 'recommended'];
  const clauses = [];
  for (let i = 0; i < count; i++) {
    const std = standards[i % standards.length];
    const sec = `${Math.floor(i / 15) + 3}.${(i % 9) + 1}.${(i % 5) + 1}`;
    const code = `${std}-${sec}-${String(i + 1).padStart(3, '0')}`;
    const category = categories[i % categories.length];
    const severity = severities[i % severities.length];
    const deratingMatrix = [];
    for (let j = 0; j < 52; j++) {
      const tempC = -10 + j * 1.25;
      const factor = round(0.72 + rng() * 0.36, 4);
      const burdenOhm = round(0.15 + rng() * 2.85, 4);
      const marginBiasMs = round(-18 + rng() * 72, 2);
      deratingMatrix.push([round(tempC, 2), factor, burdenOhm, marginBiasMs]);
    }
    clauses.push({
      code,
      standard: std,
      category,
      severity,
      title: `${std} 第${sec}条 ${category}技术核验项 #${i + 1}`,
      metricKey: pick(['minMarginMs', 'sensitivity', 'overloadRatio', 'maxFaultTripMs']),
      thresholdLow: round(1.1 + rng() * 0.9, 3),
      thresholdHigh: round(180 + rng() * 140, 2),
      weight: round(0.5 + rng() * 2.5, 2),
      remediation: `核对${category}定值，必要时调整时间系数 TMS 或启动电流 I_set 并复核上级进线级差。`,
      deratingMatrix,
    });
  }
  return clauses;
}

function generateStation({ id, name, voltageLevel, prefix, feederCount, busCount, coreDeviceIds }) {
  const incomers = [];
  for (let b = 0; b < busCount; b++) {
    const incId = `INC-${prefix}${String(b + 1).padStart(2, '0')}`;
    incomers.push({
      id: incId,
      name: `${voltageLevel} 第${b + 1}段进线开关`,
      bus: `${voltageLevel} #${b + 1}母线`,
      pickupA: 1000 + (b % 3) * 100,
      tms: round(0.38 + (b % 3) * 0.03, 2),
      curveFamily: 'IEC_SI',
      instMultiple: 12,
      ctRatio: '1500/5',
    });
  }

  const feeders = [];
  for (let i = 0; i < feederCount; i++) {
    const numStr = feederCount >= 100 ? String(i + 1).padStart(3, '0') : String(i + 1).padStart(2, '0');
    const fid = `${prefix}-${numStr}`;
    const inc = incomers[i % incomers.length];
    const maxLoadA = i === 3 ? 320 : randInt(220, 420);
    let pickupA = Math.round((maxLoadA * (1.28 + rng() * 0.22)) / 10) * 10;
    let tms = round(0.16 + rng() * 0.14, 2);
    let curveFamily = CURVES[i % 3];
    let instMultiple = pick([7, 8, 9, 10]);
    let minFaultA = Math.round((pickupA * (2.3 + rng() * 1.4)) / 50) * 50;
    let maxFaultA = Math.round((minFaultA * (2.1 + rng() * 0.9)) / 100) * 100;
    let thermalLimitSec = round(1.3 + rng() * 0.9, 2);

    if (i === 3) {
      pickupA = 420;
      tms = 0.44;
      curveFamily = 'IEC_SI';
      instMultiple = 16;
      minFaultA = 2000;
      maxFaultA = 5600;
      thermalLimitSec = 1.85;
    } else if (i % 11 === 5) {
      tms = 0.42;
      curveFamily = 'IEC_SI';
    } else if (i % 13 === 7) {
      minFaultA = Math.round(pickupA * 1.42);
    }

    feeders.push({
      id: fid,
      name: `${LINE_TYPES[i % LINE_TYPES.length]}${numStr}回`,
      bus: inc.bus,
      upstreamId: inc.id,
      bay: `开关柜 ${prefix}G-${numStr}`,
      voltageKv: Number(voltageLevel.replace(/\D/g, '')) || 10,
      ctRatio: CT_RATIOS[i % CT_RATIOS.length],
      maxLoadA,
      minFaultA,
      maxFaultA,
      thermalLimitSec,
      pickupA,
      tms,
      curveFamily,
      instMultiple,
      refDeviceId: coreDeviceIds[i % coreDeviceIds.length],
      notes: `投运编号 ${id.toUpperCase()}-${numStr}，双回备自投联锁正常。`,
      lastReviewedAt: `2026-11-${String((i % 25) + 1).padStart(2, '0')}`,
    });
  }

  return { id, name, voltageLevel, incomers, feeders };
}

function generateArchives(stations) {
  const archives = {};
  for (const st of stations) {
    const entries = [];
    for (const f of st.feeders) {
      for (let rev = 1; rev <= 6; rev++) {
        entries.push({
          feederId: f.id,
          revision: `R2026.${rev}`,
          date: `2026-0${rev}-15`,
          engineer: `整定员-${(rev % 5) + 1}`,
          pickupA: Math.round(f.pickupA * (0.94 + rng() * 0.12)),
          tms: round(Math.max(0.08, f.tms + (rng() - 0.5) * 0.08), 2),
          curveFamily: f.curveFamily,
          instMultiple: f.instMultiple,
          auditHash: Math.floor(rng() * 0xffffffff).toString(16).padStart(8, '0'),
          note: `第${rev}次运行方式校核归档，母线短路容量修正系数 ${round(0.92 + rng() * 0.16, 3)}`,
        });
      }
    }
    archives[st.id] = entries;
  }
  return archives;
}

const coreDevices = generateCatalogDevices(340, 'DEV', 0);
const extendedFuses = generateCatalogDevices(80, 'FUSE', 340);
const clauses = generateClauses(300);

const coreDeviceIds = coreDevices.map((d) => d.id);
const east = generateStation({
  id: 'east-110kv',
  name: '东郊 110kV 变电站',
  voltageLevel: '10kV',
  prefix: 'E',
  feederCount: 16,
  busCount: 2,
  coreDeviceIds,
});
const plant = generateStation({
  id: 'plant-35kv',
  name: '化纤厂 35kV 配电站',
  voltageLevel: '35kV',
  prefix: 'P',
  feederCount: 48,
  busCount: 4,
  coreDeviceIds,
});
const metro = generateStation({
  id: 'metro-220kv',
  name: '城北 220kV 枢纽站',
  voltageLevel: '110kV',
  prefix: 'M',
  feederCount: 240,
  busCount: 12,
  coreDeviceIds,
});

const archives = generateArchives([east, plant, metro]);

fs.writeFileSync(
  path.join(ROOT, 'src/curve/catalog-data.js'),
  `export const CORE_DEVICE_CATALOG = ${JSON.stringify(coreDevices)};\n`,
  'utf8'
);

fs.writeFileSync(
  path.join(ROOT, 'src/curve/extended-data.js'),
  `export const EXTENDED_DEVICES = ${JSON.stringify(extendedFuses)};\n`,
  'utf8'
);

fs.writeFileSync(
  path.join(ROOT, 'src/dossier/clauses-data.js'),
  `export const COMPLIANCE_CLAUSES = ${JSON.stringify(clauses)};\n`,
  'utf8'
);

const dossierTemplates = {
  version: '2026.12',
  signoffRoles: ['整定计算专责', '继电保护班长', '调控运行审核', '分管总工批准'],
  sections: clauses.slice(0, 100).map((c, idx) => ({
    sectionId: `SEC-${String(idx + 1).padStart(3, '0')}`,
    clauseCode: c.code,
    heading: c.title,
    checklist: c.deratingMatrix.slice(0, 14),
  })),
};
fs.writeFileSync(
  path.join(ROOT, 'src/dossier/templates-data.js'),
  `export const DOSSIER_TEMPLATES = ${JSON.stringify(dossierTemplates)};\n`,
  'utf8'
);

fs.writeFileSync(path.join(ROOT, 'src/data/east-110kv.json'), JSON.stringify(east), 'utf8');
fs.writeFileSync(path.join(ROOT, 'src/data/plant-35kv.json'), JSON.stringify(plant), 'utf8');
fs.writeFileSync(path.join(ROOT, 'src/data/metro-220kv.json'), JSON.stringify(metro), 'utf8');
fs.writeFileSync(path.join(ROOT, 'src/data/archive-history.json'), JSON.stringify(archives), 'utf8');

console.log(
  `Generated datasets: coreDevices=${coreDevices.length}, extendedFuses=${extendedFuses.length}, clauses=${clauses.length}, stations=3(16/48/240)`
);
