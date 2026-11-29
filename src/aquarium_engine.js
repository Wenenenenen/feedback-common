/**
 * Exact jump engine for the aquarium idle offline-gain preview.
 *
 * Rules implemented (matching samples/aquarium-idle.json):
 *  - Ticks are numbered from 0. A query at tick T settles only ticks [0, T).
 *  - Pools start with 0 beads, 0 remainder, multiplier 1.
 *  - A pool's phase offsets its period lookup: base[(t + phase) % L].
 *  - At the start of a tick, settings are applied in file order. Paused pools
 *    do not bank progress, but the global cycle keeps running.
 *  - An enabled pool adds base[t] * multiplier to its progress. Every full
 *    unit mints one bead, remainder kept; one tick can mint many beads.
 *  - After production, every newly reached threshold on the accumulated bead
 *    count upgrades the multiplier, effective from the next tick.
 *  - All quantities are exact BigInts; decimal strings are accepted.
 *  - firstTotal is searched only within [0, horizon].
 *
 * Instead of settling every tick, each pool's history is split into constant
 * segments. Within a segment production is periodic, so any span costs
 * O(period length) and threshold crossings are computed directly. A horizon of
 * 10^12 costs the same as a horizon of 10.
 */

export const LIMITS = Object.freeze({
  pools: 64,
  periodLen: 64,
  upgrades: 1024,
  settings: 2048,
  queries: 512,
});

export class InputError extends Error {
  constructor(message) {
    super(message);
    this.name = "InputError";
  }
}

const ZERO = 0n;
const ONE = 1n;
const SAFE_MAX = BigInt(Number.MAX_SAFE_INTEGER);
const SAFE_MIN = -SAFE_MAX;
const NUMBER_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

/* ------------------------------------------------------------------ */
/* Exact JSON parsing (preserves integer literals beyond 2^53)         */
/* ------------------------------------------------------------------ */

/**
 * Parse JSON without losing low digits of integer literals. Integer tokens
 * that fit in a safe Number become Numbers; larger ones become BigInt.
 */
export function parseExactJson(text) {
  let i = 0;
  const n = text.length;

  function fail(msg) {
    throw new InputError(`JSON 解析失败（位置 ${i}）：${msg}`);
  }
  function skipWs() {
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13) i++;
      else break;
    }
  }
  function parseValue() {
    skipWs();
    if (i >= n) fail("意外的结尾");
    const c = text[i];
    if (c === "{") return parseObject();
    if (c === "[") return parseArray();
    if (c === '"') return parseString();
    if (c === "t") return literal("true", true);
    if (c === "f") return literal("false", false);
    if (c === "n") return literal("null", null);
    return parseNumber();
  }
  function literal(word, value) {
    if (text.slice(i, i + word.length) !== word) fail(`期望 ${word}`);
    i += word.length;
    return value;
  }
  function parseObject() {
    i++; // {
    const out = {};
    skipWs();
    if (text[i] === "}") {
      i++;
      return out;
    }
    for (;;) {
      skipWs();
      if (text[i] !== '"') fail("期望对象键");
      const key = parseString();
      skipWs();
      if (text[i] !== ":") fail("期望 ':'");
      i++;
      out[key] = parseValue();
      skipWs();
      if (text[i] === ",") {
        i++;
        continue;
      }
      if (text[i] === "}") {
        i++;
        return out;
      }
      fail("期望 ',' 或 '}'");
    }
  }
  function parseArray() {
    i++; // [
    const out = [];
    skipWs();
    if (text[i] === "]") {
      i++;
      return out;
    }
    for (;;) {
      out.push(parseValue());
      skipWs();
      if (text[i] === ",") {
        i++;
        continue;
      }
      if (text[i] === "]") {
        i++;
        return out;
      }
      fail("期望 ',' 或 ']'");
    }
  }
  function parseString() {
    i++; // opening quote
    let out = "";
    while (i < n) {
      const c = text[i++];
      if (c === '"') return out;
      if (c === "\\") {
        const esc = text[i++];
        switch (esc) {
          case '"': out += '"'; break;
          case "\\": out += "\\"; break;
          case "/": out += "/"; break;
          case "b": out += "\b"; break;
          case "f": out += "\f"; break;
          case "n": out += "\n"; break;
          case "r": out += "\r"; break;
          case "t": out += "\t"; break;
          case "u": {
            const hex = text.slice(i, i + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail("无效的 \\u 转义");
            out += String.fromCharCode(parseInt(hex, 16));
            i += 4;
            break;
          }
          default:
            fail("无效的转义");
        }
      } else {
        out += c;
      }
    }
    fail("字符串未闭合");
  }
  function parseNumber() {
    // Sticky regex anchored at i avoids slicing the whole remaining text for
    // every number, which made large documents quadratic.
    NUMBER_RE.lastIndex = i;
    const m = NUMBER_RE.exec(text);
    if (!m) fail("无效的数字");
    const token = m[0];
    i += token.length;
    if (token.indexOf(".") >= 0 || token.indexOf("e") >= 0 || token.indexOf("E") >= 0) {
      const v = Number(token);
      if (!Number.isFinite(v)) fail("数字超出范围");
      return v;
    }
    const big = BigInt(token);
    if (big <= SAFE_MAX && big >= SAFE_MIN) return Number(token);
    return big;
  }

  const value = parseValue();
  skipWs();
  if (i !== n) fail("多余的内容");
  return value;
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

export function parseBig(value, field) {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isInteger(value)) throw new InputError(`${field}: 需要整数`);
    return BigInt(value);
  }
  if (typeof value === "string") {
    const s = value.trim();
    if (!/^[+-]?\d+$/.test(s)) {
      throw new InputError(`${field}: 不是十进制整数：${JSON.stringify(value)}`);
    }
    return BigInt(s);
  }
  throw new InputError(`${field}: 需要整数或十进制字符串`);
}

