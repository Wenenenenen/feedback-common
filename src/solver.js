/*!
 * material-variant-linker 求解核心
 * 纯逻辑、无 DOM 依赖，UMD 封装：浏览器挂到 window.MVSolver，Node 下 require 即可。
 *
 * 问题模型
 *  - F 个开关(<=12)，S 个四分量槽(<=8)，V 个插值变量(<=18)，变量宽度 1..4。
 *  - 变量条件用必开 on / 必关 off 集合描述；forbidden 规则可禁用整类开关组合。
 *  - 每个变量在所有它出现的合法组合里只占同一个位置（槽内连续分量，不可跨槽）。
 *  - 同一组合下分量不可重叠；互斥（从不在同一合法组合共现）的变量可复用同一分量区间。
 *  - 同槽变量必须使用相同插值方式（按槽统一，最严格且确定性的解释）。
 *  - pin 为全局分量号，锁定变量起始分量。
 * 优化目标（字典序两级）：
 *  1. 最小化用到的最大槽号（即槽数最小化）；
 *  2. 变量按名称 ASCII 升序，依次最小化各自起始分量号 p = slot*4 + start。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MVSolver = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const LIMITS = { maxFlags: 12, maxVaryings: 18, maxSlots: 8, maxWidth: 4 };
  const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
  const DEADLINE_MS = 9000; // 12 秒承诺内为字典序阶段与网页渲染留足余量

  // ---------------------------------------------------------------- 小工具
  function popcount(x) {
    x = x >>> 0;
    let n = 0;
    while (x) { x &= x - 1; n++; }
    return n;
  }

  function ctz(x) {
    let n = 0;
    while (((x >>> n) & 1) === 0) n++;
    return n;
  }

  function isPosInt(x) {
    return Number.isInteger(x) && x >= 0;
  }

  // ---------------------------------------------------------------- 输入校验
  /**
   * 校验项目结构。返回 { ok:true, proj } 或 { ok:false, code, reasons }。
   */
  function validate(raw) {
    const reasons = [];
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, code: 'invalid', reasons: ['项目必须是 JSON 对象'] };
    }
    const flags = raw.flags;
    const slots = raw.slots;
    const varyings = raw.varyings;
    const forbidden = raw.forbidden === undefined ? [] : raw.forbidden;

    if (!Array.isArray(flags)) reasons.push('缺少 flags 数组');
    if (!Array.isArray(varyings)) reasons.push('缺少 varyings 数组');
    if (!Number.isInteger(slots) || slots < 1 || slots > LIMITS.maxSlots) {
      reasons.push(`slots 必须是 1..${LIMITS.maxSlots} 的整数（收到 ${JSON.stringify(slots)}）`);
    }
    if (!Array.isArray(forbidden)) reasons.push('forbidden 必须是数组');
    if (reasons.length) return { ok: false, code: 'invalid', reasons };

    if (flags.length > LIMITS.maxFlags) {
      reasons.push(`开关数 ${flags.length} 超过上限 ${LIMITS.maxFlags}`);
    }
    if (varyings.length > LIMITS.maxVaryings) {
      reasons.push(`变量数 ${varyings.length} 超过上限 ${LIMITS.maxVaryings}`);
    }

    const flagIndex = new Map();
    flags.forEach((f, i) => {
      if (typeof f !== 'string' || !NAME_RE.test(f)) {
        reasons.push(`开关名 #${i} 不是合法 ASCII 标识（${JSON.stringify(f)}）`);
      } else if (flagIndex.has(f)) {
        reasons.push(`开关名重复：${f}`);
      } else flagIndex.set(f, i);
    });

    const names = new Set();
    const cleanVaryings = [];
    varyings.forEach((v, i) => {
      const errs = [];
      if (v === null || typeof v !== 'object' || Array.isArray(v)) {
        reasons.push(`变量 #${i} 必须是对象`);
        return;
      }
      if (typeof v.name !== 'string' || !NAME_RE.test(v.name)) {
        errs.push(`name 不是合法 ASCII 标识（${JSON.stringify(v.name)}）`);
      } else if (names.has(v.name)) {
        errs.push(`变量名重复：${v.name}`);
      }
      if (!Number.isInteger(v.width) || v.width < 1 || v.width > LIMITS.maxWidth) {
        errs.push(`变量 ${v.name || '#' + i} 的 width 必须是 1..4 的整数（收到 ${JSON.stringify(v.width)}）`);
      }
      if (typeof v.interpolation !== 'string' || v.interpolation.length === 0) {
        errs.push(`变量 ${v.name || '#' + i} 缺少 interpolation 字符串`);
      }
      const cond = checkCond(v, flagIndex, `变量 ${v.name || '#' + i}`);
      reasons.push(...cond.reasons);
      let pin = null;
      if (v.pin !== undefined && v.pin !== null) {
        if (!isPosInt(v.pin)) {
          errs.push(`变量 ${v.name || '#' + i} 的 pin 必须是非负整数（收到 ${JSON.stringify(v.pin)}）`);
        } else pin = v.pin;
      }
      if (errs.length) { reasons.push(...errs); return; }
      names.add(v.name);
      cleanVaryings.push({
        name: v.name,
        width: v.width,
        interpolation: v.interpolation,
        onMask: cond.onMask,
        offMask: cond.offMask,
        pin,
      });
    });

    const cleanForbidden = [];
    forbidden.forEach((rule, i) => {
      if (rule === null || typeof rule !== 'object' || Array.isArray(rule)) {
        reasons.push(`forbidden[${i}] 必须是对象`);
        return;
      }
      const cond = checkCond(rule, flagIndex, `forbidden[${i}]`);
      reasons.push(...cond.reasons);
      if (!cond.reasons.length) {
        cleanForbidden.push({ onMask: cond.onMask, offMask: cond.offMask, index: i });
      }
    });

    if (reasons.length) return { ok: false, code: 'invalid', reasons };
    return {
      ok: true,
      proj: {
        flags: flags.slice(),
        slots,
        varyings: cleanVaryings,
        forbidden: cleanForbidden,
      },
    };
  }

  function checkCond(obj, flagIndex, where) {
    const reasons = [];
    let onMask = 0, offMask = 0;
    for (const key of ['on', 'off']) {
      const arr = obj[key];
      if (arr === undefined || arr === null) continue;
      if (!Array.isArray(arr)) {
        reasons.push(`${where} 的 ${key} 必须是数组`);
        continue;
      }
      const seen = new Set();
      for (const f of arr) {
        if (!flagIndex.has(f)) {
          reasons.push(`${where} 的 ${key} 引用了未声明的开关 ${JSON.stringify(f)}`);
          continue;
        }
        const bit = flagIndex.get(f);
        if (seen.has(bit)) continue; // 集合语义，容忍重复
        seen.add(bit);
        if (key === 'on') onMask |= 1 << bit;
        else offMask |= 1 << bit;
      }
    }
    if ((onMask & offMask) !== 0) {
      reasons.push(`${where} 的 on/off 同时包含同一开关，条件永不可满足`);
    }
    return { reasons, onMask, offMask };
  }

  // ---------------------------------------------------------------- 主入口
  /**
   * 求解一个项目。
   * @returns {
   *   status:'ok'|'error'|'timeout',
   *   errorCode?: 'invalid'|'no-combination'|'pin-out-of-range'|'unsolvable'|'timeout',
   *   reasons?: string[], ...
   * }
   */
  function analyze(raw, opts) {
    const t0 = Date.now();
    const checked = validate(raw);
    if (!checked.ok) {
      return { status: 'error', errorCode: checked.code, reasons: checked.reasons, elapsedMs: 0 };
    }
    const proj = checked.proj;
    const F = proj.flags.length;
    const S = proj.slots;
    const totalCombos = 1 << F;

    // ---- 1. 枚举合法开关组合（forbidden 满足即排除） ----
    const legalCombos = [];
    const killedBy = new Map(); // combo -> 第一条命中的 forbidden 下标
    for (let c = 0; c < totalCombos; c++) {
      let banned = -1;
      for (const rule of proj.forbidden) {
        if ((c & rule.onMask) === rule.onMask && (c & rule.offMask) === 0) {
          banned = rule.index;
          break;
        }
      }
      if (banned >= 0) killedBy.set(c, banned);
      else legalCombos.push(c);
    }
    if (legalCombos.length === 0) {
      const reasons = [
        `没有合法开关组合：${proj.forbidden.length} 条 forbidden 规则排除了全部 ${totalCombos} 种组合`,
      ];
      proj.forbidden.forEach((r) => {
        reasons.push(`  · forbidden[${r.index}]：必开 ${maskNames(r.onMask, proj.flags) || '（无）'}，` +
          `必关 ${maskNames(r.offMask, proj.flags) || '（无）'}`);
      });
      return { status: 'error', errorCode: 'no-combination', reasons, elapsedMs: Date.now() - t0 };
    }

    // ---- 2. 每个变量的活跃组合掩码、共现关系 ----
    const V = proj.varyings.length;
    const activeMask = new Uint32Array(V); // 位 i 对应 legalCombos[i]
    legalCombos.forEach((c, ci) => {
      for (let v = 0; v < V; v++) {
        const d = proj.varyings[v];
        if ((c & d.onMask) === d.onMask && (c & d.offMask) === 0) {
          activeMask[v] |= 1 << ci;
        }
      }
    });
    const activeVars = [];
    const inactiveVars = [];
    for (let v = 0; v < V; v++) {
      (activeMask[v] ? activeVars : inactiveVars).push(v);
    }
    const n = activeVars.length;
    const coOccur = []; // 仅活跃变量之间
    for (let i = 0; i < n; i++) {
      coOccur.push(new Uint8Array(n));
      const vi = activeVars[i];
      for (let j = 0; j < n; j++) {
        if (i !== j && (activeMask[vi] & activeMask[activeVars[j]]) !== 0) {
          coOccur[i][j] = 1;
        }
      }
    }

    // ---- 3. pin 越界检查 ----
    const pinReasons = [];
    proj.varyings.forEach((d, v) => {
      if (d.pin === null) return;
      const slot = d.pin >> 2;
      const start = d.pin & 3;
      if (d.pin >= 4 * S) {
        pinReasons.push(`变量 ${d.name} 的 pin=${d.pin} 超出全局分量范围 [0, ${4 * S - 1}]（项目只有 ${S} 槽）`);
      } else if (start + d.width > 4) {
        pinReasons.push(`变量 ${d.name} 的 pin=${d.pin} 起始分量 ${start} 加宽度 ${d.width} 越过槽边界（槽内仅 4 分量）`);
      }
    });
    if (pinReasons.length) {
      return { status: 'error', errorCode: 'pin-out-of-range', reasons: pinReasons, elapsedMs: Date.now() - t0 };
    }

    // ---- 4. 候选位置（按 p 升序） ----
    // placements[i] = [{p, slot, start}]，i 为活跃变量序号
    const placements = [];
    for (let i = 0; i < n; i++) {
      const d = proj.varyings[activeVars[i]];
      const list = [];
      if (d.pin !== null) {
        list.push({ p: d.pin, slot: d.pin >> 2, start: d.pin & 3 });
      } else {
        for (let slot = 0; slot < S; slot++) {
          for (let start = 0; start + d.width <= 4; start++) {
            list.push({ p: slot * 4 + start, slot, start });
          }
        }
      }
      placements.push(list);
    }

    // ---- 5. 位置级冲突表 cmask[i][a][j]：j 的哪些候选与 (i 的 a 位置) 冲突 ----
    const cmask = [];
    for (let i = 0; i < n; i++) {
      const di = proj.varyings[activeVars[i]];
      const rowI = [];
      for (let a = 0; a < placements[i].length; a++) {
        const pa = placements[i][a];
        const perJ = new Array(n).fill(0);
        for (let j = 0; j < n; j++) {
          if (j === i) continue;
          const dj = proj.varyings[activeVars[j]];
          let m = 0;
          for (let b = 0; b < placements[j].length; b++) {
            const pb = placements[j][b];
            if (pa.slot !== pb.slot) continue;
            let clash = false;
            // 同槽插值方式必须一致
            if (di.interpolation !== dj.interpolation) clash = true;
            // 同槽区间重叠且两变量会在某合法组合共现
            if (!clash && coOccur[i][j] &&
              pa.start < pb.start + dj.width && pb.start < pa.start + di.width) {
              clash = true;
            }
            if (clash) m |= 1 << b;
          }
          perJ[j] = m >>> 0;
        }
        rowI.push(perJ);
      }
      cmask.push(rowI);
    }

    // ---- 6. 槽数下界：任一合法组合所需分量总量 / 4，以及 pin 占据的槽 ----
    // 预计算去重后的「组合模式」：活跃变量集合（位掩码）+ 宽度需求。
    // 许多开关组合对应完全相同的活跃变量集合（尤其无条件变量），去重后容量检查只看唯一模式，
    // 全共现场景下 4096 个组合会塌缩成 1 个模式。
    const patternByMask = new Map(); // mask -> { mask, need }
    let lb = 0;
    for (const c of legalCombos) {
      let mask = 0, need = 0;
      for (let i = 0; i < n; i++) {
        const d = proj.varyings[activeVars[i]];
        if ((c & d.onMask) === d.onMask && (c & d.offMask) === 0) {
          mask |= 1 << i;
          need += d.width;
        }
      }
      if (!patternByMask.has(mask)) {
        patternByMask.set(mask, { mask, need });
      }
      lb = Math.max(lb, Math.ceil(need / 4));
    }
    const comboVars = [...patternByMask.values()];
    // 加强下界：逐组合、逐插值方式统计分量需求。同槽插值必须一致，故不同插值方式的
    // 活跃变量不能共槽，每个插值组各自需要 ceil(组宽度/4) 个槽，求和是更紧的下界。
    for (const c of legalCombos) {
      const widthByInterp = new Map();
      let hasWidth4 = 0;
      for (let i = 0; i < n; i++) {
        const d = proj.varyings[activeVars[i]];
        if ((c & d.onMask) === d.onMask && (c & d.offMask) === 0) {
          widthByInterp.set(d.interpolation, (widthByInterp.get(d.interpolation) || 0) + d.width);
          if (d.width === 4) hasWidth4++;
        }
      }
      let slotsForCombo = 0;
      for (const w of widthByInterp.values()) slotsForCombo += Math.ceil(w / 4);
      lb = Math.max(lb, slotsForCombo, hasWidth4);
    }
    for (let i = 0; i < n; i++) {
      const d = proj.varyings[activeVars[i]];
      if (d.pin !== null) lb = Math.max(lb, (d.pin >> 2) + 1);
    }
    lb = Math.min(lb, S);

    const deadline = t0 + DEADLINE_MS;
    const stats = { nodes: 0, feasibilitySolves: 0, timedOut: false };

    // 位置掩码：限定只允许 p < 4*L
    function domainMask(i, L) {
      let m = 0;
      const list = placements[i];
      for (let a = 0; a < list.length; a++) {
        if (list[a].p < 4 * L) m |= 1 << a;
      }
      return m >>> 0;
    }

    // 预计算每个变量每个候选位置的「全局分量位掩码」：位 p 对应全局分量 p（最多 32 位）。
    // 容量检查时把一个变量当前域所有候选的掩码 OR 起来，即它可能占用的分量集合。
    const placeCompBits = placements.map((list, i) => {
      const dWidth = proj.varyings[activeVars[i]].width;
      return list.map((pl) => {
        let m = 0;
        for (let q = pl.start; q < pl.start + dWidth; q++) m |= 1 << (pl.slot * 4 + q);
        return m >>> 0;
      });
    });

    /**
     * 组合容量剪枝：只重算含变量 i 的唯一组合模式（全共现时仅 1 个）。
     * 单模式 = OR 其活跃变量当前候选分量掩码，popcount 小于需求即冲突。
     * 热路径内联分量并集计算，避免 Map 查表与函数调用开销。
     */
    function capacityOkFor(i, dom, assigned) {
      const idxs = patternIdxOfVar[i];
      for (let t = 0; t < idxs.length; t++) {
        const pi = idxs[t];
        let u = 0;
        const vars = patternVars[pi];
        for (let q = 0; q < vars.length; q++) {
          const k = vars[q];
          let dm = assigned[k] >= 0 ? (1 << assigned[k]) : dom[k];
          const pb = placeCompBits[k];
          while (dm) {
            const b = dm & (0 - dm);
            dm = (dm ^ b) >>> 0;
            u |= pb[ctz(b)];
          }
        }
        if (popcount(u) < comboVars[pi].need) return false;
      }
      return true;
    }

    // 每个模式的活跃变量列表（数组形式，避免搜索中反复位扫描）
    const patternVars = comboVars.map((cv) => {
      const list = [];
      let bits = cv.mask;
      while (bits) {
        const b = bits & (0 - bits);
        bits = (bits ^ b) >>> 0;
        list.push(ctz(b));
      }
      return list;
    });
    // 变量 i 出现在哪些模式下标
    const patternIdxOfVar = Array.from({ length: n }, () => []);
    comboVars.forEach((cv, pi) => {
      let bits = cv.mask;
      while (bits) {
        const b = bits & (0 - bits);
        bits = (bits ^ b) >>> 0;
        patternIdxOfVar[ctz(b)].push(pi);
      }
    });

    // 邻居表：与变量 i 存在任何位置级冲突可能的变量（cmask 非零对称）
    const neighbors = Array.from({ length: n }, (_, i) => {
      const list = [];
      for (let j = 0; j < n; j++) {
        if (j === i) continue;
        let any = false;
        for (let a = 0; a < placements[i].length; a++) {
          if (cmask[i][a][j] !== 0) { any = true; break; }
        }
        if (any) list.push(j);
      }
      return list;
    });

      // 弧相容预处理（轻量单遍）：删除在任何邻居当前域里完全无支持的死值。
      // 不做 AC-3 不动点——n=18、每 search 重复调用时，队列传播常数过大。
      function arcConsistency(dom) {
        for (let i = 0; i < n; i++) {
          if (popcount(dom[i]) <= 1) continue;
          let supportMask = 0;
          let mb = dom[i];
          while (mb) {
            const bit = mb & (0 - mb);
            mb = (mb ^ bit) >>> 0;
            const a = ctz(bit);
            let supported = true;
            for (const j of neighbors[i]) {
              if (dom[j] === 0) continue;
              if ((cmask[i][a][j] & dom[j]) === dom[j]) { supported = false; break; }
            }
            if (supported) supportMask |= bit;
          }
          if (supportMask === 0) return false;
          dom[i] = supportMask;
        }
        return true;
      }

    /**
     * FC-CBJ 可行性求解。
     * @param fixedArr 预置赋值（pin 或字典序阶段已确定的变量），元素为位置下标或 -1
     * @param L 当前允许的最大槽数（位置 p < 4L）
     * @returns 赋值数组（位置下标），null 表示无解，'timeout' 表示超时
     */
    function search(fixedArr, L) {
      stats.feasibilitySolves++;
      const dom = new Uint32Array(n);
      const assigned = new Int8Array(n).fill(-1); // 位置下标
      const cs = new Uint32Array(n);              // 冲突集（变量位掩码）
      const level = new Int16Array(n).fill(-1);   // 赋值次序，CBJ 回跳用
      const slotCount = new Int16Array(S);         // 每槽当前占用变量数（引用计数，回退无状态漂移）

      for (let i = 0; i < n; i++) dom[i] = domainMask(i, L);

      // 应用预置赋值并做初始传播
      const fixed = fixedArr.slice();
      for (let i = 0; i < n; i++) {
        if (fixed[i] < 0) continue;
        if (((dom[i] >>> fixed[i]) & 1) === 0) return null;
        dom[i] = 1 << fixed[i];
      }
      // 按固定变量逐个传播，任一 DWO 立即无解
      const fixedOrder = [];
      for (let i = 0; i < n; i++) if (fixed[i] >= 0) fixedOrder.push(i);
      // 预置赋值之间先做成对冲突预检（cmask 对称）
      for (let x = 0; x < fixedOrder.length; x++) {
        const i = fixedOrder[x];
        for (let y = x + 1; y < fixedOrder.length; y++) {
          const j = fixedOrder[y];
          if ((cmask[i][fixed[i]][j] >>> fixed[j]) & 1) return null;
        }
      }
      for (const i of fixedOrder) {
        const v = fixed[i];
        assigned[i] = v;
        level[i] = fixedOrder.indexOf(i);
        slotCount[placements[i][v].slot]++;
        for (let j = 0; j < n; j++) {
          if (j === i || assigned[j] >= 0) continue;
          const bad = cmask[i][v][j] & dom[j];
          if (bad === dom[j] && dom[j] !== 0) return null;
          if (bad) { dom[j] = (dom[j] & ~bad) >>> 0; cs[j] = (cs[j] | (1 << i) | cs[i]) >>> 0; }
        }
        if (dom[i] === 0) return null;
      }

      // 弧相容预处理：单遍清除死值
      if (!arcConsistency(dom)) return null;

      let assignCount = fixedOrder.length;

      // 对称性剪枝安全条件：
      //  (1) 项目里不存在任何 pin 变量——pin 会把变量锚定到具体槽，空槽不再可交换；
      //  (2) 当前已占用槽构成紧致前缀（0..k-1 占用、k.. 全空）。
      // 两条同时满足时，给新变量开一个编号更大的空槽总可重命名为最小空槽，故可剪枝。
      const anyPin = activeVars.some((vi) => proj.varyings[vi].pin !== null);
      const symEnabled = !anyPin;
      let symOk = symEnabled;
      if (fixedOrder.length) {
        const occ = new Uint8Array(S);
        for (const i of fixedOrder) occ[placements[i][fixed[i]].slot] = 1;
        let seenEmpty = false;
        for (let s = 0; s < S; s++) {
          if (!occ[s]) seenEmpty = true;
          else if (seenEmpty) { symOk = false; break; }
        }
      }

      function minEmptySlot() {
        for (let s = 0; s < S; s++) if (slotCount[s] === 0) return s;
        return S;
      }

      // 教科书 FC-CBJ（Prosser 1993）。关键事实：
      //  - 域撤销用 domUndo 精确配对回滚；
      //  - 冲突集 cs 从不显式回滚——它是累积的 nogood 记录，残留条目对未赋值变量仍语义合法，
      //    所有"清理"经 rcs 合并与回跳自然完成（见 Prosser 论文，cs 只增不减、随搜索路径解释）。
      // backtrack 返回：true | 'timeout' | { mask }（mask 为死端冲突集，已含本变量）
      const domUndo = []; // { j, bits } 被收窄的域

      // 部分分配 nogood 记忆：记录已证伪的「已赋值 (变量,位置) 集合」。
      // 动态变量序下相同部分分配可能从不同路径到达，命中即剪枝，消除重复子树。
      const nogood = new Set();
      function assignmentKey() {
        const parts = [];
        for (let k = 0; k < n; k++) if (assigned[k] >= 0) parts.push(k + ':' + assigned[k]);
        return parts.join(',');
      }

      // 预计算每个活跃变量的静态约束度数（共现伙伴数）与宽度，供 MRV 平局启发式
      const staticDegree = new Uint16Array(n);
      for (let k = 0; k < n; k++) {
        let d = 0;
        for (let j = 0; j < n; j++) if (coOccur[k][j]) d++;
        staticDegree[k] = d;
      }

      function backtrack() {
        if (assignCount === n) return true;
        if ((stats.nodes++ & 1023) === 0 && Date.now() > deadline) {
          stats.timedOut = true;
          return 'timeout';
        }
        // nogood 命中：同样的部分分配此前已证伪
        const aKey = assignmentKey();
        if (nogood.has(aKey)) return { mask: 0 };
        // 变量选择：MRV 优先；平局依次按 约束度数、变量宽度、变量序号（最受限者优先）。
        // 宽度大的变量摆放余地小，提前赋值能尽早暴露容量/插值冲突，避免深搜后才失败。
        let i = -1, bestSize = Infinity, bestDegree = -1, bestWidth = -1;
        for (let k = 0; k < n; k++) {
          if (assigned[k] >= 0) continue;
          const size = popcount(dom[k]);
          if (size === 0) return { mask: cs[k] };
          const degree = staticDegree[k];
          const width = proj.varyings[activeVars[k]].width;
          if (size < bestSize ||
            (size === bestSize && degree > bestDegree) ||
            (size === bestSize && degree === bestDegree && width > bestWidth) ||
            (size === bestSize && degree === bestDegree && width === bestWidth && (i < 0 || k < i))) {
            i = k; bestSize = size; bestDegree = degree; bestWidth = width;
          }
        }

        // 值排序 + 提前容量过滤：先按「复用已占用槽 → 槽号 → 起始分量」排序，
        // 再用一次临时赋值的容量检查剔除必然放不下的值，避免进入递归后才失败。
        const cand = [];
        let mb0 = dom[i];
        while (mb0) {
          const bit = mb0 & (0 - mb0);
          mb0 = (mb0 ^ bit) >>> 0;
          const a = ctz(bit);
          const pl0 = placements[i][a];
          cand.push({ a, slot: pl0.slot, p: pl0.p, occupied: slotCount[pl0.slot] > 0 });
        }
        cand.sort((x, y) =>
          (y.occupied - x.occupied) ||       // 已占用槽优先
          (x.slot - y.slot) ||               // 再按槽号（空槽即最小空槽优先）
          (x.p - y.p));                      // 最后按起始分量
        // 容量预筛：临时把 i 固定到该值，检查相关组合模式
        const viable = [];
        for (const cv of cand) {
          assigned[i] = cv.a;
          if (capacityOkFor(i, dom, assigned)) viable.push(cv);
          assigned[i] = -1;
        }
        if (viable.length === 0) {
          // 所有候选都过不了容量关：当前部分赋值无解，归因于 i
          cs[i] = (cs[i] | (1 << i)) >>> 0;
          return { mask: cs[i] };
        }
        let rcs = 0;
        const frameMark = domUndo.length;

        for (const candVal of viable) {
          const v = candVal.a;
          const pl = placements[i][v];

          // 对称性剪枝：已占用槽为紧致前缀时，空槽等价，新变量进空槽只能进编号最小者
          if (symOk && slotCount[pl.slot] === 0 && pl.slot > minEmptySlot()) continue;

          let wipeJ = -1;
          const valueMark = domUndo.length;
          for (let j = 0; j < n; j++) {
            if (j === i || assigned[j] >= 0) continue;
            const bad = (cmask[i][v][j] & dom[j]) >>> 0;
            if (bad === 0) continue;
            if (bad === dom[j]) { wipeJ = j; break; }
            domUndo.push({ j, bits: bad });
            dom[j] = (dom[j] & ~bad) >>> 0;
            // 前向检查冲突集：删除 (i,v) 与 j 的值，j 的冲突集并入 i 的冲突集与 i 本身
            cs[j] = (cs[j] | cs[i] | (1 << i)) >>> 0;
          }

          if (wipeJ < 0) {
            assigned[i] = v;
            level[i] = assignCount;
            slotCount[pl.slot]++;
            assignCount++;
            // 全局容量剪枝：只查含当前变量 i 的合法组合
            const capOk = capacityOkFor(i, dom, assigned);
            const r = capOk ? backtrack() : { mask: (1 << i) };
            assignCount--;
            assigned[i] = -1;
            level[i] = -1;
            slotCount[pl.slot]--;

            if (r === true) return true;
            if (r === 'timeout') return 'timeout';
            restoreDom(valueMark);
            if (!capOk) {
              // 容量冲突归因于当前赋值 i
              rcs = (rcs | (1 << i)) >>> 0;
              continue;
            }
            if (((r.mask >>> i) & 1) === 0) {
              // i 不在死端冲突集：继续向上冒泡
              return r;
            }
            // 吞掉回跳：死端信息并入本变量的 rcs，试下一个值
            rcs = (rcs | r.mask) >>> 0;
          } else {
            // DWO：(i,v) 与 j 的整个当前域冲突
            rcs = (rcs | cs[wipeJ] | (1 << i)) >>> 0;
            restoreDom(valueMark);
          }
        }

        // 所有值耗尽：cs[i] ← cs[i] ∪ rcs，回跳到 cs[i] 中最深的已赋值冲突变量
        cs[i] = (cs[i] | rcs) >>> 0;
        restoreDom(frameMark);
        // 记录该部分分配为 nogood（键在选 i 之前已生成，对应不含 i 赋值的当前状态）
        nogood.add(aKey);
        return { mask: cs[i] };

        function restoreDom(mark) {
          while (domUndo.length > mark) {
            const u = domUndo.pop();
            dom[u.j] = (dom[u.j] | u.bits) >>> 0;
          }
        }
      }

      const r = backtrack();
      if (r === true) {
        return assigned.map((v) => (v < 0 ? -1 : v));
      }
      if (r === 'timeout' || stats.timedOut) return 'timeout';
      // 根帧死路（mask 中无已赋值祖先）：整体不可解
      return null;
    }

    // ---- 7. 第一级：最小化最大槽号 ----
    // 贪心装填快速求可行上界：宽度降序，每个变量放进第一个与已放变量相容的候选位置。
    // 成功则得到可行槽数 greedyL，把最小槽搜索上界从 S 收窄到 greedyL；失败不影响正确性。
    function greedyPack(L) {
      const order = activeVars.map((_, i) => i).sort((a, b) => {
        const wa = proj.varyings[activeVars[a]].width, wb = proj.varyings[activeVars[b]].width;
        return wb - wa;
      });
      const ans = new Array(n).fill(-1);
      const used = []; // 已放置 { i, a }
      for (const i of order) {
        const list = placements[i];
        let placed = -1;
        for (let a = 0; a < list.length; a++) {
          if (list[a].p >= 4 * L) break;
          let ok = true;
          for (const u of used) {
            if ((cmask[i][a][u.i] >>> u.a) & 1) { ok = false; break; }
          }
          if (ok) { placed = a; break; }
        }
        if (placed < 0) return null;
        ans[i] = placed;
        used.push({ i, a: placed });
      }
      return ans;
    }
    // 贪心装填给出一个可行上界（仅加速用，first-fit 可能失败，不影响正确性）
    let greedyL = S;
    let greedyAssign = null;
    for (let L = lb; L <= S; L++) {
      const g = greedyPack(L);
      if (g !== null) { greedyL = L; greedyAssign = g; break; }
    }

    // 可行性权威判定：在最大槽数 S 上做完整搜索，决定「有解/无解」。
    // 给它独立的硬预算（deadline），保证这个结论一定能在 12 秒内得出。
    let bestL = -1, bestAssign = null;
    const fullSearchS = search(new Array(n).fill(-1), S);
    if (fullSearchS === 'timeout') {
      // S 槽在硬预算内仍无法判定：极罕见，按超时返回并保留（无成功导出可覆盖）
      return {
        status: 'timeout', errorCode: 'timeout',
        reasons: ['求解超过时间预算仍无法判定可行性，已中止（可尝试减少变量或放宽约束）'],
        elapsedMs: Date.now() - t0, stats,
      };
    }
    if (fullSearchS !== null) {
      // S 可行：以更紧的上界（贪心若成功则用贪心槽数，否则用 S）为起点，自顶向下求最小槽。
      // 每个 L 只有三种结论：找到可行解（继续下探）、证明无解（更小 L 必然无解，停止且最优）、
      // 超时（无法判定，停在当前已验证最优解并标记 optimalGap）。
      const upperL = greedyAssign !== null ? greedyL : S;
      const upperAssign = greedyAssign !== null ? greedyAssign : fullSearchS;
      bestL = upperL; bestAssign = upperAssign;
      let provedMinimal = false;
      for (let L = upperL - 1; L >= lb; L--) {
        if (Date.now() > deadline) { stats.optimalGap = true; break; }
        const r = search(new Array(n).fill(-1), L);
        if (r === 'timeout') { stats.optimalGap = true; break; }
        if (r !== null) {
          bestL = L; bestAssign = r;
          if (L === lb) { provedMinimal = true; break; } // 已到下界，必然最优
        } else {
          provedMinimal = true; break; // L 无解且 L+1 可行 -> L+1 即最小
        }
      }
      if (bestL === lb) provedMinimal = true;
      stats.provedMinimal = provedMinimal && !stats.optimalGap;
    }
    if (bestAssign === null) {
      const reasons = [
        `空间无解：${S} 个槽（${4 * S} 个分量）无法容纳所有合法组合的约束`,
      ];
      // 给出可操作的诊断
      const perCombo = legalCombos.map((c) => {
        let need = 0;
        const namesHere = [];
        for (let i = 0; i < n; i++) {
          const d = proj.varyings[activeVars[i]];
          if ((c & d.onMask) === d.onMask && (c & d.offMask) === 0) {
            need += d.width; namesHere.push(d.name);
          }
        }
        return { c, need, namesHere };
      }).sort((a, b) => b.need - a.need);
      const top = perCombo.slice(0, 3);
      top.forEach((t) => {
        reasons.push(`  · 组合 [${comboLabel(t.c, proj.flags)}] 需要 ${t.need} 个分量` +
          `${t.need > 4 * S ? '，已超总容量 ' + 4 * S : ''}：${t.namesHere.join(', ')}`);
      });
      const interpGroups = new Map();
      for (let i = 0; i < n; i++) {
        const d = proj.varyings[activeVars[i]];
        if (!interpGroups.has(d.interpolation)) interpGroups.set(d.interpolation, []);
        interpGroups.get(d.interpolation).push(d.name);
      }
      if (interpGroups.size > 1) {
        reasons.push('  · 同槽插值方式必须一致，不同插值方式的变量不能共槽，可能造成碎片化：' +
          [...interpGroups.entries()].map(([k, v]) => `${k}(${v.join(',')})`).join('；'));
      }
      return {
        status: 'error', errorCode: 'unsolvable', reasons,
        elapsedMs: Date.now() - t0, stats,
      };
    }

    // ---- 8. 第二级：名称 ASCII 升序，字典序最小化起始分量序列 ----
    // 注意：activeVars 的元素是「原始 varyings 下标」，而 placements/committed/search
    // 一律按「活跃序下标」索引，二者必须经 activePos 映射，不能混用。
    const activePos = new Map(activeVars.map((origIdx, activeIdx) => [origIdx, activeIdx]));
    const lexOrderOrig = activeVars.slice().sort((a, b) =>
      proj.varyings[a].name < proj.varyings[b].name ? -1 :
        proj.varyings[a].name > proj.varyings[b].name ? 1 : 0);
    const committed = new Array(n).fill(-1);
    for (let i = 0; i < n; i++) {
      if (proj.varyings[activeVars[i]].pin !== null) committed[i] = bestAssign[i];
    }
    for (const origVi of lexOrderOrig) {
      const vi = activePos.get(origVi);
      if (committed[vi] >= 0) continue;
      let chosen = -1;
      const list = placements[vi];
      for (let a = 0; a < list.length; a++) {
        if (list[a].p >= 4 * bestL) continue;
        const trial = committed.slice();
        trial[vi] = a;
        const r = search(trial, bestL);
        if (r === 'timeout') {
          return {
            status: 'timeout', errorCode: 'timeout',
            reasons: ['字典序优化阶段超过 12 秒，已中止'],
            elapsedMs: Date.now() - t0, stats,
          };
        }
        if (r !== null) { chosen = a; break; }
      }
      if (chosen < 0) {
        // 不应发生：bestAssign 本身可行
        return {
          status: 'error', errorCode: 'unsolvable',
          reasons: ['字典序优化内部错误：可行解未能延续，请报告此项目数据'],
          elapsedMs: Date.now() - t0, stats,
        };
      }
      committed[vi] = chosen;
    }

    // ---- 9. 组装结果 ----
    const alloc = new Array(V).fill(null);
    let maxSlotUsed = -1;
    for (let i = 0; i < n; i++) {
      const d = proj.varyings[activeVars[i]];
      const pl = placements[i][committed[i]];
      alloc[activeVars[i]] = {
        name: d.name, width: d.width, interpolation: d.interpolation,
        slot: pl.slot, start: pl.start, p: pl.p, pin: d.pin,
        components: range(pl.start, pl.start + d.width),
        activeComboCount: popcount(activeMask[activeVars[i]]),
      };
      maxSlotUsed = Math.max(maxSlotUsed, pl.slot);
    }

    const result = {
      status: 'ok',
      elapsedMs: Date.now() - t0,
      stats,
      project: {
        flags: proj.flags.slice(),
        slots: S,
        forbidden: proj.forbidden.map((r) => ({
          index: r.index,
          on: namesOf(r.onMask, proj.flags),
          off: namesOf(r.offMask, proj.flags),
        })),
      },
      limits: { totalCombos, legalComboCount: legalCombos.length },
      lowerBoundSlots: lb,
      slotsUsed: maxSlotUsed + 1,
      varyings: proj.varyings.map((d, v) => {
        const a = alloc[v];
        if (a) return { ...a, active: true };
        return {
          name: d.name, width: d.width, interpolation: d.interpolation,
          pin: d.pin, active: false, activeComboCount: 0,
          on: namesOf(d.onMask, proj.flags), off: namesOf(d.offMask, proj.flags),
        };
      }),
      legalCombos: legalCombos.map((c, ci) => ({
        mask: c,
        index: ci,
        on: namesOf(c, proj.flags),
        off: proj.flags.filter((_, b) => ((c >>> b) & 1) === 0),
        entries: activeVars
          .filter((vi) => {
            const d = proj.varyings[vi];
            return (c & d.onMask) === d.onMask && (c & d.offMask) === 0;
          })
          .map((vi) => {
            const a = alloc[vi];
            return {
              name: a.name, slot: a.slot, start: a.start, components: a.components,
              interpolation: a.interpolation, width: a.width,
            };
          })
          .sort((x, y) => x.slot - y.slot || x.start - y.start),
      })),
      // 供 UI 判断任意勾选状态是否被 forbidden 命中
      isLegal(comboMask) {
        return legalCombos.includes(comboMask);
      },
      forbiddenRuleFor(comboMask) {
        for (const rule of proj.forbidden) {
          if ((comboMask & rule.onMask) === rule.onMask && (comboMask & rule.offMask) === 0) {
            return {
              index: rule.index,
              on: namesOf(rule.onMask, proj.flags),
              off: namesOf(rule.offMask, proj.flags),
            };
          }
        }
        return null;
      },
    };
    result.exports = buildExports(result);
    return result;
  }

  // ---------------------------------------------------------------- 导出物
  function buildExports(r) {
    // 统一槽表：每个槽记录插值方式与 4 个分量的占用变量
    const slotTable = [];
    for (let s = 0; s < r.slotsUsed; s++) {
      const components = [null, null, null, null];
      let interpolation = null;
      for (const v of r.varyings) {
        if (!v.active || v.slot !== s) continue;
        interpolation = v.interpolation;
        for (const c of v.components) {
          components[c] = { variable: v.name, width: v.width, pin: v.pin !== null };
        }
      }
      slotTable.push({
        slot: s,
        interpolation,
        components,
        empty: components.every((c) => c === null),
      });
    }
    const unified = {
      kind: 'material-variant-unified-slot-table',
      version: 1,
      generatedAt: new Date().toISOString(),
      flags: r.project.flags,
      slotsDeclared: r.project.slots,
      slotsUsed: r.slotsUsed,
      legalComboCount: r.limits.legalComboCount,
      solver: { elapsedMs: r.elapsedMs, lowerBoundSlots: r.lowerBoundSlots, nodes: r.stats.nodes },
      varyings: r.varyings.filter((v) => v.active).map((v) => ({
        name: v.name, slot: v.slot, start: v.start, width: v.width,
        components: v.components, interpolation: v.interpolation,
        pin: v.pin, activeInVariants: v.activeComboCount,
      })),
      inactiveVaryings: r.varyings.filter((v) => !v.active).map((v) => ({
        name: v.name, reason: 'on/off 条件在任何合法组合下均不满足', on: v.on, off: v.off,
      })),
      slots: slotTable,
    };

    const perVariant = {
      kind: 'material-variant-per-variant-interface',
      version: 1,
      generatedAt: unified.generatedAt,
      flags: r.project.flags,
      variants: r.legalCombos.map((c) => ({
        variant: c.index,
        on: c.on,
        off: c.off,
        interface: c.entries.map((e) => ({
          variable: e.name, slot: e.slot, start: e.start,
          components: e.components, interpolation: e.interpolation,
        })),
      })),
    };
    return { unified, perVariant };
  }

  function range(a, b) {
    const out = [];
    for (let k = a; k < b; k++) out.push(k);
    return out;
  }

  function namesOf(mask, flags) {
    const out = [];
    for (let i = 0; i < flags.length; i++) if ((mask >>> i) & 1) out.push(flags[i]);
    return out;
  }

  function maskNames(mask, flags) {
    return namesOf(mask, flags).join(', ');
  }

  function comboLabel(c, flags) {
    const on = [], off = [];
    for (let i = 0; i < flags.length; i++) {
      ((c >>> i) & 1 ? on : off).push(flags[i]);
    }
    return `开 ${on.join('&') || '—'} / 关 ${off.join('&') || '—'}`;
  }

  return { analyze, validate, LIMITS, DEADLINE_MS };
});
