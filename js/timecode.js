// SMPTE 时间码 <-> 帧号，自写实现（禁用现成时间码库）。
// 支持 24 / 25 / 29.97 丢帧(;) / 29.97 非丢帧 / 30。

import { Fr } from './fraction.js';

export class ConformError extends Error {
  constructor(message, ids = []) {
    super(message);
    this.name = 'ConformError';
    this.ids = ids;
  }
}

export const FPS_KEYS = ['24', '25', '29.97_df', '29.97_ndf', '30'];

const SPECS = {
  '24': { nominal: 24, drop: false, num: 24n, den: 1n },
  '25': { nominal: 25, drop: false, num: 25n, den: 1n },
  '29.97_df': { nominal: 30, drop: true, num: 30000n, den: 1001n },
  '29.97_ndf': { nominal: 30, drop: false, num: 30000n, den: 1001n },
  '30': { nominal: 30, drop: false, num: 30n, den: 1n },
};

export function fpsSpec(key) {
  const s = SPECS[key];
  if (!s) throw new ConformError(`未知帧率: ${JSON.stringify(key)}`);
  return s;
}

// 时间基准（帧/秒）的精确有理数
export function fpsRateFr(key) {
  const s = fpsSpec(key);
  return new Fr(s.num, s.den);
}

const RE_NDF = /^(\d{2}):(\d{2}):(\d{2}):(\d{2})$/;
const RE_DF = /^(\d{2}):(\d{2}):(\d{2});(\d{2})$/;

// 解析时间码为帧号（BigInt）。非法时抛出 ConformError（message 含 ctxLabel，调用方补充片段/原卷 ID）。
export function parseTC(tc, fpsKey, ctxLabel = '时间码') {
  const spec = fpsSpec(fpsKey);
  if (typeof tc !== 'string') {
    throw new ConformError(`${ctxLabel}: 时间码须为字符串，得到 ${JSON.stringify(tc)}`);
  }
  const m = (spec.drop ? RE_DF : RE_NDF).exec(tc);
  if (!m) {
    throw new ConformError(
      `${ctxLabel}: 时间码格式非法（${fpsKey} 须为 HH:MM:SS${spec.drop ? ';' : ':'}FF）: ${JSON.stringify(tc)}`);
  }
  const HH = Number(m[1]), MM = Number(m[2]), SS = Number(m[3]), FF = Number(m[4]);
  if (HH > 23) throw new ConformError(`${ctxLabel}: 小时超出 0..23: ${tc}`);
  if (MM > 59) throw new ConformError(`${ctxLabel}: 分钟超出 0..59: ${tc}`);
  if (SS > 59) throw new ConformError(`${ctxLabel}: 秒超出 0..59: ${tc}`);
  if (FF > spec.nominal - 1) {
    throw new ConformError(`${ctxLabel}: 帧号超出 0..${spec.nominal - 1}: ${tc}`);
  }
  if (spec.drop && SS === 0 && MM % 10 !== 0 && (FF === 0 || FF === 1)) {
    throw new ConformError(
      `${ctxLabel}: 非法丢帧时间码（非整十分钟分钟的第 0 秒不存在 00/01 帧）: ${tc}`);
  }
  const totalMin = HH * 60 + MM;
  let frame = BigInt((totalMin * 60 + SS) * spec.nominal + FF);
  if (spec.drop) {
    frame -= 2n * BigInt(totalMin - Math.floor(totalMin / 10));
  }
  return frame;
}

// 帧号格式化为时间码；先对 24 小时总帧数取非负模回绕。
export function formatTC(frame, fpsKey) {
  const spec = fpsSpec(fpsKey);
  let f = typeof frame === 'bigint' ? frame : BigInt(frame);
  const total = spec.drop ? 2589408n : 86400n * BigInt(spec.nominal);
  f = ((f % total) + total) % total;
  const sep = spec.drop ? ';' : ':';
  let HH, MM, SS, FF;
  if (spec.drop) {
    // 每 10 分钟 17982 帧；每个 10 分钟块的首分钟 1800 帧，其余分钟 1798 帧
    const d = f / 17982n;
    const r = f % 17982n;
    let minutes, rem;
    if (r < 1800n) {
      minutes = d * 10n;
      rem = r;
    } else {
      const r2 = r - 1800n;
      const mm = r2 / 1798n;
      rem = (r2 % 1798n) + 2n; // 补回被跳过的 2 帧
      minutes = d * 10n + 1n + mm;
    }
    HH = minutes / 60n;
    MM = minutes % 60n;
    SS = rem / 30n;
    FF = rem % 30n;
  } else {
    const N = BigInt(spec.nominal);
    const totalSec = f / N;
    FF = f % N;
    HH = totalSec / 3600n;
    MM = (totalSec / 60n) % 60n;
    SS = totalSec % 60n;
  }
  const p = (x) => String(x).padStart(2, '0');
  return `${p(HH)}:${p(MM)}:${p(SS)}${sep}${p(FF)}`;
}