function parseTick(value, field) {
  const big = parseBig(value, field);
  if (big < ZERO) throw new InputError(`${field}: 不能为负`);
  if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new InputError(`${field}: 超出可精确表示的拍号上限`);
  }
  return Number(big);
}

function requireNonNegative(big, field) {
  if (big < ZERO) throw new InputError(`${field}: 不能为负`);
  return big;
}

function requirePositive(big, field) {
  if (big <= ZERO) throw new InputError(`${field}: 必须为正`);
  return big;
}

/* ------------------------------------------------------------------ */
/* Model                                                               */
/* ------------------------------------------------------------------ */

class Pool {
  constructor(raw, index) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new InputError(`pools[${index}]: 需要对象`);
    }
    this.index = index;
    this.id = raw.id;
    if (typeof this.id !== "string" || !this.id) {
      throw new InputError(`pools[${index}].id: 需要非空字符串`);
    }
    this.unit = requirePositive(
      parseBig(raw.unit, `pools[${index}].unit`),
      `pools[${index}].unit`
    );
    const period = raw.period;
    if (!Array.isArray(period) || period.length === 0) {
      throw new InputError(`pools[${index}].period: 需要非空数组`);
    }
    if (period.length > LIMITS.periodLen) {
      throw new InputError(
        `pools[${index}].period: 最多 ${LIMITS.periodLen} 项`
      );
    }
    this.period = period.map((v, j) =>
      requireNonNegative(
        parseBig(v, `pools[${index}].period[${j}]`),
        `pools[${index}].period[${j}]`
      )
    );
    this.periodLen = this.period.length;
    this.periodSum = this.period.reduce((a, b) => a + b, ZERO);
    const on = raw.on === undefined ? true : raw.on;
    if (typeof on !== "boolean") {
      throw new InputError(`pools[${index}].on: 需要布尔值`);
    }
    this.enabled0 = on;
    this.phase0 = requireNonNegative(
      parseBig(raw.phase === undefined ? 0 : raw.phase, `pools[${index}].phase`),
      `pools[${index}].phase`
    );
    const upgrades = raw.upgrades === undefined ? [] : raw.upgrades;
    if (!Array.isArray(upgrades)) {
      throw new InputError(`pools[${index}].upgrades: 需要数组`);
    }
    const parsed = [];
    let last = ZERO;
    upgrades.forEach((pair, j) => {
      if (!Array.isArray(pair) || pair.length !== 2) {
        throw new InputError(
          `pools[${index}].upgrades[${j}]: 需要 [门槛, 倍率]`
        );
      }
      const threshold = requirePositive(
        parseBig(pair[0], `pools[${index}].upgrades[${j}][0]`),
        `pools[${index}].upgrades[${j}][0]`
      );
      const mult = requirePositive(
        parseBig(pair[1], `pools[${index}].upgrades[${j}][1]`),
        `pools[${index}].upgrades[${j}][1]`
      );
      if (threshold <= last) {
        throw new InputError(
          `pools[${index}].upgrades: 门槛必须严格递增`
        );
      }
      last = threshold;
      parsed.push([threshold, mult]);
    });
    this.upgrades = parsed;
    this.settings = []; // { tick, order, field, value }

    const doubled = this.period.concat(this.period);
    const pref = [ZERO];
    let acc = ZERO;
    for (const v of doubled) {
      acc += v;
      pref.push(acc);
    }
    this.pref2 = pref;
  }

  /** Sum of period[(offset + k) % L] for k in [0, count). */
  rotatedSum(offsetBig, count) {
    const L = this.periodLen;
    const off = Number(((offsetBig % BigInt(L)) + BigInt(L)) % BigInt(L));
    const q = Math.floor(count / L);
    const r = count - q * L;
    return BigInt(q) * this.periodSum + (this.pref2[off + r] - this.pref2[off]);
  }
}

