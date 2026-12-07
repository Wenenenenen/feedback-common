/*
 * rat.js — 精确分数（BigInt 分子/分母，始终约分、分母为正）
 *
 * 校片管线里的 SAR、缩放倍率、居中偏移、分数像素边界全部走 Rat，
 * 渲染成画布矩阵时才转 Number；导出的偶数内收结果是整偶数。
 *
 * 同一套代码可在浏览器 <script> 与 Node require 下使用。
 */
(function (global) {
  'use strict';

  function gcdBig(a, b) {
    if (a < 0n) a = -a;
    while (b !== 0n) { const t = a % b; a = b; b = t; }
    return a;
  }

  function ceilDiv(a, b) { // b > 0，任意符号
    if (a >= 0n) return (a + b - 1n) / b;
    return -((-a) / b);
  }
  function floorDiv(a, b) { // b > 0，任意符号
    if (a >= 0n) return a / b;
    return -((-a + b - 1n) / b);
  }

  /** 把字符串/数字/BigInt/Rat 构造成约分 Rat。
   *  字符串支持 "3/2"、"2"、"187/2"、"1.5"、"-0.25"。 */
  function Rat(n, d) {
    if (n instanceof RatImpl) return n;
    if (typeof n === 'string') return parseString(n);
    if (typeof n === 'number') return fromNumber(n);
    if (typeof n === 'bigint') {
      let nn = n, dd = d === undefined || d === null ? 1n : BigInt(d);
      return make(nn, dd);
    }
    if (n && typeof n === 'object' && 'n' in n && 'd' in n) {
      return make(BigInt(n.n), BigInt(n.d));
    }
    throw new Error('Rat: 无法构造 ' + String(n));
  }

  function RatImpl(n, d) { this.n = n; this.d = d; }
  RatImpl.prototype = {};

  function make(nn, dd) {
    if (dd === 0n) throw new Error('Rat: 分母为 0');
    if (dd < 0n) { nn = -nn; dd = -dd; }
    if (nn === 0n) return new RatImpl(0n, 1n);
    const g = gcdBig(nn, dd);
    return new RatImpl(nn / g, dd / g);
  }

  function parseString(s) {
    s = String(s).trim();
    if (s === '') throw new Error('Rat: 空字符串');
    if (s.includes('/')) {
      const parts = s.split('/');
      if (parts.length !== 2) throw new Error('Rat: 非法分数 ' + s);
      const num = BigInt(parts[0].trim());
      const den = BigInt(parts[1].trim());
      if (den <= 0n) throw new Error('Rat: 分母必须为正 ' + s);
      return make(num, den);
    }
    // 十进制小数 → 精确分数
    if (s.includes('.') || s.startsWith('-') && /[eE]/.test(s)) {
      if (/[eE]/.test(s)) return fromNumber(Number(s));
      const neg = s.startsWith('-');
      const body = neg ? s.slice(1) : s;
      const [intPart, fracPart = ''] = body.split('.');
      const digits = (intPart || '0') + fracPart;
      const num = BigInt(digits) * (neg ? -1n : 1n);
      const den = 10n ** BigInt(fracPart.length);
      return make(num, den);
    }
    return make(BigInt(s), 1n);
  }

  function fromNumber(x) {
    if (!Number.isFinite(x)) throw new Error('Rat: 非有限数 ' + x);
    // 用最短十进制表示，避免 0.1 变成二进制长尾
    return parseString(String(x));
  }

  function add(a, b) { return make(a.n * b.d + b.n * a.d, a.d * b.d); }
  function sub(a, b) { return make(a.n * b.d - b.n * a.d, a.d * b.d); }
  function mul(a, b) { return make(a.n * b.n, a.d * b.d); }
  function div(a, b) {
    if (b.n === 0n) throw new Error('Rat: 除以 0');
    return make(a.n * b.d, a.d * b.n);
  }
  function neg(a) { return make(-a.n, a.d); }
  function abs(a) { return a.n < 0n ? make(-a.n, a.d) : a; }
  function cmp(a, b) {
    const lhs = a.n * b.d, rhs = b.n * a.d;
    return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
  }
  function eq(a, b) { return cmp(a, b) === 0; }
  function lt(a, b) { return cmp(a, b) < 0; }
  function lte(a, b) { return cmp(a, b) <= 0; }
  function gt(a, b) { return cmp(a, b) > 0; }
  function gte(a, b) { return cmp(a, b) >= 0; }
  function min(a, b) { return cmp(a, b) <= 0 ? a : b; }
  function max(a, b) { return cmp(a, b) >= 0 ? a : b; }

  function toNumber(a) { return Number(a.n) / Number(a.d); }

  /** 精确分数的简洁文本：整数显示整数，否则 p/q（可带约分）。 */
  function fracText(a) { return a.d === 1n ? a.n.toString() : `${a.n}/${a.d}`; }

  /** 十进制文本（默认最多 6 位小数，去尾零）。 */
  function decText(a, digits = 6) {
    const neg = a.n < 0n;
    const num = neg ? -a.n : a.n;
    const scale = 10n ** BigInt(digits);
    const q = num * scale / a.d;
    const r = num * scale % a.d;
    let rounded = q;
    if (r * 2n >= a.d) rounded += 1n; // 四舍五入
    let s = rounded.toString().padStart(digits + 1, '0');
    const intP = s.slice(0, s.length - digits);
    let fracP = s.slice(s.length - digits).replace(/0+$/, '');
    let out = intP + (fracP ? '.' + fracP : '');
    return (neg && rounded !== 0n ? '-' : '') + out;
  }

  /** 向内收偶数：≥ x 的最小偶数整数（BigInt）。 */
  function evenCeilBig(x) { return 2n * ceilDiv(x.n, 2n * x.d); }
  /** 向内收偶数：≤ x 的最大偶数整数（BigInt）。 */
  function evenFloorBig(x) { return 2n * floorDiv(x.n, 2n * x.d); }

  function isEvenInteger(x) { return x.d === 1n && x.n % 2n === 0n; }

  const RatAPI = {
    Rat,
    of: Rat,
    parse: parseString,
    fromNumber,
    add, sub, mul, div, neg, abs,
    cmp, eq, lt, lte, gt, gte, min, max,
    toNumber, fracText, decText,
    evenCeilBig, evenFloorBig, isEvenInteger,
    ceilDiv, floorDiv,
  };

  global.Rat = RatAPI;
  if (typeof module !== 'undefined' && module.exports) module.exports = RatAPI;
})(typeof globalThis !== 'undefined' ? globalThis : this);
