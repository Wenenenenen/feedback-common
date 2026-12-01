/* Core DSP: Levinson-Durbin, Chebyshev LSF root finding, LSF<->LPC, Schur-Cohn.
   Every numerical routine here is hand-implemented; no LPC / root-finding libs. */
var VC = globalThis.VC || (globalThis.VC = {});

(function (NS) {
  "use strict";

  const FS = 16000;
  const FRAME = 320; // 20 ms
  const HOP = 160;   // 10 ms
  const SUBFRAMES = 4;
  const SUB = HOP / SUBFRAMES; // 40
  const PREEMPH = 0.97;
  const LSF_MIN_GAP = 0.015; // rad
  const SILENCE_R0 = 1e-12;
  const ROOT_TOL_RAD = 1e-7;

  const HAMMING = new Float64Array(FRAME);
  for (let n = 0; n < FRAME; n++) {
    HAMMING[n] = 0.54 - 0.46 * Math.cos((2 * Math.PI * n) / (FRAME - 1));
  }

  function frameCount(lengthSamples) {
    return Math.max(1, Math.ceil(lengthSamples / HOP));
  }

  /** Pull frame t (zero padded), optionally windowed, from a full-length buffer. */
  function getFrame(buf, t, windowed, out) {
    const s = new Float64Array(out || new Float64Array(FRAME));
    const start = t * HOP;
    for (let n = 0; n < FRAME; n++) {
      const v = start + n < buf.length ? buf[start + n] : 0;
      s[n] = windowed ? v * HAMMING[n] : v;
    }
    return s;
  }

  function autocorrelation(s, p) {
    const R = new Float64Array(p + 1);
    for (let k = 0; k <= p; k++) {
      let acc = 0;
    for (let n = 0; n + k < FRAME; n++) acc += s[n] * s[n + k];
      R[k] = acc;
    }
    return R;
  }

  /** Levinson-Durbin. Returns a[0..p] (a[0]=1), residual energy E and reflection coeffs. */
  function levinsonDurbin(R, p) {
    const a = new Float64Array(p + 1);
    const k = new Float64Array(p + 1);
    a[0] = 1;
    let E = R[0];
    for (let i = 1; i <= p; i++) {
      let s = R[i];
      for (let j = 1; j < i; j++) s += a[j] * R[i - j];
      const ki = -s / E;
      // in-place update a'[j] = a[j] + ki*a[i-j]
      for (let j = 1; j <= i >> 1; j++) {
        const aj = a[j];
        const am = a[i - j];
        a[j] = aj + ki * am;
        if (i - j !== j) a[i - j] = am + ki * aj;
      }
      a[i] = ki;
      k[i] = ki;
      E = (1 - ki * ki) * E;
    }
    return { a, E, k };
  }
  /**
  /**
   * Build the degree-m bracket polynomials of P' and Q' in x = cos(omega).
   * P(z) = A(z) + z^{-(p+1)} A(z^{-1}), divided by (1 + z^{-1});
   * Q(z) = A(z) - z^{-(p+1)} A(z^{-1}), divided by (1 - z^{-1}).
   * Both division results are palindromic degree-p polynomials (coefficient at
   * the highest index equals the lowest). On the unit circle a palindrome
   * satisfies pal(w) = cos(mw) * R(x) with m = p/2 and
   *   R(x) = pal[m] + 2 sum_{j=0..m-1} pal[j] T_{m-j}(x).
   * R is degree m in x and its m roots inside (-1,1) are exactly the LSFs; the
   * cos(mw) factor carries only the removed endpoint-factor artifacts.
   * Returns monomial coefficients (ascending powers) for the two R polynomials.
   */
  function lpcToChebSeries(a, p) {
    const m = p >> 1;
    const P = new Float64Array(p + 2);
    const Q = new Float64Array(p + 2);
    for (let j = 0; j <= p + 1; j++) {
      const aj = j <= p ? a[j] : 0;
      const rev = p + 1 - j;
      const ar = rev >= 0 && rev <= p ? a[rev] : 0;
      P[j] = aj + ar;
      Q[j] = aj - ar;
    }
    // (1+z^-1) D = P: P_j = d_j + d_{j-1}, d_{-1}=0 -> d_j = P_j - d_{j-1}.
    const d = new Float64Array(p + 1);
    for (let j = 0; j <= p; j++) d[j] = P[j] - (j >= 1 ? d[j - 1] : 0);
    // (1-z^-1) C = Q: Q_j = c_j - c_{j-1}, c_{-1}=0 -> c_j = Q_j + c_{j-1}.
    const c = new Float64Array(p + 1);
    for (let j = 0; j <= p; j++) c[j] = Q[j] + (j >= 1 ? c[j - 1] : 0);

    // First-kind Chebyshev T_k(x) monomial table up to degree m.
    const T = [[1]];
    if (m >= 1) T.push([0, 1]);
    for (let k = 2; k <= m; k++) {
      const t = new Float64Array(k + 1);
      for (let i = 0; i < T[k - 1].length; i++) t[i + 1] += 2 * T[k - 1][i];
      for (let i = 0; i < T[k - 2].length; i++) t[i] -= T[k - 2][i];
      T.push(Array.from(t));
    }
    const build = (pal) => {
      const r = new Float64Array(m + 1);
      const t0 = T[0];
      for (let i = 0; i < t0.length; i++) r[i] += pal[m] * t0[i];
      for (let j = 0; j < m; j++) {
        const t = T[m - j];
        for (let i = 0; i < t.length; i++) r[i] += 2 * pal[j] * t[i];
      }
      return r;
    };
    return { fP: build(d), fQ: build(c) };
  }
  /** Evaluate monomial poly (ascending powers) by Horner. */
  function evalMono(poly, x) {
    let v = 0;
    for (let i = poly.length - 1; i >= 0; i--) v = v * x + poly[i];
    return v;
  }

  /**
   * All roots of a degree-m monomial polynomial (ascending coefficients) that
   * lie in x in (-1,1), returned as omega = arccos(x) sorted ascending.
   * Classical Sturm chain (F, F prime, negative polynomial remainders) gives
   * exact per-interval root counts, so tangent/double crossings are isolated.
   * Iterative explicit-stack isolation; 56 bisections reach ~1e-17 in x, well
   * beyond the 1e-7 rad omega requirement.
   */
  function chebRootsOmega(poly, m) {
    const F = Float64Array.from(poly);
    const Fp = new Float64Array(m);
    for (let i = 1; i <= m; i++) Fp[i - 1] = i * F[i];

    function polyDiv(num, den) {
      let r = Float64Array.from(num);
      const q = new Float64Array(Math.max(0, num.length - den.length + 1));
      const lead = den[den.length - 1];
      while (r.length >= den.length) {
        const factor = r[r.length - 1] / lead;
        const shift = r.length - den.length;
        q[shift] = factor;
        for (let i = 0; i < den.length; i++) r[shift + i] -= factor * den[i];
        let ln = r.length;
        while (ln > 1 && Math.abs(r[ln - 1]) < 1e-300) ln--;
        r = r.subarray(0, ln);
      }
      return Float64Array.from(r);
    }

    const chain = [F, Fp];
    while (chain[chain.length - 1].length > 1 && chain.length <= m + 2) {
      const r = polyDiv(chain[chain.length - 2], chain[chain.length - 1]);
      const neg = new Float64Array(r.length);
      for (let i = 0; i < r.length; i++) neg[i] = -r[i];
      chain.push(neg);
    }
    const chainLen = chain.length;
    function signChangesAt(x) {
      let c = 0, last = 0;
      for (let ci = 0; ci < chainLen; ci++) {
        const v = evalMono(chain[ci], x);
        if (v > 0) { if (last < 0) c++; last = 1; }
        else if (v < 0) { if (last > 0) c++; last = -1; }
      }
      return c;
    }

    const rootsX = [];
    const EPS = 1e-15;
    const stack = [[-1 + EPS, 1 - EPS]];
    while (stack.length) {
      const [xLo, xHi] = stack.pop();
      const n = signChangesAt(xLo) - signChangesAt(xHi);
      if (n <= 0) continue;
      if (n === 1) {
        let lo = xLo, hi = xHi, flo = evalMono(F, lo);
        for (let it = 0; it < 56; it++) {
          const mid = 0.5 * (lo + hi);
          const fm = evalMono(F, mid);
          if (fm === 0) { lo = hi = mid; break; }
          if ((flo < 0 && fm < 0) || (flo > 0 && fm > 0)) { lo = mid; flo = fm; }
          else hi = mid;
        }
        rootsX.push(0.5 * (lo + hi));
      } else {
        const mid = 0.5 * (xLo + xHi);
        stack.push([xLo, mid]);
        stack.push([mid, xHi]);
      }
    }
    rootsX.sort((a, b) => b - a);
    const out = [];
    for (const x of rootsX) {
      const w = Math.acos(Math.max(-1, Math.min(1, x)));
      if (w > 1e-9 && w < Math.PI - 1e-9 && (!out.length || w - out[out.length - 1] > 1e-10)) out.push(w);
    }
    return out;
  }


  function neutralLsf(p) {
    const w = new Float64Array(p);
    for (let k = 0; k < p; k++) w[k] = ((k + 1) * Math.PI) / (p + 1);
    return w;
  }

  /** Full analysis: windowed frame samples -> strictly interlaced LSF in (0, pi). */
  function lpcToLsf(a, p) {
    const m = p >> 1;
    const { fP, fQ } = lpcToChebSeries(a, p);
    // Each degree-m bracket has exactly m roots inside x in (-1,1) for stable A.
    const rP = chebRootsOmega(fP, m); // odd-indexed LSF
    const rQ = chebRootsOmega(fQ, m); // even-indexed LSF
    if (rP.length !== m || rQ.length !== m) return null;
    const merged = [];
    let i = 0, j = 0;
    while (i < rP.length || j < rQ.length) {
      if (j >= rQ.length || (i < rP.length && rP[i] < rQ[j])) merged.push([rP[i++], 0]);
      else merged.push([rQ[j++], 1]);
    }
    // verify strict interlacing P,Q,P,Q,...
    for (let k = 0; k < merged.length; k++) {
      if (merged[k][1] !== (k & 1)) return null;
      if (k > 0 && !(merged[k][0] > merged[k - 1][0])) return null;
    }
    const w = new Float64Array(p);
    for (let k = 0; k < p; k++) w[k] = merged[k][0];
    return w;
  }

  /** LSF -> LPC via factor products P(z), Q(z), A = (P+Q)/2. */
  function lsfToLpc(omega, p) {
    const m = p >> 1;
    // Multiply quadratic factors (1 - 2cos(w) z^-1 + z^-2), then the endpoint
    // factor (1 + z^-1) for P (odd-indexed LSF) or (1 - z^-1) for Q (even).
    function product(signConst, parity) {
      let poly = [1];
      for (let j = 0; j < m; j++) {
        const quad = [1, -2 * Math.cos(omega[2 * j + parity]), 1];
        const next = new Float64Array(poly.length + 2);
        for (let u = 0; u < poly.length; u++) {
          for (let v = 0; v < 3; v++) next[u + v] += poly[u] * quad[v];
        }
        poly = Array.from(next);
      }
      const out = new Float64Array(p + 2);
      for (let k = 0; k < poly.length; k++) {
        out[k] += poly[k];
        out[k + 1] += signConst * poly[k];
      }
      return out;
    }
    const P = product(1, 0);
    const Q = product(-1, 1);
    const a = new Float64Array(p + 1);
    for (let k = 0; k <= p; k++) a[k] = 0.5 * (P[k] + Q[k]);
    return a;
  }

  /**
   * Schur-Cohn reduced recursion (Jury stability criterion).
   * Returns reflection coefficients k_1..k_p; stable iff all |k| < 1.
   */
  function schurCohn(a, p) {
    const ks = new Float64Array(p + 1);
    let cur = Float64Array.from(a);
    let n = p;
    while (n >= 1) {
      const kn = cur[n];
      ks[n] = kn;
      if (!(Math.abs(kn) < 1)) break;
      const next = new Float64Array(n);
      const den = 1 - kn * kn;
      for (let k = 0; k < n; k++) {
        next[k] = (cur[k] - kn * cur[n - k]) / den;
      }
      cur = next;
      n--;
    }
    return ks;
  }

  function isStable(a, p) {
    const ks = schurCohn(a, p);
    for (let i = 1; i <= p; i++) if (!(Math.abs(ks[i]) < 1) || !Number.isFinite(ks[i])) return false;
    return true;
  }

  /** Order-preserving minimum-gap clamp into [delta, pi-delta], two-pass push. */
  function clampLsf(omega, p, delta = LSF_MIN_GAP) {
    const w = Float64Array.from(omega);
    w[0] = Math.max(w[0], delta);
    for (let k = 1; k < p; k++) w[k] = Math.max(w[k], w[k - 1] + delta);
    if (w[p - 1] > Math.PI - delta) {
      w[p - 1] = Math.PI - delta;
      for (let k = p - 2; k >= 0; k--) w[k] = Math.min(w[k], w[k + 1] - delta);
    }
    return w;
  }

  /** Formant warp: w' = pi * (w/pi)^(1/warp), warp in [0.6, 1.5]. */
  function warpLsf(omega, p, warp) {
    const out = new Float64Array(p);
    for (let k = 0; k < p; k++) {
      out[k] = Math.PI * Math.pow(omega[k] / Math.PI, 1 / warp);
    }
    return out;
  }

  function mixLsf(omegaA, omegaB, p, morph) {
    const out = new Float64Array(p);
    for (let k = 0; k < p; k++) out[k] = (1 - morph) * omegaA[k] + morph * omegaB[k];
    return out;
  }

  /** Regularized autocorrelation per convention section 2. */
  function regularizedR(R, p) {
    const out = Float64Array.from(R);
    out[0] *= 1.0001;
    for (let k = 1; k <= p; k++) {
      const v = (2 * Math.PI * 60 * k) / FS;
      out[k] *= Math.exp(-0.5 * v * v);
    }
    return out;
  }

  /** Pitch estimate on a raw pre-emphasized frame; lag 0 means unvoiced. */
  function estimatePitch(frame) {
    let e = 0;
    for (let n = 0; n < FRAME; n++) e += frame[n] * frame[n];
    if (e < 1e-9) return { voiced: false, lag: 0 };
    let best = 0, bestScore = 0.35;
    for (let lag = 20; lag <= 240 && lag < FRAME; lag++) {
      let num = 0, eLag = 0;
      for (let n = lag; n < FRAME; n++) {
        num += frame[n] * frame[n - lag];
        eLag += frame[n] * frame[n];
      }
      const score = num / Math.sqrt(e * Math.max(eLag, 1e-300));
      if (score > bestScore) { bestScore = score; best = lag; }
    }
    return best > 0 ? { voiced: true, lag: best } : { voiced: false, lag: 0 };
  }

  /** Round half away from zero, then clamp to PCM16 range. */
  function toPcm16Sample(y) {
    if (!Number.isFinite(y)) y = 0;
    const r = y >= 0 ? Math.round(y * 32768) : -Math.round(-y * 32768);
    return Math.max(-32768, Math.min(32767, r));
  }

  /* ---------------- Iterative radix-2 FFT (hand-written, for spectrogram) ---------------- */
  function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        const tr = re[i]; re[i] = re[j]; re[j] = tr;
        const ti = im[i]; im[i] = im[j]; im[j] = ti;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = (-2 * Math.PI) / len;
      const wr = Math.cos(ang), wi = Math.sin(ang);
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < len >> 1; k++) {
          const ur = re[i + k], ui = im[i + k];
          const vr = re[i + k + (len >> 1)] * cr - im[i + k + (len >> 1)] * ci;
          const vi = re[i + k + (len >> 1)] * ci + im[i + k + (len >> 1)] * cr;
          re[i + k] = ur + vr; im[i + k] = ui + vi;
          re[i + k + (len >> 1)] = ur - vr; im[i + k + (len >> 1)] = ui - vi;
          const ncr = cr * wr - ci * wi;
          ci = cr * wi + ci * wr;
          cr = ncr;
        }
      }
    }
  }

  NS.FS = FS;
  NS.FRAME = FRAME;
  NS.HOP = HOP;
  NS.SUBFRAMES = SUBFRAMES;
  NS.SUB = SUB;
  NS.PREEMPH = PREEMPH;
  NS.LSF_MIN_GAP = LSF_MIN_GAP;
  NS.SILENCE_R0 = SILENCE_R0;
  NS.ROOT_TOL_RAD = ROOT_TOL_RAD;
  NS.HAMMING = HAMMING;
  NS.frameCount = frameCount;
  NS.getFrame = getFrame;
  NS.autocorrelation = autocorrelation;
  NS.levinsonDurbin = levinsonDurbin;
  NS.lpcToChebSeries = lpcToChebSeries;
  NS.evalMono = evalMono;
  NS.chebRootsOmega = chebRootsOmega;
  NS.neutralLsf = neutralLsf;
  NS.lpcToLsf = lpcToLsf;
  NS.lsfToLpc = lsfToLpc;
  NS.schurCohn = schurCohn;
  NS.isStable = isStable;
  NS.clampLsf = clampLsf;
  NS.warpLsf = warpLsf;
  NS.mixLsf = mixLsf;
  NS.regularizedR = regularizedR;
  NS.estimatePitch = estimatePitch;
  NS.toPcm16Sample = toPcm16Sample;
  NS.fft = fft;
})(VC);

if (typeof module !== "undefined" && module.exports) module.exports = VC;
