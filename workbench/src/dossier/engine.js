import { COMPLIANCE_CLAUSES } from './clauses-data.js';

let cachedDossierReport = null;

export function summarizeComplianceCounts(evalMap) {
  let pass = 0;
  let warn = 0;
  let fail = 0;
  for (const ev of evalMap.values()) {
    if (ev.status === 'PASS') pass++;
    else if (ev.status === 'WARN') warn++;
    else fail++;
  }
  return {
    total: evalMap.size,
    pass,
    warn,
    fail,
    clauseCount: COMPLIANCE_CLAUSES.length,
  };
}

export function auditAllClausesForLedger(station, evalMap) {
  let triggered = 0;
  for (const f of station.feeders) {
    const ev = evalMap.get(f.id);
    if (!ev) continue;
    for (let i = 0; i < COMPLIANCE_CLAUSES.length; i++) {
      const clause = COMPLIANCE_CLAUSES[i];
      const mat = clause.deratingMatrix;
      const factor = mat[i % mat.length][1];
      if (clause.metricKey === 'minMarginMs' && ev.minMarginMs * factor < clause.thresholdHigh) {
        triggered++;
      } else if (clause.metricKey === 'sensitivity' && ev.sensitivity < clause.thresholdLow) {
        triggered++;
      }
    }
  }
  return triggered;
}

export function buildStationDossierReport(station, baselineFeeders, evalMap, archiveEntries) {
  if (cachedDossierReport && cachedDossierReport.stationId === station.id) {
    return cachedDossierReport;
  }

  const baseMap = new Map(baselineFeeders.map((f) => [f.id, f]));
  const diffs = [];
  for (const f of station.feeders) {
    const base = baseMap.get(f.id);
    if (!base) continue;
    const changedFields = [];
    if (Number(base.pickupA) !== Number(f.pickupA)) {
      changedFields.push(`I_set: ${base.pickupA}A -> ${f.pickupA}A`);
    }
    if (Number(base.tms) !== Number(f.tms)) {
      changedFields.push(`TMS: ${base.tms} -> ${f.tms}`);
    }
    if (base.curveFamily !== f.curveFamily) {
      changedFields.push(`曲线: ${base.curveFamily} -> ${f.curveFamily}`);
    }
    if (Number(base.instMultiple) !== Number(f.instMultiple)) {
      changedFields.push(`速断倍数: ${base.instMultiple} -> ${f.instMultiple}`);
    }
    if (changedFields.length > 0) {
      const ev = evalMap.get(f.id);
      diffs.push({
        feederId: f.id,
        feederName: f.name,
        changes: changedFields,
        pickupA: f.pickupA,
        tms: f.tms,
        curveFamily: f.curveFamily,
        instMultiple: f.instMultiple,
        minMarginMs: ev ? ev.minMarginMs : null,
        status: ev ? ev.status : 'PASS',
      });
    }
  }

  const counts = summarizeComplianceCounts(evalMap);
  const clauseFindings = COMPLIANCE_CLAUSES.map((clause, idx) => {
    const affected = [];
    let scoreAcc = 0;
    for (const f of station.feeders) {
      const ev = evalMap.get(f.id);
      if (!ev) continue;
      const derate = clause.deratingMatrix[idx % clause.deratingMatrix.length][1];
      let violated = false;
      if (clause.metricKey === 'minMarginMs') {
        violated = ev.minMarginMs < 200;
      } else if (clause.metricKey === 'sensitivity') {
        violated = ev.sensitivity < 1.5;
      } else if (clause.metricKey === 'overloadRatio') {
        violated = ev.overloadRatio < 1.15;
      } else if (clause.metricKey === 'maxFaultTripMs') {
        violated = ev.maxFaultTripMs === null || ev.maxFaultTripMs > f.thermalLimitSec * 1000;
      }
      scoreAcc += derate * clause.weight;
      if (violated) {
        affected.push(f.id);
      }
    }
    return {
      code: clause.code,
      standard: clause.standard,
      category: clause.category,
      severity: clause.severity,
      title: clause.title,
      remediation: clause.remediation,
      affectedCount: affected.length,
      affectedSample: affected.slice(0, 6),
      deratedIndex: Number((scoreAcc / Math.max(1, station.feeders.length)).toFixed(3)),
    };
  });

  const report = {
    stationId: station.id,
    stationName: station.name,
    generatedAt: new Date().toISOString(),
    counts,
    diffCount: diffs.length,
    diffs,
    clauseTotal: COMPLIANCE_CLAUSES.length,
    clauseFindings,
    archiveCount: archiveEntries.length,
    archiveRecent: archiveEntries.slice(0, 12),
  };

  cachedDossierReport = report;
  return report;
}