class Segment {
  constructor(start, enabled, phase, mult, beads, rem, upg, snapEnabled, snapPhase) {
    this.start = start;
    this.enabled = enabled;
    this.phase = phase;
    this.mult = mult;
    this.beads = beads;
    this.rem = rem;
    this.upg = upg;
    this.snapEnabled = snapEnabled;
    this.snapPhase = snapPhase;
  }
}

class PoolTimeline {
  constructor(pool) {
    this.pool = pool;
    this.segments = [];
    this.starts = [];
    this.events = []; // { threshold, multiplier, effectiveTick }
  }

  segmentAt(tick) {
    let lo = 0;
    let hi = this.starts.length; // bisect_right
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.starts[mid] <= tick) lo = mid + 1;
      else hi = mid;
    }
    const idx = lo - 1;
    if (idx < 0) throw new Error("tick before first segment");
    return this.segments[idx];
  }

  stateAt(tick) {
    const seg = this.segmentAt(tick);
    const pool = this.pool;
    let beads;
    let rem;
    if (seg.enabled) {
      const count = tick - seg.start;
      const base = pool.rotatedSum(BigInt(seg.start) + seg.phase, count);
      const total = seg.rem + base * seg.mult;
      beads = seg.beads + total / pool.unit;
      rem = total % pool.unit;
    } else {
      beads = seg.beads;
      rem = seg.rem;
    }
    const atStart = tick === seg.start;
    return {
      beads,
      remainder: rem,
      multiplier: seg.mult,
      enabled: atStart ? seg.snapEnabled : seg.enabled,
      phase: atStart ? seg.snapPhase : seg.phase,
      upgradesApplied: seg.upg,
    };
  }

  beadsAt(tick) {
    const seg = this.segmentAt(tick);
    if (!seg.enabled) return seg.beads;
    const pool = this.pool;
    const count = tick - seg.start;
    const base = pool.rotatedSum(BigInt(seg.start) + seg.phase, count);
    return seg.beads + (seg.rem + base * seg.mult) / pool.unit;
  }
}

/**
 * Earliest tick c >= start at which constant production reaches ``threshold``.
 * Returns a safe Number tick, or null when it cannot happen before buildMax
 * (or never, when the period is all zeros).
 */
