/* Impulse Islands — project schema, validation and normalization.
 *
 * The on-disk format (see samples/impulse-islands.json):
 *
 *   {
 *     "bodies": [
 *       {"id":"a", "mass":2, "inertia":3, "initial":[0,0,0], "locked":[]}
 *     ],
 *     "steps": [
 *       {"delta": {"a":[2,0,0]},
 *        "rows": [{"op":"ge", "terms":{"a":[-1,0,0], "b":[1,0,0]}}]}
 *     ]
 *   }
 *
 * Every row is a homogeneous velocity constraint over one or two bodies:
 *
 *     sum_bodies  terms[body] . v_body   op   0        op in {ge, eq}
 *
 * Components are [vx, vy, omega]. A locked component is pinned at zero; it
 * is removed from the free degrees of freedom but kept in the display.
 *
 * Validation never mutates the caller's object and returns every problem it
 * can find with a location (step / row / body) so the UI can point at it.
 */
(function (root) {
  'use strict';

  const LIMITS = { bodies: 64, steps: 240, rows: 128, terms: 2 };
  // Physical sanity bounds. The solver is scale-free, but values this large
  // (or this small) can no longer be represented to the 1e-6 accuracy the
  // bench promises, so they are refused up front with a located message.
  const RANGES = {
    mass: [1e-6, 1e9],
    inertia: [1e-9, 1e12],
    impulse: [0, 1e9],
    coefficient: [0, 1e9],
  };
  function inRange(v, [lo, hi]) {
    const a = Math.abs(v);
    return a === 0 ? true : (a >= lo && a <= hi);
  }
  const COMP_NAMES = ['vx', 'vy', 'ω'];
  const OPS = { ge: '≥ 0', eq: '= 0' };

  function isFiniteNumber(v) { return typeof v === 'number' && Number.isFinite(v); }
  function isVec3(v) { return Array.isArray(v) && v.length === 3 && isFiniteNumber(v[0]) && isFiniteNumber(v[1]) && isFiniteNumber(v[2]); }
  function isPlainObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
  function own(obj, key) { return Object.prototype.hasOwnProperty.call(obj, key); }

  function unknownKeys(obj, allowed) {
    const out = [];
    for (const k of Object.keys(obj)) if (!allowed.includes(k)) out.push(k);
    return out;
  }

  function normalizeProject(raw) {
    const errors = [];
    const warnings = [];
    const err = (path, message, loc) => errors.push(Object.assign({ path, message }, loc || {}));
    const warn = (path, message, loc) => warnings.push(Object.assign({ path, message }, loc || {}));

    if (!isPlainObject(raw)) {
      err('$', '工程必须是一个 JSON 对象');
      return { ok: false, project: null, errors, warnings };
    }

    for (const k of unknownKeys(raw, ['bodies', 'steps'])) {
      warn(k, `未知的顶层字段 "${k}"`);
    }

    // ---- bodies -----------------------------------------------------------
    const bodies = [];
    const bodyIds = new Set();
    let fatal = false;

    if (!Array.isArray(raw.bodies)) {
      err('bodies', '缺少 bodies 数组');
      fatal = true;
    } else if (raw.bodies.length > LIMITS.bodies) {
      err('bodies', `刚体数量 ${raw.bodies.length} 超过上限 ${LIMITS.bodies}`);
      fatal = true;
    }
    const rawBodies = Array.isArray(raw.bodies) ? raw.bodies : [];
    // When bodies is missing entirely, every body reference in the steps would
    // also fail; suppress that cascade so the report stays about the root cause.
    const bodiesDeclared = Array.isArray(raw.bodies);
    for (let i = 0; i < Math.min(rawBodies.length, LIMITS.bodies); i++) {
      const b = rawBodies[i];
      const path = `bodies[${i}]`;
      if (!isPlainObject(b)) { err(path, '刚体必须是对象'); fatal = true; continue; }
      for (const k of unknownKeys(b, ['id', 'mass', 'inertia', 'initial', 'locked'])) {
        warn(`${path}.${k}`, `刚体 ${i} 的未知字段 "${k}"`, { body: typeof b.id === 'string' ? b.id : undefined });
      }
      if (typeof b.id !== 'string' || b.id.trim() === '') {
        err(`${path}.id`, '刚体 id 必须是非空字符串');
        fatal = true;
        continue;
      }
      const id = b.id;
      if (bodyIds.has(id)) {
        err(`${path}.id`, `刚体 id "${id}" 重复`, { body: id });
        fatal = true;
        continue;
      }
      bodyIds.add(id);
      let bad = false;
      if (!isFiniteNumber(b.mass) || b.mass <= 0) {
        err(`${path}.mass`, `刚体 "${id}" 的质量必须是大于 0 的有限数值`, { body: id });
        bad = true;
      } else if (!inRange(b.mass, RANGES.mass)) {
        err(`${path}.mass`, `刚体 "${id}" 的质量 ${b.mass} 超出可解范围 ${RANGES.mass[0]}–${RANGES.mass[1]}`, { body: id });
        bad = true;
      }
      if (!isFiniteNumber(b.inertia) || b.inertia <= 0) {
        err(`${path}.inertia`, `刚体 "${id}" 的转动惯量必须是大于 0 的有限数值`, { body: id });
        bad = true;
      } else if (!inRange(b.inertia, RANGES.inertia)) {
        err(`${path}.inertia`, `刚体 "${id}" 的转动惯量 ${b.inertia} 超出可解范围 ${RANGES.inertia[0]}–${RANGES.inertia[1]}`, { body: id });
        bad = true;
      }
      const initial = own(b, 'initial') ? b.initial : [0, 0, 0];
      if (!isVec3(initial)) {
        err(`${path}.initial`, `刚体 "${id}" 的 initial 必须是 3 个有限数值`, { body: id });
        bad = true;
      }
      const lockedRaw = own(b, 'locked') ? b.locked : [];
      const locked = [];
      if (!Array.isArray(lockedRaw)) {
        err(`${path}.locked`, `刚体 "${id}" 的 locked 必须是分量下标数组`, { body: id });
        bad = true;
      } else {
        for (let j = 0; j < lockedRaw.length; j++) {
          const c = lockedRaw[j];
          if (!Number.isInteger(c) || c < 0 || c > 2) {
            err(`${path}.locked[${j}]`, `刚体 "${id}" 的锁定分量 ${JSON.stringify(c)} 无效（只允许 0,1,2）`, { body: id });
            bad = true;
          } else if (!locked.includes(c)) {
            locked.push(c);
          }
        }
      }
      if (bad) { fatal = true; continue; }
      locked.sort((a, c) => a - c);
      bodies.push({
        id,
        mass: b.mass,
        inertia: b.inertia,
        initial: initial.slice(),
        locked,
      });
    }
    if (!fatal && bodies.length === 0) {
      err('bodies', '工程至少需要一个刚体');
      fatal = true;
    }

    // ---- steps ------------------------------------------------------------
    const steps = [];
    if (!Array.isArray(raw.steps)) {
      err('steps', '缺少 steps 数组');
      return { ok: false, project: null, errors, warnings };
    }
    if (raw.steps.length > LIMITS.steps) {
      err('steps', `拍数 ${raw.steps.length} 超过上限 ${LIMITS.steps}`);
    }
    for (let s = 0; s < Math.min(raw.steps.length, LIMITS.steps); s++) {
      const st = raw.steps[s];
      const sp = `steps[${s}]`;
      if (!isPlainObject(st)) { err(sp, `第 ${s} 拍必须是对象`, { step: s }); continue; }
      for (const k of unknownKeys(st, ['delta', 'rows'])) {
        warn(`${sp}.${k}`, `第 ${s} 拍的未知字段 "${k}"`, { step: s });
      }

      // delta
      const delta = {};
      const deltaRaw = own(st, 'delta') ? st.delta : {};
      if (!isPlainObject(deltaRaw)) {
        err(`${sp}.delta`, `第 ${s} 拍的 delta 必须是 刚体id -> [vx,vy,ω] 的对象`, { step: s });
      } else {
        for (const id of Object.keys(deltaRaw)) {
          if (!bodiesDeclared) break;
          if (!bodyIds.has(id)) {
            err(`${sp}.delta.${id}`, `第 ${s} 拍的冲击引用了不存在的刚体 "${id}"`, { step: s, body: id });
            continue;
          }
          if (!isVec3(deltaRaw[id])) {
            err(`${sp}.delta.${id}`, `第 ${s} 拍刚体 "${id}" 的冲击必须是 3 个有限数值`, { step: s, body: id });
            continue;
          }
          const oversize = deltaRaw[id].find((v, c) => !inRange(v, RANGES.impulse));
          if (oversize !== undefined) {
            err(`${sp}.delta.${id}`, `第 ${s} 拍刚体 "${id}" 的冲击 ${oversize} 超出可解范围 ±${RANGES.impulse[1]}`, { step: s, body: id });
            continue;
          }
          const b = bodies.find(x => x.id === id);
          const zeros = deltaRaw[id].map((v, c) => (b && b.locked.includes(c) ? 0 : v));
          for (const c of (b ? b.locked : [])) {
            if (deltaRaw[id][c] !== 0) {
              warn(`${sp}.delta.${id}[${c}]`, `第 ${s} 拍对刚体 "${id}" 的 ${COMP_NAMES[c]} 施加了冲击，但该分量已锁定，将被忽略`, { step: s, body: id });
            }
          }
          delta[id] = zeros;
        }
      }

      // rows
      const rows = [];
      const rowsRaw = own(st, 'rows') ? st.rows : [];
      if (!Array.isArray(rowsRaw)) {
        err(`${sp}.rows`, `第 ${s} 拍的 rows 必须是数组`, { step: s });
      } else {
        if (rowsRaw.length > LIMITS.rows) {
          err(`${sp}.rows`, `第 ${s} 拍有 ${rowsRaw.length} 条约束，超过上限 ${LIMITS.rows}`, { step: s });
        }
        for (let r = 0; r < Math.min(rowsRaw.length, LIMITS.rows); r++) {
          const row = rowsRaw[r];
          const rp = `${sp}.rows[${r}]`;
          if (!isPlainObject(row)) { err(rp, `第 ${s} 拍第 ${r} 条约束必须是对象`, { step: s, row: r }); continue; }
          for (const k of unknownKeys(row, ['op', 'terms'])) {
            warn(`${rp}.${k}`, `第 ${s} 拍约束 #${r} 的未知字段 "${k}"`, { step: s, row: r });
          }
          if (row.op !== 'ge' && row.op !== 'eq') {
            err(`${rp}.op`, `第 ${s} 拍约束 #${r} 的 op ${JSON.stringify(row.op)} 无效（只允许 "ge" 或 "eq"）`, { step: s, row: r });
            continue;
          }
          if (!isPlainObject(row.terms)) {
            err(`${rp}.terms`, `第 ${s} 拍约束 #${r} 缺少 terms 对象`, { step: s, row: r });
            continue;
          }
          const termIds = Object.keys(row.terms);
          if (termIds.length === 0) {
            err(`${rp}.terms`, `第 ${s} 拍约束 #${r} 没有引用任何刚体`, { step: s, row: r });
            continue;
          }
          if (termIds.length > LIMITS.terms) {
            err(`${rp}.terms`, `第 ${s} 拍约束 #${r} 涉及 ${termIds.length} 个刚体，超过上限 ${LIMITS.terms}`, { step: s, row: r });
            continue;
          }
          const terms = [];
          let rowBad = false;
          for (const id of termIds) {
            if (!bodiesDeclared) { rowBad = true; continue; }
            if (!bodyIds.has(id)) {
              err(`${rp}.terms.${id}`, `第 ${s} 拍约束 #${r} 引用了不存在的刚体 "${id}"`, { step: s, row: r, body: id });
              rowBad = true;
              continue;
            }
            if (!isVec3(row.terms[id])) {
              err(`${rp}.terms.${id}`, `第 ${s} 拍约束 #${r} 对刚体 "${id}" 的系数必须是 3 个有限数值`, { step: s, row: r, body: id });
              rowBad = true;
              continue;
            }
            terms.push({ body: id, coef: row.terms[id].slice() });
          }
          if (rowBad) continue;
          // Bound the coefficient magnitude: the solver is scale-free, but
          // coefficients past 1e9 lose enough precision to break the 1e-6
          // promise, so say so instead of silently returning mush.
          const huge = terms.find(t => t.coef.some(c => !inRange(c, RANGES.coefficient)));
          if (huge) {
            const c = huge.coef.find(v => !inRange(v, RANGES.coefficient));
            err(`${rp}.terms.${huge.body}`, `第 ${s} 拍约束 #${r} 对刚体 "${huge.body}" 的系数 ${c} 超出可解范围 ±${RANGES.coefficient[1]}`, { step: s, row: r, body: huge.body });
            continue;
          }
          const bMap = new Map(bodies.map(b => [b.id, b]));
          let allZero = true;
          for (const t of terms) {
            const b = bMap.get(t.body);
            for (let c = 0; c < 3; c++) {
              if (b && b.locked.includes(c)) {
                if (t.coef[c] !== 0) {
                  warn(`${rp}.terms.${t.body}[${c}]`, `第 ${s} 拍约束 #${r} 引用了刚体 "${t.body}" 的锁定分量 ${COMP_NAMES[c]}（恒为零）`, { step: s, row: r, body: t.body });
                }
              } else if (t.coef[c] !== 0) {
                allZero = false;
              }
            }
          }
          if (allZero) {
            warn(rp, `第 ${s} 拍约束 #${r} 在所有自由分量上系数为零，恒成立`, { step: s, row: r });
          }
          rows.push({ op: row.op, terms });
        }
      }
      steps.push({ delta, rows });
    }

    if (raw.steps.length === 0) {
      warn('steps', '工程没有任何拍，时间轴为空');
    }

    return {
      ok: errors.length === 0,
      project: { bodies, steps },
      errors,
      warnings,
    };
  }

  /** Describe a row in compact notation, e.g. "−vx(a) + vx(b) ≥ 0". */
  function formatRow(row) {
    const parts = [];
    for (const t of row.terms) {
      for (let c = 0; c < 3; c++) {
        const a = t.coef[c];
        if (a === 0) continue;
        const abs = Math.abs(a);
        const mag = abs === 1 ? '' : String(+abs.toFixed(6));
        const sign = a < 0 ? '−' : (parts.length ? '+' : '');
        parts.push(`${sign}${mag}${COMP_NAMES[c]}(${t.body})`);
      }
    }
    if (!parts.length) parts.push('0');
    return `${parts.join(' ')} ${OPS[row.op]}`;
  }

  const api = { LIMITS, COMP_NAMES, OPS, normalizeProject, formatRow, isVec3 };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Model = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
