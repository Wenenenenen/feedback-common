'use strict';
// Structural validation per guide.txt. Throws CaseError located to [frame, bin].

export class CaseError extends Error {
  constructor(message, loc) {
    super(message);
    this.name = 'CaseError';
    this.loc = loc || null;
  }
}

export function frameStarts(length, n) {
  const h = n >> 2;
  const starts = [];
  for (let t = 0; ; t++) {
    const s = t * h + h - n;
    if (s >= length) break;
    starts.push(s);
  }
  return starts;
}

export function validateCase(caseData) {
  const d = caseData;
  if (!d || typeof d !== 'object') throw new CaseError('case must be an object');
  const n = d.n;
  if (n !== 256 && n !== 512 && n !== 1024) {
    throw new CaseError(`unsupported n=${n} (want 256/512/1024)`);
  }
  const length = d.length;
  if (!Number.isInteger(length) || length <= 0) {
    throw new CaseError(`length must be a positive integer, got ${length}`);
  }
  const half = n >> 1;
  const mags = d.magnitudes;
  if (!Array.isArray(mags)) throw new CaseError('magnitudes must be an array');
  if (mags.length > 2400) {
    throw new CaseError(`frame count ${mags.length} exceeds the 2400 limit`,
      { frame: mags.length });
  }
  const starts = frameStarts(length, n);
  if (mags.length !== starts.length) {
    throw new CaseError(
      `frame count ${mags.length} != framing rule ${starts.length} (length=${length}, n=${n})`);
  }
  for (let t = 0; t < mags.length; t++) {
    const frame = mags[t];
    if (!Array.isArray(frame) || frame.length !== 2) {
      throw new CaseError(`frame ${t}: expected 2 channels`, { frame: t });
    }
    for (let ch = 0; ch < 2; ch++) {
      const spec = frame[ch];
      if (!Array.isArray(spec) || spec.length !== half + 1) {
        throw new CaseError(
          `frame ${t} ch ${ch}: ${spec ? spec.length : 0} bins != ${half + 1}`,
          { frame: t, bin: 0, channel: ch });
      }
      for (let k = 0; k <= half; k++) {
        const v = spec[k];
        if (typeof v !== 'number' || !Number.isFinite(v)) {
          throw new CaseError(`frame ${t} ch ${ch} bin ${k}: non-finite magnitude`,
            { frame: t, bin: k, channel: ch });
        }
        if (v < 0) {
          throw new CaseError(`frame ${t} ch ${ch} bin ${k}: negative magnitude`,
            { frame: t, bin: k, channel: ch });
        }
      }
    }
  }

  const anchors = Array.isArray(d.anchors) ? d.anchors : [];
  const pairs = Array.isArray(d.pairs) ? d.pairs : [];
  const tCount = mags.length;
  const seenAnchor = new Set();
  for (const a of anchors) {
    if (!Array.isArray(a) || a.length !== 4) {
      throw new CaseError(`anchor must be [t,ch,k,q], got ${JSON.stringify(a)}`);
    }
    const [t, ch, k, q] = a;
    const key = `${t}|${ch}|${k}`;
    if (seenAnchor.has(key)) {
      throw new CaseError(`duplicate anchor at frame ${t} ch ${ch} bin ${k}`,
        { frame: t, bin: k, channel: ch });
    }
    seenAnchor.add(key);
    if (!Number.isInteger(t) || t < 0 || t >= tCount) {
      throw new CaseError(`anchor frame ${t} out of range`, { frame: t, bin: k });
    }
    if (ch !== 0 && ch !== 1) {
      throw new CaseError(`anchor frame ${t} bin ${k}: bad channel ${ch}`,
        { frame: t, bin: k, channel: ch });
    }
    if (!Number.isInteger(k) || k < 0 || k > half) {
      throw new CaseError(`anchor frame ${t} ch ${ch}: bin ${k} out of range`,
        { frame: t, bin: k, channel: ch });
    }
    if (!Number.isInteger(q) || q < 0 || q > 3) {
      throw new CaseError(`anchor frame ${t} ch ${ch} bin ${k}: bad q ${q}`,
        { frame: t, bin: k, channel: ch });
    }
    if ((k === 0 || k === half) && q % 2 === 1) {
      throw new CaseError(
        `anchor frame ${t} ch ${ch} bin ${k}: DC/Nyquist requires real phase (even q)`,
        { frame: t, bin: k, channel: ch });
    }
  }

  const seenPair = new Set();
  for (const p of pairs) {
    if (!Array.isArray(p) || p.length !== 3) {
      throw new CaseError(`pair must be [t,k,q], got ${JSON.stringify(p)}`);
    }
    const [t, k, q] = p;
    const key = `${t}|${k}`;
    if (seenPair.has(key)) {
      throw new CaseError(`duplicate pair at frame ${t} bin ${k}`, { frame: t, bin: k });
    }
    seenPair.add(key);
    if (!Number.isInteger(t) || t < 0 || t >= tCount) {
      throw new CaseError(`pair frame ${t} out of range`, { frame: t, bin: k });
    }
    if (!Number.isInteger(k) || k < 0 || k > half) {
      throw new CaseError(`pair frame ${t}: bin ${k} out of range`, { frame: t, bin: k });
    }
    if (!Number.isInteger(q) || q < 0 || q > 3) {
      throw new CaseError(`pair frame ${t} bin ${k}: bad q ${q}`, { frame: t, bin: k });
    }
    if ((k === 0 || k === half) && q % 2 === 1) {
      throw new CaseError(
        `pair frame ${t} bin ${k}: DC/Nyquist requires real D (even q)`,
        { frame: t, bin: k });
    }
  }

  // double anchor vs pair agreement: (qR - qL) mod 4 == q
  const anchorAt = new Map();
  for (const [t, ch, k, q] of anchors) anchorAt.set(`${t}|${ch}|${k}`, q);
  for (const [t, k, q] of pairs) {
    const ql = anchorAt.get(`${t}|0|${k}`);
    const qr = anchorAt.get(`${t}|1|${k}`);
    if (ql !== undefined && qr !== undefined && (((qr - ql) % 4) + 4) % 4 !== q) {
      throw new CaseError(
        `conflict at frame ${t} bin ${k}: double anchors qL=${ql}, qR=${qr} disagree with pair q=${q}`,
        { frame: t, bin: k });
    }
  }
  return { starts };
}