function crossingTick(pool, start, phase, beads, rem, mult, threshold, buildMax) {
  if (pool.periodSum === ZERO) return null;
  const need = threshold - beads;
  if (need <= ZERO) return start;
  const needProgress = need * pool.unit - rem; // > 0 because rem < unit
  const needBase = (needProgress + mult - ONE) / mult; // ceil
  const full = pool.periodSum;
  const L = pool.periodLen;
  const k = (needBase - ONE) / full; // whole periods needed
  const baseTickBig = BigInt(start) + k * BigInt(L);
  if (baseTickBig > BigInt(buildMax)) return null;
  const baseTick = Number(baseTickBig);
  const remaining = needBase - k * full; // 1..full
  const off = Number(((baseTickBig + phase) % BigInt(L) + BigInt(L)) % BigInt(L));
  const period = pool.period;
  let acc = ZERO;
  for (let step = 0; step < L; step++) {
    acc += period[(off + step) % L];
    if (acc >= remaining) {
      const tick = baseTick + step;
      return tick <= buildMax ? tick : null;
    }
  }
  return null;
}

function buildTimeline(pool, buildMax) {
  const tl = new PoolTimeline(pool);
  const settings = pool.settings;
  let si = 0;

  let snapEnabled = pool.enabled0;
  let snapPhase = pool.phase0;
  let enabled = pool.enabled0;
  let phase = pool.phase0;
  let mult = ONE;
  let beads = ZERO;
  let rem = ZERO;
  let upg = 0;
  let t = 0;

  function applySettingsAt(tick) {
    while (si < settings.length && settings[si].tick === tick) {
      const s = settings[si];
      if (s.field === "on") enabled = s.value;
      else if (s.field === "phase") phase = s.value;
      si++;
    }
  }

  applySettingsAt(0);

  for (;;) {
    tl.segments.push(
      new Segment(t, enabled, phase, mult, beads, rem, upg, snapEnabled, snapPhase)
    );
    tl.starts.push(t);
    if (t > buildMax) break;

    const nextSet = si < settings.length ? settings[si].tick : null;
    let crossStart = null;
    if (enabled && upg < pool.upgrades.length) {
      const c = crossingTick(
        pool, t, phase, beads, rem, mult, pool.upgrades[upg][0], buildMax
      );
      if (c !== null) crossStart = c + 1;
    }
    if (nextSet === null && crossStart === null) break;

    let boundary;
    if (nextSet === null) boundary = crossStart;
    else if (crossStart === null) boundary = nextSet;
    else boundary = Math.min(nextSet, crossStart);
    if (boundary > buildMax) break;

    if (enabled) {
      const base = pool.rotatedSum(BigInt(t) + phase, boundary - t);
      const total = rem + base * mult;
      beads += total / pool.unit;
      rem = total % pool.unit;
    }

    if (boundary === crossStart) {
      while (upg < pool.upgrades.length && beads >= pool.upgrades[upg][0]) {
        const [threshold, newMult] = pool.upgrades[upg];
        mult = newMult;
        upg++;
        tl.events.push({ threshold, multiplier: newMult, effectiveTick: boundary });
      }
    }

    snapEnabled = enabled;
    snapPhase = phase;

    if (boundary === nextSet) applySettingsAt(boundary);

    t = boundary;
  }

  return tl;
}

/* ------------------------------------------------------------------ */
/* Aquarium document                                                   */
/* ------------------------------------------------------------------ */

