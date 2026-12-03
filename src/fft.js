'use strict';
// Radix-2 iterative FFT, double precision, negative-exponent forward / 1/n inverse.
// Mirrors the Python reference exactly (Cooley-Tukey, same operation order).

export class FFT {
  constructor(n) {
    if ((n & (n - 1)) !== 0 || n < 2) throw new Error(`FFT size must be power of 2, got ${n}`);
    this.n = n;
    this.log2n = Math.log2(n);

    // bit-reversal permutation table
    const rev = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      let x = i;
      let r = 0;
      for (let b = 0; b < this.log2n; b++) {
        r = (r << 1) | (x & 1);
        x >>= 1;
      }
      rev[i] = r;
    }
    this.rev = rev;

    // twiddle root per stage; stage s uses length = 2^(s+1)
    this.stageHalf = new Int32Array(this.log2n);
    this.stageRootRe = new Float64Array(this.log2n);
    this.stageRootIm = new Float64Array(this.log2n);
    let len = 2;
    for (let s = 0; s < this.log2n; s++) {
      const half = len >> 1;
      this.stageHalf[s] = half;
      const ang = (2 * Math.PI) / len;
      this.stageRootRe[s] = Math.cos(ang);
      this.stageRootIm[s] = Math.sin(ang);
      len <<= 1;
    }
  }

  // in-place; inverse=true divides by n. re/im length n each.
  run(re, im, inverse) {
    const n = this.n;
    const rev = this.rev;
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (i < j) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    const sign = inverse ? 1 : -1;
    let stage = 0;
    let length = 2;
    while (length <= n) {
      const half = this.stageHalf[stage];
      // wlen = exp(sign * i * 2pi / length)
      const rootRe = this.stageRootRe[stage];
      const rootIm = sign * this.stageRootIm[stage];
      for (let i = 0; i < n; i += length) {
        let wr = 1.0;
        let wi = 0.0;
        for (let k = 0; k < half; k++) {
          const a = i + k;
          const b = a + half;
          const vr = re[b] * wr - im[b] * wi;
          const vi = re[b] * wi + im[b] * wr;
          const ur = re[a];
          const ui = im[a];
          re[a] = ur + vr;
          im[a] = ui + vi;
          re[b] = ur - vr;
          im[b] = ui - vi;
          // w *= wlen, recursively within each butterfly group
          const nwr = wr * rootRe - wi * rootIm;
          const nwi = wr * rootIm + wi * rootRe;
          wr = nwr;
          wi = nwi;
        }
      }
      length <<= 1;
      stage++;
    }
    if (inverse) {
      const inv = 1 / n;
      for (let i = 0; i < n; i++) {
        re[i] *= inv;
        im[i] *= inv;
      }
    }
  }
}
