// CSV export for the pore lifecycle. Pure string builders so they can be
// unit-tested in Node and reused by the browser without DOM dependencies.

function csvField(value) {
  if (value === null || value === undefined) return '';
  const s = String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function csvRow(fields) {
  return fields.map(csvField).join(',') + '\r\n';
}

// pore.peakArea is tracked; area at a specific frame is computed by the UI
// via poreRegion when needed. These tables report lifecycle facts only.
export function birthTable(model) {
  const { pores, width } = model;
  let out = csvRow(['pore_id', 'birth_level', 'birth_level_index', 'birth_row', 'birth_col', 'peak_area']);
  for (let id = 1; id < pores.length; id++) {
    const p = pores[id];
    const row = (p.birthCell / width) | 0;
    const col = p.birthCell % width;
    out += csvRow([p.id, p.birthLevel, p.birthLevelIndex, row, col, p.peakArea]);
  }
  return out;
}

export function deathTable(model) {
  const { pores } = model;
  let out = csvRow(['pore_id', 'death_level', 'death_level_index', 'death_reason']);
  for (let id = 1; id < pores.length; id++) {
    const p = pores[id];
    if (p.deathLevel === null) continue;
    out += csvRow([p.id, p.deathLevel, p.deathLevelIndex, reasonLabel(p.deathReason)]);
  }
  return out;
}

export function absorbTable(model) {
  const { pores } = model;
  let out = csvRow(['pore_id', 'absorbed_by', 'absorb_level', 'absorb_level_index']);
  for (let id = 1; id < pores.length; id++) {
    const p = pores[id];
    if (p.absorbedBy === null) continue;
    out += csvRow([p.id, p.absorbedBy, p.absorbedAtLevel, p.absorbedAtLevelIndex]);
  }
  return out;
}

// External termination reasons, one row per pore that died by reaching the
// exterior (image border or a mask gap).
export function externalTerminationTable(model) {
  const { pores } = model;
  let out = csvRow(['pore_id', 'termination_level', 'termination_level_index', 'reason']);
  for (let id = 1; id < pores.length; id++) {
    const p = pores[id];
    if (p.deathLevel === null) continue;
    out += csvRow([p.id, p.deathLevel, p.deathLevelIndex, reasonLabel(p.deathReason)]);
  }
  return out;
}

export function reasonLabel(reason) {
  if (reason === 'border') return 'image-border';
  if (reason === 'mask-gap') return 'mask-gap';
  return reason ?? '';
}

// One combined ledger: every pore with its full fate on a single row.
export function fullLedger(model) {
  const { pores, width } = model;
  let out = csvRow([
    'pore_id', 'birth_level', 'birth_row', 'birth_col', 'peak_area',
    'end_state', 'end_level', 'absorbed_by', 'termination_reason',
  ]);
  for (let id = 1; id < pores.length; id++) {
    const p = pores[id];
    const row = (p.birthCell / width) | 0;
    const col = p.birthCell % width;
    let endState, endLevel, terminationReason;
    if (p.deathLevel !== null) {
      endState = 'external-death';
      endLevel = p.deathLevel;
      terminationReason = reasonLabel(p.deathReason);
    } else if (p.absorbedBy !== null) {
      endState = 'absorbed';
      endLevel = p.absorbedAtLevel;
      terminationReason = '';
    } else {
      endState = 'alive';
      endLevel = '';
      terminationReason = '';
    }
    out += csvRow([p.id, p.birthLevel, row, col, p.peakArea, endState, endLevel, p.absorbedBy ?? '', terminationReason]);
  }
  return out;
}