export class Aquarium {
  constructor(document) {
    if (document === null || typeof document !== "object" || Array.isArray(document)) {
      throw new InputError("root: 需要对象");
    }
    const rawPools = document.pools;
    if (!Array.isArray(rawPools)) throw new InputError("pools: 需要数组");
    if (rawPools.length > LIMITS.pools) {
      throw new InputError(`pools: 最多 ${LIMITS.pools} 个`);
    }
    this.pools = rawPools.map((raw, i) => new Pool(raw, i));
    this.poolIndex = new Map();
    this.pools.forEach((p, i) => {
      if (this.poolIndex.has(p.id)) {
        throw new InputError(`pools[${i}].id: 重复的 id ${JSON.stringify(p.id)}`);
      }
      this.poolIndex.set(p.id, i);
    });
    const totalUpgrades = this.pools.reduce((a, p) => a + p.upgrades.length, 0);
    if (totalUpgrades > LIMITS.upgrades) {
      throw new InputError(`upgrades: 合计最多 ${LIMITS.upgrades} 个门槛`);
    }

    this.horizon = requireNonNegative(
      parseBig(document.horizon === undefined ? 0 : document.horizon, "horizon"),
      "horizon"
    );
    if (this.horizon > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new InputError("horizon: 超出可精确表示的拍号上限");
    }
    this.horizonNumber = Number(this.horizon);

    const rawSettings = document.settings === undefined ? [] : document.settings;
    if (!Array.isArray(rawSettings)) throw new InputError("settings: 需要数组");
    if (rawSettings.length > LIMITS.settings) {
      throw new InputError(`settings: 最多 ${LIMITS.settings} 条`);
    }
    this.settings = [];
    rawSettings.forEach((raw, i) => {
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        throw new InputError(`settings[${i}]: 需要对象`);
      }
      const tick = parseTick(raw.tick, `settings[${i}].tick`);
      const poolId = raw.pool;
      if (typeof poolId !== "string" || !this.poolIndex.has(poolId)) {
        throw new InputError(
          `settings[${i}].pool: 未知池 ${JSON.stringify(poolId)}`
        );
      }
      const fields = [];
      if (Object.prototype.hasOwnProperty.call(raw, "on")) {
        if (typeof raw.on !== "boolean") {
          throw new InputError(`settings[${i}].on: 需要布尔值`);
        }
        fields.push(["on", raw.on]);
      }
      if (Object.prototype.hasOwnProperty.call(raw, "phase")) {
        const phase = requireNonNegative(
          parseBig(raw.phase, `settings[${i}].phase`),
          `settings[${i}].phase`
        );
        fields.push(["phase", phase]);
      }
      if (fields.length === 0) {
        throw new InputError(`settings[${i}]: 需要 on 和/或 phase`);
      }
      const pi = this.poolIndex.get(poolId);
      fields.forEach(([field, value], sub) => {
        this.pools[pi].settings.push({ tick, order: i * 2 + sub, field, value });
        this.settings.push({ tick, pool: poolId, field, value });
      });
    });
    for (const pool of this.pools) {
      pool.settings.sort((a, b) => a.tick - b.tick || a.order - b.order);
    }

