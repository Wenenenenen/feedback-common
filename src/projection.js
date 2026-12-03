'use strict';
// Combined constraint projection (anchor + inter-ear phase difference together).
// All half spectra use channel-major flat Float64Arrays of length 2*T*B:
//   channel 0 block [0, T*B), channel 1 block [T*B, 2*T*B)
//   index (ch, t, k) = ch*T*B + t*B + k
// Magnitudes use the identical layout.

export const UNIT_EPS = 1e-12;

// D = i**q for q in 0..3 as [re, im].
const D_TABLE = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
];

// Per-bin constraint kinds:
//   0 free          1 anchor-L        2 anchor-R      3 anchor-both
//   4 pair only     5 pair+anchor-L   6 pair+anchor-R 7 pair+anchor-both
export function buildConstraintIndex(caseData) {
  const T = caseData.magnitudes.length;
  const B = (caseData.n >> 1) + 1;
  const kind = new Uint8Array(T * B);
  const qL = new Int8Array(T * B).fill(-1);
  const qR = new Int8Array(T * B).fill(-1);
  const qP = new Int8Array(T * B).fill(-1);
  const idx = (t, k) => t * B + k;

  for (const [t, ch, k, q] of (caseData.anchors || [])) {
    const j = idx(t, k);
    if (ch === 0) qL[j] = q; else qR[j] = q;
  }
  for (const [t, k, q] of (caseData.pairs || [])) {
    qP[idx(t, k)] = q;
  }
  for (let j = 0; j < T * B; j++) {
    const hasL = qL[j] >= 0;
    const hasR = qR[j] >= 0;
    const hasP = qP[j] >= 0;
    if (!hasP) kind[j] = (hasL ? 1 : 0) | (hasR ? 2 : 0);
    else kind[j] = 4 | (hasL ? 1 : 0) | (hasR ? 2 : 0);
  }
  return { kind, qL, qR, qP, T, B };
}

function unitPhase(re, im) {
  const mag = Math.hypot(re, im);
  if (mag < UNIT_EPS) return [1, 0];
  return [re / mag, im / mag];
}

function unitPhaseReal(re, im) {
  // DC/Nyquist: real phase only, +/-1; |z| < 1e-12 -> +1
  if (Math.hypot(re, im) < UNIT_EPS) return 1;
  return re >= 0 ? 1 : -1;
}

// Fill projected half spectrum pRe/pIm from current zRe/zIm and magnitudes.
// All four arrays share the channel-major layout described above.
export function projectSpectrum(ci, magFlat, zRe, zIm, pRe, pIm) {
  const { kind, qL, qR, qP, T, B } = ci;
  const half = B - 1;
  const block = T * B;
  let guardTripped = false;

  for (let t = 0; t < T; t++) {
    const frameBase = t * B;
    for (let k = 0; k < B; k++) {
      const j = frameBase + k;
      const iL = j;                 // channel 0
      const iR = block + j;         // channel 1
      const mL = magFlat[iL];
      const mR = magFlat[iR];
      const realOnly = k === 0 || k === half;
      const kd = kind[j];
      let phiLr, phiLi, phiRr, phiRi;

      if (kd >= 4) {
        // coupled bin: pair D present, resolved jointly with any anchors
        const [dr, di] = D_TABLE[qP[j]];
        const hasL = (kd & 1) !== 0;
        const hasR = (kd & 2) !== 0;
        if (hasL && hasR) {
          // double anchor (validation guarantees they agree with the pair)
          [phiLr, phiLi] = D_TABLE[qL[j]];
          [phiRr, phiRi] = D_TABLE[qR[j]];
        } else if (hasL) {
          [phiLr, phiLi] = D_TABLE[qL[j]];
          // phiR = phiL * D
          phiRr = phiLr * dr - phiLi * di;
          phiRi = phiLr * di + phiLi * dr;
        } else if (hasR) {
          [phiRr, phiRi] = D_TABLE[qR[j]];
          // phiL = phiR * conj(D)
          phiLr = phiRr * dr + phiRi * di;
          phiLi = phiRi * dr - phiRr * di;
        } else {
          // ML*zL + MR*conj(D)*zR
          const zLr = zRe[iL], zLi = zIm[iL];
          const zRr = zRe[iR], zRi = zIm[iR];
          // conj(D) = (dr, -di)
          const tR = mR * (zRr * dr + zRi * di);
          const tI = mR * (zRi * dr - zRr * di);
          const cR = mL * zLr + tR;
          const cI = mL * zLi + tI;
          [phiLr, phiLi] = unitPhase(cR, cI);
          phiRr = phiLr * dr - phiLi * di;
          phiRi = phiLr * di + phiLi * dr;
        }
        if (realOnly) {
          // prescribed phases must be real here; snap tiny numerical residue
          if (Math.abs(phiLi) > 1e-10 || Math.abs(phiRi) > 1e-10) {
            guardTripped = true;
            phiLr = unitPhaseReal(phiLr, phiLi); phiLi = 0;
            phiRr = unitPhaseReal(phiRr, phiRi); phiRi = 0;
          } else {
            phiLi = 0; phiRi = 0;
          }
        }
      } else {
        // uncoupled: each channel independently
        for (let ch = 0; ch < 2; ch++) {
          const i = ch === 0 ? iL : iR;
          const m = ch === 0 ? mL : mR;
          const qAnc = ch === 0 ? qL[j] : qR[j];
          let pr, pi;
          if (qAnc >= 0) {
            [pr, pi] = D_TABLE[qAnc];
            if (realOnly) pi = 0;
          } else if (realOnly) {
            pr = unitPhaseReal(zRe[i], zIm[i]);
            pi = 0;
          } else {
            [pr, pi] = unitPhase(zRe[i], zIm[i]);
          }
          if (ch === 0) { phiLr = pr; phiLi = pi; }
          else { phiRr = pr; phiRi = pi; }
        }
      }

      // zero magnitude keeps the prescribed unit phase conceptually,
      // but the coefficient itself is exactly zero (no NaN, constraint untouched).
      pRe[iL] = mL * phiLr;
      pIm[iL] = mL * phiLi;
      pRe[iR] = mR * phiRr;
      pIm[iR] = mR * phiRi;
      if (!Number.isFinite(pRe[iL]) || !Number.isFinite(pIm[iL]) ||
          !Number.isFinite(pRe[iR]) || !Number.isFinite(pIm[iR])) {
        guardTripped = true;
      }
    }
  }
  return guardTripped;
}
