import { COMPLIANCE_CLAUSES } from './clauses-data.js';
import { buildStationDossierReport } from './engine.js';

// Kept in its own module so the clause library only loads on the dossier route.
export function buildLiveDossierReport(station, baselineFeeders, evalMap, archiveEntries) {
  return buildStationDossierReport(station, baselineFeeders, evalMap, archiveEntries, COMPLIANCE_CLAUSES);
}

export { COMPLIANCE_CLAUSES };
