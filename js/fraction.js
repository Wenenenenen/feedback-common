// 精确有理数（BigInt），全程禁止浮点参与结算。

export function gcd(a, b) {
  a = a < 0n ? -a : a;
  b = b < 0n ? -b : b;
  while (b !== 0n) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a === 0n ? 1n : a;
}

export class Fr {
  constructor(n, d = 1n) {
    if (typeof n === 'number') n = BigInt(n);
    if (typeof d === 'number') d = BigInt(d);
    if (d === 0n) throw new Error('fraction: zero denominator');
    if (d < 0n) { n = -n; d = -d; }
    if (n === 0n) { this.n = 0n; this.d = 1n; return; }
    const g = gcd(n, d);
    this.n = n / g;
    this.d = d / g;
  }
  static of(n, d = 1n) { return new Fr(n, d); }
  add(o) { return new Fr(this.n * o.d + o.n * this.d, this.d * o.d); }
  sub(o) { return new Fr(this.n * o.d - o.n * this.d, this.d * o.d); }
  mul(o) { return new Fr(this.n * o.n, this.d * o.d); }
  div(o) {
    if (o.n === 0n) throw new Error('fraction: divide by zero');
    return new Fr(this.n * o.d, this.d * o.n);
  }
  neg() { return new Fr(-this.n, this.d); }
  abs() { return this.n < 0n ? new Fr(-this.n, this.d) : this; }
  cmp(o) {
    const l = this.n * o.d, r = o.n * this.d;
    return l < r ? -1 : l > r ? 1 : 0;
  }
  sign() { return this.n < 0n ? -1 : this.n > 0n ? 1 : 0; }
  floor() {
    const q = this.n / this.d;
    return (this.n % this.d !== 0n && this.n < 0n) ? q - 1n : q;
  }
  ceil() {
    const q = this.n / this.d;
    return (this.n % this.d !== 0n && this.n > 0n) ? q + 1n : q;
  }
  isInt() { return this.d === 1n; }
  // 仅用于页面显示，绝不参与结算
  toNumber() { return Number(this.n) / Number(this.d); }
  toString() { return this.d === 1n ? String(this.n) : `${this.n}/${this.d}`; }
}

export const fr = (n, d = 1n) => new Fr(n, d);
export const maxFr = (a, b) => (a.cmp(b) >= 0 ? a : b);
export const minFr = (a, b) => (a.cmp(b) <= 0 ? a : b);
