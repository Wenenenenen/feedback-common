/*
 * descriptor-perturb-reel — 自实现图形命令流绑定 / 描述符扰动状态机
 * ------------------------------------------------------------------
 * 纯函数式核心，无任何图形校验层 / 第三方依赖。
 * 同时支持浏览器 (window.DPEngine) 与 Node (module.exports)。
 *
 * 规则来源：samples/descriptor-perturb-cases.zip 内 spec.md
 *   - GRAPHICS / COMPUTE 双绑定点状态完全隔离
 *   - pc_compat / set_compat 前缀兼容定义
 *   - bind_pipeline / bind_descriptor_sets / push_constants / draw|dispatch / reset
 *   - 动态偏移按 (命令批 j 升序, 集合内动态槽 binding 升序) 消费
 *   - Push Constant 按 字节 x 阶段 记录 valid/layout/culprit
 *   - 绘制分派只校验管线静态使用的 used_bindings / used_push_ranges
 *   - 导出 violations 字段：cmd_index, bind_point, kind, set, binding,
 *     byte_range, stages, culprit_cmd
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports !== undefined) {
    module.exports = api;
  }
  if (root) {
    root.DPEngine = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const VERSION = '1.0.0';

  const BP = { GRAPHICS: 'GRAPHICS', COMPUTE: 'COMPUTE' };
  const BP_LIST = ['GRAPHICS', 'COMPUTE'];
  const STAGE_ORDER = { VERTEX: 0, FRAGMENT: 1, COMPUTE: 2 };
  const STAGE_LIST = ['VERTEX', 'FRAGMENT', 'COMPUTE'];
  const STATE = { UNBOUND: 'UNBOUND', VALID: 'VALID', DISTURBED: 'DISTURBED' };
  const STATE_CODE = { UNBOUND: 0, VALID: 1, DISTURBED: 2 };
  const MAX_SETS = 8;
  const DEFAULT_PC_SIZE = 128;
  const DEFAULT_ALIGN = 256;
  const CHECKPOINT_EVERY = 64; // 步进快照的 Push 网格检查点间隔（帧）

  const KINDS = {
    NO_PIPELINE: 'NO_PIPELINE',
    SET_UNBOUND: 'SET_UNBOUND',
    SET_DISTURBED: 'SET_DISTURBED',
    PUSH_CONSTANT_INVALID: 'PUSH_CONSTANT_INVALID',
    DYNAMIC_OFFSET_ERROR: 'DYNAMIC_OFFSET_ERROR',
    INVALID_COMMAND: 'INVALID_COMMAND'
  };

  function nowMs() {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
      return performance.now();
    }
    return Date.now();
  }

  function isInt(v) {
    return typeof v === 'number' && Number.isInteger(v);
  }

  /** 阶段规范化：去非法、去重、按固定顺序排序，保证导出/比较确定性。 */
  function canonStages(stages) {
    if (!Array.isArray(stages)) return [];
    const seen = new Set();
    const out = [];
    for (const s of stages) {
      if (STAGE_ORDER[s] === undefined || seen.has(s)) continue;
      seen.add(s);
      out.push(s);
    }
    out.sort((a, b) => STAGE_ORDER[a] - STAGE_ORDER[b]);
    return out;
  }

  function stageKey(stages) {
    return canonStages(stages).join('|');
  }

  class DPInputError extends Error {
    constructor(message) {
      super(message);
      this.name = 'DPInputError';
    }
  }

  /* ------------------------------------------------------------------ */
  /* 输入索引与兼容性预计算                                               */
  /* ------------------------------------------------------------------ */

  function buildContext(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new DPInputError('输入必须是 JSON 对象（题给 case 格式）');
    }
    const align = isInt(input.min_offset_alignment) && input.min_offset_alignment > 0
      ? input.min_offset_alignment : DEFAULT_ALIGN;
    const pcSize = isInt(input.push_constant_size) && input.push_constant_size > 0
      ? input.push_constant_size : DEFAULT_PC_SIZE;

    const setLayouts = new Map(); // id -> { id, bindingsSorted, sig }
    for (const [id, sl] of Object.entries(input.set_layouts || {})) {
      if (!sl || typeof sl !== 'object') continue;
      const bindings = (Array.isArray(sl.bindings) ? sl.bindings : []).map((b) => ({
        binding: b.binding,
        type: b.type,
        count: b.count,
        stages: canonStages(b.stages)
      }));
      bindings.sort((a, b) => (a.binding - b.binding) || String(a.type).localeCompare(String(b.type)));
      const sig = bindings
        .map((b) => `${b.binding}:${b.type}:${b.count}:${b.stages.join(',')}`)
        .join(';');
      setLayouts.set(id, { id, bindings, sig });
    }

    const pipelineLayouts = new Map(); // id -> { id, setIds, ranges, pcSig }
    for (const [id, pl] of Object.entries(input.pipeline_layouts || {})) {
      if (!pl || typeof pl !== 'object') continue;
      const ranges = (Array.isArray(pl.push_ranges) ? pl.push_ranges : []).map((r) => ({
        offset: r.offset,
        size: r.size,
        stages: canonStages(r.stages)
      }));
      // pc_compat：规范化集合按 (offset, size, sorted(stages)) 排序去重
      const tuples = Array.from(new Set(
        ranges.map((r) => `${r.offset}|${r.size}|${r.stages.join(',')}`)
      )).sort();
      pipelineLayouts.set(id, {
        id,
        setIds: Array.isArray(pl.set_layouts) ? pl.set_layouts.slice() : [],
        ranges,
        pcSig: tuples.join('||')
      });
    }

    const pipelines = new Map();
    for (const [id, p] of Object.entries(input.pipelines || {})) {
      if (!p || typeof p !== 'object') continue;
      pipelines.set(id, {
        id,
        bind_point: p.bind_point === 'COMPUTE' ? BP.COMPUTE : BP.GRAPHICS,
        layout: p.layout,
        used_bindings: Array.isArray(p.used_bindings) ? p.used_bindings : [],
        used_push_ranges: Array.isArray(p.used_push_ranges) ? p.used_push_ranges : []
      });
    }

    const descriptorSets = new Map();
    for (const [id, ds] of Object.entries(input.descriptor_sets || {})) {
      if (!ds || typeof ds !== 'object') continue;
      descriptorSets.set(id, {
        id,
        layout: ds.layout,
        dynamic_ranges: Array.isArray(ds.dynamic_ranges) ? ds.dynamic_ranges : []
      });
    }

    const commands = Array.isArray(input.commands) ? input.commands : [];
    if (commands.length > 100000) {
      // 题面上限 40000；留出余量但拒绝明显异常的输入以免页面卡死
      throw new DPInputError(`命令数 ${commands.length} 超过支持上限 100000`);
    }

    return { input, align, pcSize, setLayouts, pipelineLayouts, pipelines, descriptorSets, commands };
  }

  /**
   * 兼容性查询：pc_compat 为布局 push_ranges 规范化集合相等；
   * set_compat(L1,L2,k) 还要求 set_layouts[0..k] 的绑定槽逐项相同。
   * 结果按无序布局对缓存前缀数组（k=0..7），4 万命令下避免重复比较。
   */
  function createCompat(ctx) {
    const pairCache = new Map();

    function pairInfo(a, b) {
      const key = a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
      const cached = pairCache.get(key);
      if (cached) return cached;

      const A = ctx.pipelineLayouts.get(a);
      const B = ctx.pipelineLayouts.get(b);
      const pc = !!(A && B && A.pcSig === B.pcSig);
      const pref = new Uint8Array(MAX_SETS); // pref[k] = 前缀 0..k 全部兼容（含 pc）
      let alive = pc ? 1 : 0;
      for (let k = 0; k < MAX_SETS; k++) {
        if (alive) {
          const sa = A && k < A.setIds.length ? ctx.setLayouts.get(A.setIds[k]) : null;
          const sb = B && k < B.setIds.length ? ctx.setLayouts.get(B.setIds[k]) : null;
          if (!sa || !sb || sa.sig !== sb.sig) alive = 0;
        }
        pref[k] = alive;
      }
      const info = { pc, pref };
      pairCache.set(key, info);
      return info;
    }

    return {
      pcCompat(a, b) {
        if (a === b) return true;
        return pairInfo(a, b).pc;
      },
      setCompat(a, b, k) {
        if (a === b) return true;
        if (k < 0) k = 0;
        if (k >= MAX_SETS) k = MAX_SETS - 1;
        return pairInfo(a, b).pref[k] === 1;
      }
    };
  }

  /* ------------------------------------------------------------------ */
  /* 每绑定点状态                                                        */
  /* ------------------------------------------------------------------ */

  function newBindPointState(pcSize) {
    return {
      pipe: null,        // 当前绑定管线 id
      pipeLayout: null,  // 当前绑定管线的 pipeline layout id
      // sets[0..7]
      sets: Array.from({ length: MAX_SETS }, () => ({
        ds: null,          // descriptor set id
        layout: null,      // 绑集合命令的 layout（pipeline layout id，写入时 = L_cmd）
        state: STATE.UNBOUND,
        culprit: -1,       // 上游肇事命令号；VALID 为 -1；reset 的 UNBOUND 记 reset 命令
        offsets: {}        // binding -> 实际消费的动态偏移
      })),
      // push[stageIndex] = { v: Uint8Array(pcSize) 有效, l: Array(pcSize) layoutId|null, c: Int32Array(pcSize) culprit }
      push: STAGE_LIST.map(() => ({
        v: new Uint8Array(pcSize),
        l: new Array(pcSize).fill(null),
        c: new Int32Array(pcSize).fill(-1)
      }))
    };
  }

  function snapshotPushGrid(bp) {
    return bp.push.map((cell) => ({
      v: Uint8Array.from(cell.v),
      l: cell.l.slice(),
      c: Int32Array.from(cell.c)
    }));
  }

  function clonePushGrid(grid) {
    return grid.map((cell) => ({
      v: Uint8Array.from(cell.v),
      l: cell.l.slice(),
      c: Int32Array.from(cell.c)
    }));
  }

  /**
   * Push Constant 命令对“字节 x 阶段”网格的全部状态效果（规则 3.2 / 3.4）。
   * 主运行与步进快照重放共用，保证两条路径一致。
   * 不处理 sets 级扰动（由 execPushConstants 处理），也不产出违规。
   */
  function mutatePushGrid(grid, cmd, ctx, compat, idx) {
    const Lcmd = cmd.layout;
    // 3.2 既有有效字节：若其写入布局与本命令布局 pc 不兼容，全部失效并记肇事命令
    for (let si = 0; si < STAGE_LIST.length; si++) {
      const cell = grid[si];
      for (let b = 0; b < ctx.pcSize; b++) {
        if (cell.v[b] === 1) {
          const oldLayout = cell.l[b];
          if (!compat.pcCompat(oldLayout, Lcmd)) {
            cell.v[b] = 0;
            cell.c[b] = idx;
          }
        }
      }
    }
    // 3.4 写入本命令区间与阶段
    const off = isInt(cmd.offset) ? cmd.offset : 0;
    const size = isInt(cmd.size) ? cmd.size : 0;
    const stages = canonStages(cmd.stages);
    for (let b = off; b < off + size; b++) {
      if (b < 0 || b >= ctx.pcSize) continue; // 越界区间不写网格（违规已在上层上报）
      for (const st of stages) {
        const si = STAGE_ORDER[st];
        const cell = grid[si];
        cell.v[b] = 1;
        cell.l[b] = Lcmd;
        cell.c[b] = -1;
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* 主分析                                                              */
  /* ------------------------------------------------------------------ */

  /**
   * 运行全量校验。
   * @param {object} input 题给 JSON
   * @param {object} [opts]
   * @param {boolean} [opts.trace=true] 是否记录逐帧快照与检查点（步进 UI 用；压测可关）
   * @returns {object} 分析结果
   */
  function analyzeCase(input, opts) {
    opts = opts || {};
    const wantTrace = opts.trace !== false;
    const tStart = nowMs();
    const ctx = buildContext(input);
    const compat = createCompat(ctx);

    const states = {
      GRAPHICS: newBindPointState(ctx.pcSize),
      COMPUTE: newBindPointState(ctx.pcSize)
    };

    const violations = [];
    const perturbations = []; // 状态扰动事件（归因链，非导出违规）
    const drawReports = [];   // 每条 draw/dispatch 的静态检查明细（含静默未用槽位）

    let vSeq = 0;
    const addViolation = (v) => {
      const row = {
        seq: vSeq++,
        cmd_index: v.cmd,
        bind_point: v.bp || null,
        kind: v.kind,
        set: v.set === undefined ? null : v.set,
        binding: v.binding === undefined ? null : v.binding,
        byte_range: v.byteRange === undefined ? null : v.byteRange,
        stages: Array.isArray(v.stages) ? v.stages : [],
        culprit_cmd: v.culprit_cmd === undefined ? -1 : v.culprit_cmd,
        message: v.message || ''
      };
      violations.push(row);
      return row;
    };

    const markDisturbed = (rec, idx, ev) => {
      if (rec.state !== STATE.DISTURBED) {
        rec.state = STATE.DISTURBED;
        rec.culprit = idx;
      } else if (rec.culprit === -1 || rec.culprit === null) {
        rec.culprit = idx;
      }
      perturbations.push(Object.assign({ cmd: idx, state: 'DISTURBED' }, ev));
    };

    // ---- 逐帧快照（紧凑） ----
    const frames = [];
    const checkpoints = [];
    const compactSets = (bp) => states[bp].sets.map((r) => [r.ds, r.layout, STATE_CODE[r.state], r.culprit]);
    const snapshotFrame = (k, cmdIdx, op, v0, v1) => ({
      k,
      cmd: cmdIdx,                 // 该帧之后执行的命令号；初始帧为 -1
      op: op || null,
      pipes: { G: states.GRAPHICS.pipe, C: states.COMPUTE.pipe },
      layouts: { G: states.GRAPHICS.pipeLayout, C: states.COMPUTE.pipeLayout },
      sets: { G: compactSets('GRAPHICS'), C: compactSets('COMPUTE') },
      v0, v1                       // 本命令新增违规在 violations 中的区间
    });

    if (wantTrace) {
      frames.push(snapshotFrame(0, -1, null, 0, 0));
      checkpoints.push({ k: 0, grids: { G: snapshotPushGrid(states.GRAPHICS), C: snapshotPushGrid(states.COMPUTE) } });
    }

    const counts = {
      bind_pipeline: 0,
      bind_descriptor_sets: 0,
      push_constants: 0,
      draw: 0,
      dispatch: 0,
      reset_bind_point: 0
    };

    const tValidateStart = nowMs();

    for (let i = 0; i < ctx.commands.length; i++) {
      const cmd = ctx.commands[i];
      const vBefore = violations.length;
      if (!cmd || typeof cmd !== 'object') {
        addViolation({ cmd: i, bp: null, kind: KINDS.INVALID_COMMAND, message: '命令不是对象' });
        if (wantTrace) frames.push(snapshotFrame(i + 1, i, cmd && cmd.op, vBefore, violations.length));
        continue;
      }
      switch (cmd.op) {
        case 'bind_pipeline':
          execBindPipeline(i, cmd);
          counts.bind_pipeline++;
          break;
        case 'bind_descriptor_sets':
          execBindDescriptorSets(i, cmd);
          counts.bind_descriptor_sets++;
          break;
        case 'push_constants':
          execPushConstants(i, cmd);
          counts.push_constants++;
          break;
        case 'draw':
          counts.draw++;
          execDrawDispatch(i, cmd, BP.GRAPHICS);
          break;
        case 'dispatch':
          counts.dispatch++;
          execDrawDispatch(i, cmd, BP.COMPUTE);
          break;
        case 'reset_bind_point':
          execReset(i, cmd);
          counts.reset_bind_point++;
          break;
        default:
          addViolation({ cmd: i, bp: cmd.bind_point || null, kind: KINDS.INVALID_COMMAND, message: `未知 op: ${cmd.op}` });
      }

      if (wantTrace) {
        frames.push(snapshotFrame(i + 1, i, cmd.op, vBefore, violations.length));
        if ((i + 1) % CHECKPOINT_EVERY === 0) {
          checkpoints.push({
            k: i + 1,
            grids: { G: snapshotPushGrid(states.GRAPHICS), C: snapshotPushGrid(states.COMPUTE) }
          });
        }
      }
    }

    const validateMs = nowMs() - tValidateStart;
    const totalMs = nowMs() - tStart;

    /* ---------------- 命令执行函数（闭包） ---------------- */

    function execBindPipeline(i, cmd) {
      const p = ctx.pipelines.get(cmd.pipeline);
      if (!p) {
        addViolation({
          cmd: i, bp: null, kind: KINDS.INVALID_COMMAND,
          message: `bind_pipeline 引用未知 pipeline: ${cmd.pipeline}`
        });
        return;
      }
      // 关键：bind_pipeline 命令本身不带 bind_point，按 pipeline 声明的绑定点路由，
      // 因此 GRAPHICS/COMPUTE 状态天然隔离，不会误改另一绑定点。
      const bp = p.bind_point;
      const st = states[bp];
      const Lnew = p.layout;
      st.pipe = p.id;
      st.pipeLayout = Lnew;

      for (let s = 0; s < MAX_SETS; s++) {
        const rec = st.sets[s];
        if (rec.state === STATE.VALID && !compat.setCompat(rec.layout, Lnew, s)) {
          markDisturbed(rec, i, {
            bp, set: s, trigger: 'bind_pipeline',
            fromLayout: rec.layout, toLayout: Lnew,
            reason: `切换到管线 ${p.id}（布局 ${Lnew}）后，set ${s} 的前缀兼容（含 Push Range 规范化集合与 set_layouts[0..${s}] 绑定元组）失败`
          });
        }
      }
    }

    function execBindDescriptorSets(i, cmd) {
      const bp = cmd.bind_point === BP.COMPUTE ? BP.COMPUTE : BP.GRAPHICS;
      const st = states[bp];
      const Lid = cmd.layout;
      const L = ctx.pipelineLayouts.get(Lid);
      const first = isInt(cmd.first_set) ? cmd.first_set : NaN;
      const batch = Array.isArray(cmd.sets) ? cmd.sets : [];
      const offsets = Array.isArray(cmd.dynamic_offsets) ? cmd.dynamic_offsets : [];
      const n = batch.length;

      if (!L || !isInt(first) || first < 0 || first + n > L.setIds.length) {
        addViolation({
          cmd: i, bp, kind: KINDS.INVALID_COMMAND,
          set: isInt(first) ? first : null,
          message: `bind_descriptor_sets 布局/槽位范围非法：layout=${Lid} first_set=${cmd.first_set} sets=${n}，布局槽位数=${L ? L.setIds.length : '未知'}`
        });
        return;
      }

      // 1) 逐槽结构校验：DS 自身 set layout 的绑定定义必须与 L.set_layouts[first+j] 逐项一致
      const structOk = new Array(n).fill(true);
      const damagedSlots = new Set();
      for (let j = 0; j < n; j++) {
        const s = first + j;
        const dsId = batch[j];
        const ds = ctx.descriptorSets.get(dsId);
        const targetSLId = L.setIds[s];
        const targetSL = ctx.setLayouts.get(targetSLId);
        const dsSL = ds ? ctx.setLayouts.get(ds.layout) : null;
        let match = !!(ds && targetSL && dsSL && dsSL.sig === targetSL.sig);
        if (!match) {
          structOk[j] = false;
          damagedSlots.add(s);
          addViolation({
            cmd: i, bp, kind: KINDS.INVALID_COMMAND, set: s,
            message: `set 槽 ${s}：描述符集 ${dsId || '?'} 的布局 ${ds ? ds.layout : '?'} 与管线布局 ${Lid} 的 set_layouts[${s}]=${targetSLId || '?'} 绑定槽定义不一致`
          });
          const rec = st.sets[s];
          markDisturbed(rec, i, {
            bp, set: s, trigger: 'bind_sets_layout_mismatch',
            fromLayout: rec.layout, toLayout: Lid,
            reason: `绑定集合时 set ${s} 布局兼容性核对失败`
          });
        }
      }

      // 2) 动态偏移消费计划：j 升序；集合内 dynamic_ranges 按 binding 升序
      const plan = [];
      for (let j = 0; j < n; j++) {
        const s = first + j;
        const ds = ctx.descriptorSets.get(batch[j]);
        if (!ds) continue;
        const dyn = ds.dynamic_ranges.slice().sort((a, b) => (a.binding - b.binding) || 0);
        for (const dr of dyn) {
          plan.push({ j, s, dsId: ds.id, binding: dr.binding, range: dr.range, bufferSize: dr.buffer_size });
        }
      }

      if (offsets.length !== plan.length) {
        const anchor = plan[Math.min(offsets.length, plan.length - 1)] || plan[0] || null;
        addViolation({
          cmd: i, bp, kind: KINDS.DYNAMIC_OFFSET_ERROR,
          set: anchor ? anchor.s : first,
          binding: anchor ? anchor.binding : null,
          stages: [], culprit_cmd: i,
          message: `动态偏移数量不匹配：命令提供 ${offsets.length} 项，按消费顺序（批内 j 升序、动态槽 binding 升序）应有 ${plan.length} 项`
        });
        // 数量严格不匹配：本批所有含动态槽的集合视为受损
        for (const p of plan) damagedSlots.add(p.s);
      }

      for (let k = 0; k < plan.length; k++) {
        const p = plan[k];
        if (k >= offsets.length) break; // 数量不符已上报；剩余动态槽无偏移
        const off = offsets[k];
        let problem = null;
        if (!isInt(off) || off < 0) {
          problem = `偏移 ${JSON.stringify(off)} 不是非负整数`;
        } else if (off % ctx.align !== 0) {
          problem = `偏移 ${off} 不满足对齐 ${ctx.align}（off % ${ctx.align} = ${off % ctx.align}）`;
        } else if (isInt(p.range) && isInt(p.bufferSize) && off + p.range > p.bufferSize) {
          problem = `偏移越界：off(${off}) + range(${p.range}) = ${off + p.range} > buffer_size(${p.bufferSize})`;
        }
        if (problem) {
          damagedSlots.add(p.s);
          addViolation({
            cmd: i, bp, kind: KINDS.DYNAMIC_OFFSET_ERROR,
            set: p.s, binding: p.binding, stages: [], culprit_cmd: i,
            message: `set ${p.s} 动态槽 binding ${p.binding}（DS ${p.dsId}）：${problem}`
          });
          const rec = st.sets[p.s];
          markDisturbed(rec, i, {
            bp, set: p.s, trigger: 'dynamic_offset', binding: p.binding,
            reason: problem
          });
        } else {
          st.sets[p.s].offsets[p.binding] = off;
        }
      }
      // 多余偏移（超出动态槽数量）逐项无法消费
      for (let k = plan.length; k < offsets.length; k++) {
        addViolation({
          cmd: i, bp, kind: KINDS.DYNAMIC_OFFSET_ERROR,
          set: first + n - 1, binding: null, stages: [], culprit_cmd: i,
          message: `第 ${k + 1} 个动态偏移 ${JSON.stringify(offsets[k])} 没有对应的动态槽可消费`
        });
      }

      // 3) 低位检查：s < first_set 的 VALID 槽与 L_cmd 在 s 处前缀兼容
      for (let s = 0; s < first && s < MAX_SETS; s++) {
        const rec = st.sets[s];
        if (rec.state === STATE.VALID && !compat.setCompat(rec.layout, Lid, s)) {
          markDisturbed(rec, i, {
            bp, set: s, trigger: 'bind_sets_low',
            fromLayout: rec.layout, toLayout: Lid,
            reason: `本批 first_set=${first}，低位 set ${s} 仍为 VALID；与新布局 ${Lid} 的前缀兼容失败（低位布局不一致会令更高号集级联失效）`
          });
        }
      }

      // 4) 写入本批通过校验的槽
      for (let j = 0; j < n; j++) {
        const s = first + j;
        if (s >= MAX_SETS) break;
        if (structOk[j] && !damagedSlots.has(s)) {
          const rec = st.sets[s];
          rec.ds = batch[j];
          rec.layout = Lid;
          rec.state = STATE.VALID;
          rec.culprit = -1;
          // offsets 已在上面逐项写入；清掉不属于本 DS 的旧键
          const ds = ctx.descriptorSets.get(batch[j]);
          const validBindings = new Set((ds ? ds.dynamic_ranges : []).map((d) => d.binding));
          for (const key of Object.keys(rec.offsets)) {
            if (!validBindings.has(Number(key))) delete rec.offsets[key];
          }
        }
      }

      // 5) 高位级联：s >= first+n 的 VALID 槽
      for (let s = first + n; s < MAX_SETS; s++) {
        const rec = st.sets[s];
        if (rec.state === STATE.VALID && !compat.setCompat(rec.layout, Lid, s)) {
          markDisturbed(rec, i, {
            bp, set: s, trigger: 'bind_sets_high',
            fromLayout: rec.layout, toLayout: Lid,
            reason: `本批覆盖到 set ${first + n - 1}，高位 set ${s} 仍为 VALID；与新布局 ${Lid} 的 set_compat(...,${s}) 失败（前缀含低位不一致）→ 级联 DISTURBED`
          });
        }
      }
    }

    function execPushConstants(i, cmd) {
      const bp = cmd.bind_point === BP.COMPUTE ? BP.COMPUTE : BP.GRAPHICS;
      const st = states[bp];
      const Lid = cmd.layout;
      const L = ctx.pipelineLayouts.get(Lid);
      const stages = canonStages(cmd.stages);
      const off = isInt(cmd.offset) ? cmd.offset : null;
      const size = isInt(cmd.size) ? cmd.size : null;

      // 规则 3.1：区间合法且被单条包含全部 S_cmd 的 push range 完整覆盖
      let rangeOk = false;
      let coverageReason = '';
      if (!L) {
        coverageReason = `未知 pipeline layout: ${Lid}`;
      } else if (stages.length === 0) {
        coverageReason = 'stages 为空或含非法阶段';
      } else if (off === null || size === null || off < 0 || size <= 0 || off + size > ctx.pcSize) {
        coverageReason = `区间 [${cmd.offset}, ${off !== null && size !== null ? off + size : '?'}) 超出 [0, ${ctx.pcSize}] 或尺寸非法`;
      } else {
        const cover = L.ranges.find((r) =>
          isInt(r.offset) && isInt(r.size) &&
          r.offset <= off && off + size <= r.offset + r.size &&
          stages.every((s) => r.stages.includes(s))
        );
        if (!cover) {
          coverageReason = `区间 [${off}, ${off + size}) stages=[${stages.join(',')}] 未被布局 ${Lid} 的任何单条 push_ranges 完整覆盖`;
        } else {
          rangeOk = true;
        }
      }
      if (!rangeOk) {
        addViolation({
          cmd: i, bp, kind: KINDS.INVALID_COMMAND,
          byteRange: (off !== null && size !== null) ? [off, off + size] : null,
          stages, culprit_cmd: i,
          message: `push_constants 校验失败：${coverageReason}`
        });
      }

      // 规则 3.2：既有有效字节按各自布局做 pc_compat，不符则全部失效（从 0 号字节起、全阶段）
      mutatePushGrid(st.push, cmd, ctx, compat, i);

      // 规则 3.3：任意 VALID 集合若其布局与 L_cmd 的 pc 规范化集合不符 → 全部号集扰动
      for (let s = 0; s < MAX_SETS; s++) {
        const rec = st.sets[s];
        if (rec.state === STATE.VALID && !compat.pcCompat(rec.layout, Lid)) {
          markDisturbed(rec, i, {
            bp, set: s, trigger: 'push_pc',
            fromLayout: rec.layout, toLayout: Lid,
            reason: `Push Constant 布局 ${Lid} 与集合绑定布局 ${rec.layout} 的 push_ranges 规范化集合不一致（pc_compat=false），从 0 号集起全量扰动`
          });
        }
      }
    }

    function execReset(i, cmd) {
      const bp = cmd.bind_point === BP.COMPUTE ? BP.COMPUTE : BP.GRAPHICS;
      const st = states[bp];
      st.pipe = null;
      st.pipeLayout = null;
      for (let s = 0; s < MAX_SETS; s++) {
        st.sets[s] = { ds: null, layout: null, state: STATE.UNBOUND, culprit: i, offsets: {} };
      }
      for (let si = 0; si < STAGE_LIST.length; si++) {
        const cell = st.push[si];
        cell.v.fill(0);
        cell.l.fill(null);
        cell.c.fill(i); // 清空归因到 reset 命令，后续绘制缺 Push 时可溯源
      }
    }

    /** 规则 4：draw / dispatch —— 只检查管线静态使用的槽位与字节。 */
    function execDrawDispatch(i, cmd, bp) {
      const st = states[bp];
      const report = { cmd: i, op: cmd.op, bp, pipeline: st.pipe, checkedSets: [], pushChecks: [], latentSets: [], latentPush: [] };

      if (!st.pipe) {
        addViolation({
          cmd: i, bp, kind: KINDS.NO_PIPELINE,
          message: `${cmd.op}（${bp}）执行时该绑定点没有已绑定管线`
        });
        drawReports.push(report);
        return;
      }

      const p = ctx.pipelines.get(st.pipe);
      const curLayout = st.pipeLayout;
      const usedSetSlots = new Set();

      // 4.1 仅 used_bindings
      for (const ub of p.used_bindings || []) {
        const s = ub.set;
        const b = ub.binding;
        const stages = canonStages(ub.stages);
        if (!isInt(s) || s < 0 || s >= MAX_SETS) {
          addViolation({
            cmd: i, bp, kind: KINDS.INVALID_COMMAND, set: s, binding: b, stages,
            message: `管线 ${p.id} 的 used_bindings 引用非法 set=${s}`
          });
          continue;
        }
        usedSetSlots.add(s);
        const rec = st.sets[s];
        const check = { set: s, binding: b, stages, state: rec.state, culprit: rec.culprit, ok: false };

        if (rec.state === STATE.UNBOUND) {
          check.ok = false;
          addViolation({
            cmd: i, bp, kind: KINDS.SET_UNBOUND, set: s, binding: b, stages,
            culprit_cmd: rec.culprit,
            message: `${cmd.op} 读取管线 ${p.id} 静态使用的 set ${s} binding ${b}，但该槽为 UNBOUND${rec.culprit >= 0 ? `（reset 于命令 ${rec.culprit}）` : '（从未绑定）'}`
          });
        } else if (rec.state === STATE.DISTURBED) {
          addViolation({
            cmd: i, bp, kind: KINDS.SET_DISTURBED, set: s, binding: b, stages,
            culprit_cmd: rec.culprit,
            message: `${cmd.op} 读取 set ${s} binding ${b}，该槽已被扰动失效，上游肇事命令 #${rec.culprit}（点击归因可跳转）`
          });
        } else if (!compat.setCompat(rec.layout, curLayout, s)) {
          // 不变量下不会到达（绑管线/绑集合时已级联），防御性归因到本绘制
          markDisturbed(rec, i, {
            bp, set: s, trigger: 'draw_layout_mismatch',
            fromLayout: rec.layout, toLayout: curLayout,
            reason: `绘制时 set ${s} 与当前管线布局 ${curLayout} 不兼容`
          });
          addViolation({
            cmd: i, bp, kind: KINDS.SET_DISTURBED, set: s, binding: b, stages,
            culprit_cmd: i,
            message: `${cmd.op} 读取 set ${s} binding ${b} 时布局兼容性核对失败`
          });
        } else {
          check.ok = true;
        }
        report.checkedSets.push(check);
      }

      // 4.2 仅 used_push_ranges：字节 x 阶段，按连续区间 + 相同 culprit 合并
      const usedByteUnion = []; // 供 latent 统计
      for (const upr of p.used_push_ranges || []) {
        const o = isInt(upr.offset) ? upr.offset : 0;
        const sz = isInt(upr.size) ? upr.size : 0;
        const stages = canonStages(upr.stages);
        usedByteUnion.push([o, o + sz]);
        const check = { offset: o, size: sz, stages, groups: [] };

        // 逐字节求失败阶段集合与归因，再按 (culprit, 失败阶段签名) 合并连续字节
        let runStart = -1;
        let runEnd = -1;
        let runCulprit = -1;
        let runStageSet = null;
        const flush = () => {
          if (runStart < 0) return;
          const row = addViolation({
            cmd: i, bp, kind: KINDS.PUSH_CONSTANT_INVALID,
            byteRange: [runStart, runEnd], stages: runStageSet.slice(), culprit_cmd: runCulprit,
            message: `${cmd.op} 静态使用 Push Constant 字节 [${runStart}, ${runEnd}) 阶段 [${runStageSet.join(',')}] 无效或布局不兼容，归因命令 #${runCulprit}`
          });
          check.groups.push({ byte_range: [runStart, runEnd], stages: runStageSet.slice(), culprit_cmd: runCulprit, seq: row.seq });
          runStart = -1; runEnd = -1; runCulprit = -1; runStageSet = null;
        };

        for (let b = o; b < o + sz; b++) {
          const failStages = [];
          const culprits = new Set();
          for (const stg of stages) {
            const si = STAGE_ORDER[stg];
            const cell = st.push[si];
            let bad = false;
            if (b < 0 || b >= ctx.pcSize) {
              bad = true;
            } else if (cell.v[b] !== 1) {
              bad = true;
            } else if (!compat.pcCompat(cell.l[b], curLayout)) {
              bad = true;
            }
            if (bad) {
              failStages.push(stg);
              if (b >= 0 && b < ctx.pcSize) culprits.add(cell.c[b]);
              else culprits.add(-1);
            }
          }
          if (failStages.length === 0) {
            flush();
            continue;
          }
          // 同一字节多阶段归因：取最靠近当前的正命令号，否则 -1
          let cul = -1;
          for (const c of culprits) if (c > cul) cul = c;
          const sig = stageKey(failStages);
          if (runStart >= 0 && b === runEnd && cul === runCulprit && stageKey(runStageSet) === sig) {
            runEnd = b + 1;
          } else {
            flush();
            runStart = b; runEnd = b + 1; runCulprit = cul; runStageSet = failStages.slice();
          }
        }
        flush();
        report.pushChecks.push(check);
      }

      // 4.3 静默扰动统计：当前 DISTURBED 但本管线未静态使用的槽位 / 字节 —— 不得报错
      for (let s = 0; s < MAX_SETS; s++) {
        if (st.sets[s].state === STATE.DISTURBED && !usedSetSlots.has(s)) {
          report.latentSets.push({ set: s, culprit_cmd: st.sets[s].culprit, ds: st.sets[s].ds });
        }
      }
      const inUsedPush = (b) => usedByteUnion.some(([a, z]) => b >= a && b < z);
      for (let si = 0; si < STAGE_LIST.length; si++) {
        const cell = st.push[si];
        for (let b = 0; b < ctx.pcSize; b++) {
          // 仅记录“被命令显式失效/清空且带肇事归因”、又未被本管线 used_push_ranges
          // 字节区间覆盖的单元；从未写入（culprit=-1）的空格属于正常未用状态，不算扰动。
          if (cell.v[b] !== 1 && cell.c[b] >= 0 && !inUsedPush(b)) {
            report.latentPush.push({ byte: b, stage: STAGE_LIST[si], culprit_cmd: cell.c[b] });
          }
        }
      }

      drawReports.push(report);
    }

    /* ---------------- 结果组装 ---------------- */

    const byKind = {};
    const byBp = { GRAPHICS: 0, COMPUTE: 0 };
    for (const v of violations) {
      byKind[v.kind] = (byKind[v.kind] || 0) + 1;
      if (v.bind_point) byBp[v.bind_point] = (byBp[v.bind_point] || 0) + 1;
    }

    const summary = {
      engine: `descriptor-perturb-engine/${VERSION}`,
      command_count: ctx.commands.length,
      set_layout_count: ctx.setLayouts.size,
      pipeline_layout_count: ctx.pipelineLayouts.size,
      pipeline_count: ctx.pipelines.size,
      descriptor_set_count: ctx.descriptorSets.size,
      min_offset_alignment: ctx.align,
      push_constant_size: ctx.pcSize,
      bind_pipeline_count: counts.bind_pipeline,
      bind_descriptor_sets_count: counts.bind_descriptor_sets,
      push_constants_count: counts.push_constants,
      draw_count: counts.draw,
      dispatch_count: counts.dispatch,
      reset_count: counts.reset_bind_point,
      violation_count: violations.length,
      by_kind: byKind,
      by_bind_point: byBp,
      perturbation_count: perturbations.length,
      validate_ms: Number(validateMs.toFixed(3)),
      total_ms: Number(totalMs.toFixed(3))
    };

    const result = {
      version: VERSION,
      ctx,
      compat,
      states, // 最终状态（UI 总览用）
      summary,
      violations,
      perturbations,
      drawReports,
      frames: wantTrace ? frames : null,
      checkpoints: wantTrace ? checkpoints : null,
      checkpointEvery: CHECKPOINT_EVERY,
      commands: ctx.commands
    };
    return result;
  }

  /** 导出为 spec 第 4 节规定的 JSON 结构（violations 仅保留 8 个字段，按 cmd_index 升序；同命令按产生顺序）。 */
  function toExport(result, editedCommands) {
    const rows = result.violations
      .slice()
      .sort((a, b) => (a.cmd_index - b.cmd_index) || (a.seq - b.seq))
      .map((v) => ({
        cmd_index: v.cmd_index,
        bind_point: v.bind_point,
        kind: v.kind,
        set: v.set,
        binding: v.binding,
        byte_range: v.byte_range,
        stages: v.stages,
        culprit_cmd: v.culprit_cmd
      }));
    return {
      summary: result.summary,
      violations: rows,
      commands: Array.isArray(editedCommands) ? editedCommands : result.commands
    };
  }

  /** 对“按绑定点分组的 Push 网格”应用一条命令的网格级效果（push 写入/扰动 + reset 清空）。
   *  主运行直接操作完整状态；步进重放从检查点克隆网格后调用本函数，两条路径语义一致。 */
  function applyGridEffect(grids, cmd, ctx, compat, idx) {
    if (!cmd) return;
    if (cmd.op === 'push_constants') {
      const key = cmd.bind_point === BP.COMPUTE ? 'C' : 'G';
      mutatePushGrid(grids[key], cmd, ctx, compat, idx);
    } else if (cmd.op === 'reset_bind_point') {
      const key = cmd.bind_point === BP.COMPUTE ? 'C' : 'G';
      for (const cell of grids[key]) {
        cell.v.fill(0);
        cell.l.fill(null);
        cell.c.fill(idx);
      }
    }
  }

  /**
   * 步进快照：取帧 k（k = 已执行命令数，0 为初始态）的 Push 字节网格。
   * 从最近检查点克隆后重放至多 CHECKPOINT_EVERY 条命令的网格效果，保证与主运行一致。
   */
  function pushGridAt(result, k) {
    if (!result.checkpoints) return null;
    const M = result.commands.length;
    k = Math.max(0, Math.min(M, k | 0));
    let cp = result.checkpoints[0];
    for (const c of result.checkpoints) {
      if (c.k <= k) cp = c;
      else break;
    }
    const grids = { G: clonePushGrid(cp.grids.G), C: clonePushGrid(cp.grids.C) };
    for (let fi = cp.k; fi < k; fi++) {
      applyGridEffect(grids, result.commands[fi], result.ctx, result.compat, fi);
    }
    return { GRAPHICS: grids.G, COMPUTE: grids.C };
  }

  /* ------------------------------------------------------------------ */
  /* 规模压测夹具生成：40000 命令 / 512 布局 / 2048 绘制分派             */
  /* ------------------------------------------------------------------ */

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /**
   * 生成满足题面规模的合成 case（确定性）。
   * @param {object} [p]
   * @param {number} [p.commands=40000] 命令总数
   * @param {number} [p.layouts=512] pipeline layout 数
   * @param {number} [p.draws=2048] draw+dispatch 总数
   * @param {number} [p.seed=20261207]
   */
  function makeStressCase(p) {
    p = p || {};
    const TARGET = p.commands || 40000;
    const N_PL = p.layouts || 512;
    const N_DRAW = p.draws || 2048;
    const rnd = mulberry32(p.seed || 20261207);
    const pick = (arr) => arr[Math.floor(rnd() * arr.length)];

    const TYPES = ['UNIFORM_BUFFER', 'STORAGE_BUFFER', 'UNIFORM_BUFFER_DYNAMIC', 'STORAGE_BUFFER_DYNAMIC', 'SAMPLED_IMAGE', 'SAMPLER'];
    const STAGE_SETS = [['VERTEX'], ['FRAGMENT'], ['VERTEX', 'FRAGMENT'], ['COMPUTE'], ['VERTEX', 'FRAGMENT', 'COMPUTE']];

    const setLayouts = {};
    const N_SL = 64; // 共享 set layout 池，被 512 个 pipeline layout 以不同前缀组合引用
    for (let i = 0; i < N_SL; i++) {
      const nb = 1 + Math.floor(rnd() * 3); // 1..3 bindings
      const bindings = [];
      const usedB = new Set();
      for (let k = 0; k < nb; k++) {
        let b = Math.floor(rnd() * 4);
        while (usedB.has(b)) b = (b + 1) % 4;
        usedB.add(b);
        bindings.push({
          binding: b,
          type: TYPES[Math.floor(rnd() * TYPES.length)],
          count: 1 + Math.floor(rnd() * 2),
          stages: pick(STAGE_SETS)
        });
      }
      bindings.sort((a, b2) => a.binding - b2.binding);
      setLayouts[`SL_${i}`] = { bindings };
    }

    const pipelineLayouts = {};
    const plIds = [];
    for (let i = 0; i < N_PL; i++) {
      const id = `PL_${i}`;
      plIds.push(id);
      if (i === 0) {
        // 固定的填充/基准布局：同时含 COMPUTE 与图形阶段区间，供命令流填充段高频压测
        pipelineLayouts[id] = {
          set_layouts: ['SL_0'],
          push_ranges: [
            { stages: ['COMPUTE'], offset: 0, size: 16 },
            { stages: ['VERTEX', 'FRAGMENT'], offset: 16, size: 32 }
          ]
        };
        continue;
      }
      const nSets = 2 + Math.floor(rnd() * 6); // 2..7 个 set 槽
      const setIds = [];
      for (let j = 0; j < nSets; j++) setIds.push(`SL_${(i * 7 + j * 3) % N_SL}`);
      const pushRanges = [];
      const nPr = 1 + Math.floor(rnd() * 2);
      let cursor = 0;
      for (let k = 0; k < nPr; k++) {
        const size = pick([8, 16, 32]);
        const off = k === 0 ? 0 : Math.min(128 - size, cursor + pick([0, 16]));
        pushRanges.push({ stages: pick(STAGE_SETS).slice(), offset: off, size });
        cursor = off + size;
      }
      pipelineLayouts[id] = { set_layouts: setIds, push_ranges: pushRanges };
    }

    const pipelines = {};
    const pipeIds = [];
    for (let i = 0; i < N_PL; i++) {
      const pl = pipelineLayouts[plIds[i]];
      const isCompute = i % 4 === 0;
      const usedBindings = [];
      const nUb = 1 + Math.floor(rnd() * 2);
      for (let k = 0; k < nUb; k++) {
        const s = Math.floor(rnd() * pl.set_layouts.length);
        const sl = setLayouts[pl.set_layouts[s]];
        const bd = sl.bindings[Math.floor(rnd() * sl.bindings.length)];
        usedBindings.push({ set: s, binding: bd.binding, stages: bd.stages });
      }
      const ur = pl.push_ranges[Math.floor(rnd() * pl.push_ranges.length)];
      pipelines[`P_${i}`] = {
        bind_point: isCompute ? 'COMPUTE' : 'GRAPHICS',
        layout: plIds[i],
        used_bindings: usedBindings,
        used_push_ranges: [{ stages: ur.stages, offset: ur.offset, size: ur.size }]
      };
      pipeIds.push(`P_${i}`);
    }

    const descriptorSets = {};
    for (let i = 0; i < N_SL; i++) {
      const sl = setLayouts[`SL_${i}`];
      const dynamicRanges = [];
      for (const bd of sl.bindings) {
        if (bd.type === 'UNIFORM_BUFFER_DYNAMIC' || bd.type === 'STORAGE_BUFFER_DYNAMIC') {
          dynamicRanges.push({ binding: bd.binding, range: 128, buffer_size: 4096 });
        }
      }
      descriptorSets[`DS_${i}`] = { layout: `SL_${i}`, dynamic_ranges: dynamicRanges };
    }

    const commands = [];
    // 推送某管线静态使用的那条 push range（保证覆盖与阶段一致，正常路径零误报）
    const pushUsedRange = (P) => {
      const ur = (P.used_push_ranges || [])[0];
      if (!ur) return;
      commands.push({
        op: 'push_constants', bind_point: P.bind_point, layout: P.layout,
        stages: (ur.stages || []).slice(), offset: ur.offset, size: ur.size
      });
    };

    let drawMade = 0;
    let guard = 0;
    while (drawMade < N_DRAW && guard++ < N_DRAW * 4 + 100) {
      const pi = Math.floor(rnd() * pipeIds.length);
      const pid = pipeIds[pi];
      const P = pipelines[pid];
      const bp = P.bind_point;
      const plId = P.layout;
      const pl = pipelineLayouts[plId];
      commands.push({ op: 'bind_pipeline', pipeline: pid });
      // 绑定该布局引用的全部 set（DS 与 SL 同编号池映射：DS_x -> SL_x）
      const sets = pl.set_layouts.map((slId) => `DS_${slId.split('_')[1]}`);
      const offsets = [];
      for (const slId of pl.set_layouts) {
        const ds = descriptorSets[`DS_${slId.split('_')[1]}`];
        for (const dr of ds.dynamic_ranges) {
          offsets.push(256 * (Math.floor(rnd() * 8) + 1)); // 256..2048，对齐且不越界
        }
      }
      commands.push({ op: 'bind_descriptor_sets', bind_point: bp, layout: plId, first_set: 0, sets, dynamic_offsets: offsets });
      pushUsedRange(P);
      commands.push({ op: bp === 'COMPUTE' ? 'dispatch' : 'draw' });
      drawMade++;
      // 少量注入：切到另一条管线后不重绑集合就绘制（触发级联扰动 + 归因）
      if (rnd() < 0.08 && drawMade < N_DRAW) {
        const pi2 = Math.floor(rnd() * pipeIds.length);
        const pid2 = pipeIds[pi2];
        const P2 = pipelines[pid2];
        commands.push({ op: 'bind_pipeline', pipeline: pid2 });
        pushUsedRange(P2);
        commands.push({ op: P2.bind_point === 'COMPUTE' ? 'dispatch' : 'draw' });
        drawMade++;
      }
    }

    // 填充到目标命令数：高频同布局 push（压测字节扫描）+ 周期性 reset / 重绑
    const fillerLayout = plIds[0];
    const fillerPl = pipelineLayouts[fillerLayout];
    let fi = 0;
    while (commands.length < TARGET) {
      const mode = fi++ % 24;
      if (mode === 0) {
        commands.push({ op: 'reset_bind_point', bind_point: 'GRAPHICS' });
      } else if (mode === 1) {
        commands.push({ op: 'bind_pipeline', pipeline: 'P_0' });
      } else if (mode === 2) {
        const r = fillerPl.push_ranges[1];
        commands.push({ op: 'push_constants', bind_point: 'GRAPHICS', layout: fillerLayout, stages: r.stages.slice(), offset: r.offset, size: r.size });
      } else if (mode === 3) {
        const r = fillerPl.push_ranges[0];
        commands.push({ op: 'push_constants', bind_point: 'COMPUTE', layout: fillerLayout, stages: r.stages.slice(), offset: r.offset, size: r.size });
      } else {
        const r = fillerPl.push_ranges[1];
        commands.push({ op: 'push_constants', bind_point: 'GRAPHICS', layout: fillerLayout, stages: r.stages.slice(), offset: r.offset, size: r.size });
      }
    }
    if (commands.length > TARGET) commands.length = TARGET;

    return {
      min_offset_alignment: 256,
      push_constant_size: 128,
      set_layouts: setLayouts,
      pipeline_layouts: pipelineLayouts,
      pipelines,
      descriptor_sets: descriptorSets,
      commands
    };
  }

  return {
    VERSION,
    DPInputError,
    KINDS,
    BP_LIST,
    STAGE_LIST,
    STATE,
    canonStages,
    buildContext,
    createCompat,
    analyzeCase,
    toExport,
    pushGridAt,
    makeStressCase
  };
});