    const rawQueries = document.queries === undefined ? [] : document.queries;
    if (!Array.isArray(rawQueries)) throw new InputError("queries: 需要数组");
    if (rawQueries.length > LIMITS.queries) {
      throw new InputError(`queries: 最多 ${LIMITS.queries} 条`);
    }
    this.queries = [];
    rawQueries.forEach((raw, i) => {
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        throw new InputError(`queries[${i}]: 需要对象`);
      }
      const hasAt = Object.prototype.hasOwnProperty.call(raw, "at");
      const hasFirst = Object.prototype.hasOwnProperty.call(raw, "firstTotal");
      if (hasAt === hasFirst) {
        throw new InputError(`queries[${i}]: 需要且仅需要 at 或 firstTotal 之一`);
      }
      if (hasAt) {
        this.queries.push({ kind: "at", value: parseTick(raw.at, `queries[${i}].at`) });
      } else {
        this.queries.push({
          kind: "firstTotal",
          value: requireNonNegative(
            parseBig(raw.firstTotal, `queries[${i}].firstTotal`),
            `queries[${i}].firstTotal`
          ),
        });
      }
    });

    this.timelines = null;
  }

  solve(options = {}) {
    const atTicks = this.queries.filter((q) => q.kind === "at").map((q) => q.value);
    const buildExtra = [];
    if (options.viewTick !== undefined && options.viewTick !== null && options.viewTick !== "") {
      buildExtra.push(parseTick(options.viewTick, "viewTick"));
    }
    const buildMax = Math.max(this.horizonNumber, ...atTicks, ...buildExtra);

    const t0 = nowMs();
    this.timelines = this.pools.map((p) => buildTimeline(p, buildMax));
    const buildMs = nowMs() - t0;

    const totalAt = (tick) => {
      let total = ZERO;
      for (const tl of this.timelines) total += tl.beadsAt(tick);
      return total;
    };

    const firstCache = new Map();
    const firstTotal = (target) => {
      if (target <= ZERO) return 0;
      const key = target.toString();
      if (firstCache.has(key)) return firstCache.get(key);
      let answer = null;
      if (totalAt(this.horizonNumber) >= target) {
        let lo = 0;
        let hi = this.horizonNumber;
        while (lo + 1 < hi) {
          const mid = Math.floor((lo + hi) / 2);
          if (totalAt(mid) >= target) hi = mid;
          else lo = mid;
        }
        answer = hi;
      }
      firstCache.set(key, answer);
      return answer;
    };

    const results = this.queries.map((q, qi) => {
      if (q.kind === "at") {
        return { index: qi, type: "at", tick: q.value, ...this.snapshot(q.value) };
      }
      const reached = firstTotal(q.value);
      return {
        index: qi,
        type: "firstTotal",
        target: q.value,
        tick: reached === null ? null : BigInt(reached),
        reached: reached !== null,
      };
    });

    const schedule = {};
    for (const tl of this.timelines) {
      schedule[tl.pool.id] = tl.events.map((e) => ({
        threshold: e.threshold,
        multiplier: e.multiplier,
        effectiveTick: e.effectiveTick,
      }));
    }

    const totalSegments = this.timelines.reduce((a, tl) => a + tl.segments.length, 0);
    const totalEvents = this.timelines.reduce((a, tl) => a + tl.events.length, 0);

    const viewTick =
      options.viewTick !== undefined && options.viewTick !== null && options.viewTick !== ""
        ? parseTick(options.viewTick, "viewTick")
        : null;

    return {
      results,
      upgradeSchedule: schedule,
      endState: this.snapshot(this.horizonNumber),
      viewState: viewTick === null ? null : this.snapshot(viewTick),
      stats: {
        solveMs: nowMs() - t0,
        buildMs,
        segments: totalSegments,
        upgradeEvents: totalEvents,
        horizon: this.horizon,
      },
    };
  }

  snapshot(tick) {
    const pools = [];
    let total = ZERO;
    for (const tl of this.timelines) {
      const st = tl.stateAt(tick);
      total += st.beads;
      pools.push({ id: tl.pool.id, ...st });
    }
    return { totalBeads: total, pools };
  }
}

function nowMs() {
  if (typeof performance !== "undefined" && performance.now) return performance.now();
  return Date.now();
}

/** Recursively convert BigInt to decimal strings for JSON output. */
export function stringifyBig(obj) {
  if (typeof obj === "bigint") return obj.toString();
  if (Array.isArray(obj)) return obj.map(stringifyBig);
  if (obj !== null && typeof obj === "object") {
    const out = {};
    for (const [k, v] of Object.entries(obj)) out[k] = stringifyBig(v);
    return out;
  }
  return obj;
}

export function solveDocument(document) {
  const aquarium = new Aquarium(document);
  const solved = aquarium.solve();
  return {
    horizon: aquarium.horizon,
    ...solved,
  };
}

/* ------------------------------------------------------------------ */
/* Editable model + export formats                                     */
/* ------------------------------------------------------------------ */

const sval = (v) => (typeof v === "bigint" ? v.toString() : String(v));

/**
 * Turn a parsed document into a plain editable model where every number is a
 * decimal string, so editing fields never rounds anything.
 */
export function toEditableModel(document) {
  const rawPools = Array.isArray(document.pools) ? document.pools : [];
  const pools = rawPools.map((p, i) => ({
    id: p && typeof p.id === "string" ? p.id : `pool${i + 1}`,
    unit: sval(p && p.unit !== undefined ? p.unit : "1"),
    period: Array.isArray(p && p.period) ? p.period.map(sval) : ["0"],
    on: p && typeof p.on === "boolean" ? p.on : true,
    phase: sval(p && p.phase !== undefined ? p.phase : "0"),
    upgrades: Array.isArray(p && p.upgrades)
      ? p.upgrades.map((u) => [
          sval(u && u[0] !== undefined ? u[0] : "0"),
          sval(u && u[1] !== undefined ? u[1] : "1"),
        ])
      : [],
  }));

  const settings = [];
  const rawSettings = Array.isArray(document.settings) ? document.settings : [];
  for (const s of rawSettings) {
    if (!s || typeof s !== "object") continue;
    const tick = sval(s.tick !== undefined ? s.tick : "0");
    const pool = typeof s.pool === "string" ? s.pool : "";
    if (Object.prototype.hasOwnProperty.call(s, "on")) {
      settings.push({ tick, pool, field: "on", value: Boolean(s.on) });
    }
    if (Object.prototype.hasOwnProperty.call(s, "phase")) {
      settings.push({ tick, pool, field: "phase", value: sval(s.phase) });
    }
  }

  const queries = [];
  const rawQueries = Array.isArray(document.queries) ? document.queries : [];
  for (const q of rawQueries) {
    if (!q || typeof q !== "object") continue;
    if (Object.prototype.hasOwnProperty.call(q, "at")) {
      queries.push({ kind: "at", value: sval(q.at) });
    } else if (Object.prototype.hasOwnProperty.call(q, "firstTotal")) {
      queries.push({ kind: "firstTotal", value: sval(q.firstTotal) });
    }
  }

  return { horizon: sval(document.horizon !== undefined ? document.horizon : "0"), pools, settings, queries };
}

/** Build an engine document (strings throughout) from an editable model. */
export function modelToDocument(model) {
  return {
    horizon: model.horizon,
    pools: model.pools.map((p) => ({
      id: p.id,
      unit: p.unit,
      period: p.period.slice(),
      on: Boolean(p.on),
      phase: p.phase,
      upgrades: p.upgrades.map((u) => [u[0], u[1]]),
    })),
    settings: model.settings.map((s) =>
      s.field === "on"
        ? { tick: s.tick, pool: s.pool, on: Boolean(s.value) }
        : { tick: s.tick, pool: s.pool, phase: s.value }
    ),
    queries: model.queries.map((q) =>
      q.kind === "at" ? { at: q.value } : { firstTotal: q.value }
    ),
  };
}

/** Canonical settings document that re-imports to the same results. */
export function buildSettingsExport(model) {
  return {
    format: "aquarium-idle-settings/v1",
    horizon: model.horizon,
    pools: model.pools.map((p) => ({
      id: p.id,
      unit: p.unit,
      period: p.period.slice(),
      on: Boolean(p.on),
      phase: p.phase,
      upgrades: p.upgrades.map((u) => [u[0], u[1]]),
    })),
    settings: model.settings.map((s) =>
      s.field === "on"
        ? { tick: s.tick, pool: s.pool, on: Boolean(s.value) }
        : { tick: s.tick, pool: s.pool, phase: s.value }
    ),
    queries: model.queries.map((q) =>
      q.kind === "at" ? { at: q.value } : { firstTotal: q.value }
    ),
  };
}

/** Exact results document (all integers as decimal strings). */
export function buildResultsExport(horizon, results, upgradeSchedule, endState) {
  const describeSnapshot = (snap) => ({
    totalBeads: sval(snap.totalBeads),
    pools: snap.pools.map((p) => ({
      id: p.id,
      beads: sval(p.beads),
      remainder: sval(p.remainder),
      multiplier: sval(p.multiplier),
      enabled: Boolean(p.enabled),
      phase: sval(p.phase),
      upgradesApplied: sval(p.upgradesApplied),
    })),
  });
  return {
    format: "aquarium-idle-results/v1",
    horizon: sval(horizon),
    results: results.map((r) =>
      r.type === "at"
        ? { type: "at", tick: sval(r.tick), ...describeSnapshot(r) }
        : {
            type: "firstTotal",
            target: sval(r.target),
            tick: r.tick === null ? null : sval(r.tick),
            reached: Boolean(r.reached),
          }
    ),
    upgradeSchedule: Object.fromEntries(
      Object.entries(upgradeSchedule).map(([id, events]) => [
        id,
        events.map((e) => ({
          threshold: sval(e.threshold),
          multiplier: sval(e.multiplier),
          effectiveTick: sval(e.effectiveTick),
        })),
      ])
    ),
    endState: describeSnapshot(endState),
  };
}
