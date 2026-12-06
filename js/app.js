/*
 * app.js — 描述符扰动排查台前端控制器（原生 JS，无框架、无外部依赖）。
 * 核心判定全部来自 js/engine.js 的自研状态机；本文件只负责状态、渲染与交互。
 */
(function () {
  'use strict';

  const DPE = window.DPEngine;
  const SAMPLE = window.DP_SAMPLE || null;

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  const KIND_LABEL = {
    NO_PIPELINE: '无已绑管线',
    SET_UNBOUND: '集合未绑定',
    SET_DISTURBED: '集合扰动失效',
    PUSH_CONSTANT_INVALID: 'Push 常量无效',
    DYNAMIC_OFFSET_ERROR: '动态偏移错误',
    INVALID_COMMAND: '非法命令'
  };
  const OP_LABEL = {
    bind_pipeline: '绑管线',
    bind_descriptor_sets: '绑集合',
    push_constants: 'Push 常量',
    draw: '绘制',
    dispatch: '分派',
    reset_bind_point: '复位绑定点'
  };
  const STATE_LABEL = ['未绑定', '有效', '已扰动'];
  const STAGES = ['VERTEX', 'FRAGMENT', 'COMPUTE'];

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  function toast(msg, kind) {
    const t = $('#toast');
    t.textContent = msg;
    t.className = 'toast' + (kind ? ' toast-' + kind : '');
    t.hidden = false;
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => { t.hidden = true; }, 3600);
  }

  /* ---------------- 虚拟列表 ---------------- */
  class VList {
    constructor(scrollEl, canvasEl, rowHeight, rowHtml) {
      this.scroll = scrollEl;
      this.canvas = canvasEl;
      this.H = rowHeight;
      this.rowHtml = rowHtml;
      this.items = [];
      this._raf = 0;
      this.scroll.addEventListener('scroll', () => this.schedule(), { passive: true });
    }
    setItems(items, resetScroll) {
      this.items = items;
      this.canvas.style.height = (items.length * this.H) + 'px';
      if (resetScroll) this.scroll.scrollTop = 0;
      this.render();
    }
    refresh() { this.render(); }
    schedule() {
      if (this._raf) return;
      this._raf = requestAnimationFrame(() => { this._raf = 0; this.render(); });
    }
    render() {
      const st = this.scroll.scrollTop;
      const vh = this.scroll.clientHeight || 600;
      const over = 6;
      const start = Math.max(0, Math.floor(st / this.H) - over);
      const end = Math.min(this.items.length, Math.ceil((st + vh) / this.H) + over);
      const out = [];
      for (let i = start; i < end; i++) out.push(this.rowHtml(this.items[i], i));
      this.canvas.innerHTML = out.join('');
    }
    scrollToPos(pos, block) {
      const top = Math.max(0, pos * this.H - this.scroll.clientHeight / 2 + this.H / 2);
      this.scroll.scrollTo({ top, behavior: block === 'instant' ? 'auto' : 'smooth' });
    }
  }

  /* ---------------- 应用状态 ---------------- */
  const state = {
    doc: null,
    sourceName: '',
    result: null,
    frameK: 1,            // 快照帧号 k = 已执行命令数（0..M）
    bp: 'GRAPHICS',
    before: false,
    q: '', opFilter: 'ALL', bpFilter: 'ALL', violOnly: false,
    filtered: [],
    selectedCmd: -1,
    focusViolSeq: -1,
    flashCi: -1,
    pcSel: null,
    pcGrid: null,
    playing: false,
    playTimer: 0,
    hist: [],
    histIdx: -1,
    exportText: ''
  };

  let cmdList, violList;

  /* ---------------- 数据载入 / 重算 ---------------- */
  function cloneCommands(cmds) { return JSON.parse(JSON.stringify(cmds || [])); }

  function loadDoc(doc, name, opts) {
    if (!doc || !Array.isArray(doc.commands)) {
      toast('载入失败：缺少 commands 数组', 'bad');
      return;
    }
    state.doc = doc;
    state.sourceName = name || '外部数据';
    state.hist = [JSON.stringify(cloneCommands(doc.commands))];
    state.histIdx = 0;
    state.frameK = 1;
    state.selectedCmd = 0;
    state.focusViolSeq = -1;
    state.pcSel = null;
    // 重置筛选 UI
    state.q = ''; state.opFilter = 'ALL'; state.bpFilter = 'ALL'; state.violOnly = false;
    $('#cmd-search').value = '';
    $('#filter-op').value = 'ALL';
    $('#filter-bp').value = 'ALL';
    $('#filter-viol').checked = false;
    recompute(!opts || opts.focusFirst !== false);
  }

  function recompute(focusFirstViol) {
    if (!state.doc) return;
    stopPlay();
    const r = DPE.analyzeCase(state.doc, { trace: true });
    state.result = r;
    const M = r.commands.length;
    if (focusFirstViol && r.violations.length) {
      state.frameK = Math.min(M, r.violations[0].cmd_index + 1);
    } else {
      state.frameK = Math.max(0, Math.min(state.frameK, M));
    }
    state.selectedCmd = state.frameK - 1;
    applyFilters();
    renderKpi();
    renderCmdList();
    renderViolList();
    renderSnapshot();
    renderLatent();
    updateTransport();
    updateEditBar();
    updateStatus();
  }

  /* ---------------- 筛选 ---------------- */
  function effectiveBp(cmd) {
    if (!cmd || !cmd.op) return null;
    if (cmd.op === 'draw') return 'GRAPHICS';
    if (cmd.op === 'dispatch') return 'COMPUTE';
    if (cmd.op === 'bind_pipeline') {
      const p = state.doc.pipelines && state.doc.pipelines[cmd.pipeline];
      return p ? p.bind_point : null;
    }
    return cmd.bind_point || null;
  }

  function applyFilters() {
    const cmds = state.doc.commands;
    const q = state.q.trim().toLowerCase();
    const pertByCmd = new Map();
    for (const p of state.result.perturbations) pertByCmd.set(p.cmd, (pertByCmd.get(p.cmd) || 0) + 1);
    state._pertByCmd = pertByCmd;
    const violCmdSet = new Set(state.result.violations.map((v) => v.cmd_index));
    const out = [];
    for (let i = 0; i < cmds.length; i++) {
      const cmd = cmds[i];
      if (state.opFilter !== 'ALL' && cmd.op !== state.opFilter) continue;
      const bp = effectiveBp(cmd);
      if (state.bpFilter !== 'ALL' && bp !== state.bpFilter) continue;
      if (state.violOnly && !violCmdSet.has(i) && !pertByCmd.has(i)) continue;
      if (q) {
        const hay = (i + ' ' + cmd.op + ' ' + JSON.stringify(cmd)).toLowerCase();
        if (!hay.includes(q)) continue;
      }
      out.push(i);
    }
    state.filtered = out;
  }

  /* ---------------- KPI ---------------- */
  function renderKpi() {
    const s = state.result.summary;
    const kindDot = (kind, color) =>
      `<span class="kind-dot" style="--dot:${color}">${KIND_LABEL[kind] || kind} ${s.by_kind[kind] || 0}</span>`;
    const kindColors = {
      NO_PIPELINE: '#f2b544', SET_UNBOUND: '#7d8aa3', SET_DISTURBED: '#ff6470',
      PUSH_CONSTANT_INVALID: '#ff9db0', DYNAMIC_OFFSET_ERROR: '#f2b544', INVALID_COMMAND: '#ff8a5c'
    };
    const activeKinds = Object.keys(KIND_LABEL).filter((k) => (s.by_kind[k] || 0) > 0);
    const kindDotsHtml = activeKinds.length
      ? activeKinds.map((k) => kindDot(k, kindColors[k])).join('')
      : '<span class="kind-dot" style="--dot:var(--ok)">全部规则通过</span>';
    $('#kpi-strip').innerHTML = `
      <div class="kpi">
        <span class="k-label">命令总数</span>
        <span class="k-value">${s.command_count.toLocaleString()}</span>
        <span class="k-sub">管线 ${s.bind_pipeline_count} · 集合 ${s.bind_descriptor_sets_count} · Push ${s.push_constants_count} · 复位 ${s.reset_count}</span>
      </div>
      <div class="kpi">
        <span class="k-label">Pipeline 布局</span>
        <span class="k-value">${s.pipeline_layout_count}</span>
        <span class="k-sub">Set 布局 ${s.set_layout_count}（槽 0..7）</span>
      </div>
      <div class="kpi">
        <span class="k-label">管线 / 描述符集</span>
        <span class="k-value">${s.pipeline_count} / ${s.descriptor_set_count}</span>
        <span class="k-sub">对齐 ${s.min_offset_alignment} · Push ${s.push_constant_size} B</span>
      </div>
      <div class="kpi kpi-accent">
        <span class="k-label">绘制 / 分派</span>
        <span class="k-value">${(s.draw_count + s.dispatch_count).toLocaleString()}</span>
        <span class="k-sub">GRAPHICS draw ${s.draw_count} · COMPUTE dispatch ${s.dispatch_count}</span>
      </div>
      <div class="kpi ${s.violation_count ? 'kpi-bad' : 'kpi-ok'}">
        <span class="k-label">违规上报</span>
        <span class="k-value">${s.violation_count.toLocaleString()}</span>
        <span class="kind-dots">${kindDotsHtml}</span>
      </div>
      <div class="kpi ${s.validate_ms < 2000 ? 'kpi-ok' : 'kpi-bad'}">
        <span class="k-label">全量校验耗时</span>
        <span class="k-value">${s.validate_ms.toFixed(0)}<span style="font-size:12px"> ms</span></span>
        <span class="k-sub">扰动事件 ${s.perturbation_count} · 预算 2000 ms${s.total_ms !== s.validate_ms ? ` · 含快照 ${s.total_ms.toFixed(0)}ms` : ''}</span>
      </div>`;
  }

  /* ---------------- 命令列表行 ---------------- */
  function cmdSummary(cmd) {
    switch (cmd.op) {
      case 'bind_pipeline': {
        const p = state.doc.pipelines[cmd.pipeline];
        return [`→ 管线 ${cmd.pipeline}`, p ? `layout ${p.layout} · ${p.bind_point}` : '未知管线'];
      }
      case 'bind_descriptor_sets':
        return [`${cmd.layout} · first_set=${cmd.first_set} · ${(cmd.sets || []).length} 个集合 · ${(cmd.dynamic_offsets || []).length} 动态偏移`,
          (cmd.sets || []).join(' , ')];
      case 'push_constants':
        return [`${cmd.layout} · ${(cmd.stages || []).join('+')} · [${cmd.offset}, +${cmd.size}) B`,
          `bind_point=${cmd.bind_point}`];
      case 'draw':
        return ['GRAPHICS 绘制分派（仅校验静态使用槽位/字节）', 'op=draw'];
      case 'dispatch':
        return ['COMPUTE 计算分派（仅校验静态使用槽位/字节）', 'op=dispatch'];
      case 'reset_bind_point':
        return [`清空 ${cmd.bind_point} 绑定点状态`, 'op=reset_bind_point'];
      default:
        return [cmd.op || '?', ''];
    }
  }

  function cmdRowHtml(ci, pos) {
    const cmd = state.doc.commands[ci];
    const [sum1, sum2] = cmdSummary(cmd);
    const bp = effectiveBp(cmd);
    const frame = state.result.frames[ci + 1];
    const vCount = frame ? frame.v1 - frame.v0 : 0;
    const pCount = state._pertByCmd.get(ci) || 0;
    const selected = ci === state.frameK - 1 ? ' selected' : '';
    const flash = ci === state.flashCi ? ' flash' : '';
    return `<div class="vl-row${selected}${flash}" data-ci="${ci}" style="top:${pos * 46}px;height:46px">
      <span class="cmd-idx">${ci}</span>
      <div class="cmd-main">
        <div class="cmd-line1">
          <span class="op-badge op-${cmd.op}">${OP_LABEL[cmd.op] || cmd.op}</span>
          <span class="bp-chip ${bp || 'none'}">${bp || '—'}</span>
          <span class="cmd-summary" title="${esc(sum1)}">${esc(sum1)}</span>
        </div>
        <div class="cmd-line2" title="${esc(sum2)}">${esc(sum2)}</div>
      </div>
      <div class="cmd-right">
        <div class="row-badges">
          ${vCount ? `<span class="mini-badge viol" title="本命令产生 ${vCount} 条违规">${vCount} 违规</span>` : ''}
          ${pCount ? `<span class="mini-badge pert" title="本命令引发 ${pCount} 次状态扰动">${pCount} 扰</span>` : ''}
        </div>
        <div class="row-actions">
          <button class="btn-icon" data-act="insert" data-ci="${ci}" title="在 #${ci} 后插入命令" type="button">＋</button>
          <button class="btn-icon" data-act="edit" data-ci="${ci}" title="编辑命令" type="button">✎</button>
          <button class="btn-icon danger" data-act="delete" data-ci="${ci}" title="删除命令" type="button">🗑</button>
        </div>
      </div>
    </div>`;
  }

  function renderCmdList() {
    $('#cmd-count').textContent = `${state.filtered.length}/${state.doc.commands.length}`;
    if (!cmdList) {
      cmdList = new VList($('#cmd-list'), $('#cmd-canvas'), 46, cmdRowHtml);
      $('#cmd-canvas').addEventListener('click', onCmdCanvasClick);
    }
    cmdList.setItems(state.filtered, false);
  }

  function onCmdCanvasClick(e) {
    const actBtn = e.target.closest('[data-act]');
    const row = e.target.closest('.vl-row');
    if (!row) return;
    const ci = Number(row.dataset.ci);
    if (actBtn) {
      const act = actBtn.dataset.act;
      if (act === 'edit') openCmdModal('edit', ci);
      else if (act === 'insert') openCmdModal('insert', ci);
      else if (act === 'delete') deleteCommand(ci);
      return;
    }
    selectCommand(ci);
  }

  /* ---------------- 违规列表行 ---------------- */
  function violRowHtml(v) {
    const sel = v.seq === state.focusViolSeq ? ' selected' : '';
    const bp = v.bind_point || '';
    return `<div class="vl-row viol-card${sel}" data-vseq="${v.seq}" style="top:${v._pos * 92}px;height:92px">
      <div class="viol-top">
        <span class="kind-badge ${v.kind}">${KIND_LABEL[v.kind] || v.kind}</span>
        <span class="viol-cmd">命令 #${v.cmd_index}</span>
        <span class="bp-chip ${bp || 'none'}">${bp || '—'}</span>
      </div>
      <div class="viol-msg">${esc(v.message)}</div>
      <div class="viol-chips">
        ${v.set != null ? `<span class="v-chip">set ${v.set}${v.binding != null ? ` · binding ${v.binding}` : ''}</span>` : ''}
        ${v.byte_range ? `<span class="v-chip">bytes [${v.byte_range[0]}, ${v.byte_range[1]})</span>` : ''}
        ${v.stages && v.stages.length ? `<span class="v-chip">${v.stages.join('/')}</span>` : ''}
        ${v.culprit_cmd >= 0
          ? `<button class="v-chip cul" data-jump="${v.culprit_cmd}" data-bp="${bp}" type="button">上游肇事 #${v.culprit_cmd} ↗</button>`
          : '<span class="v-chip">culprit -1</span>'}
      </div>
    </div>`;
  }

  function renderViolList() {
    $('#viol-count').textContent = state.result.violations.length;
    if (!violList) {
      violList = new VList($('#viol-list'), $('#viol-canvas'), 92, (v, pos) => {
        v._pos = pos;
        return violRowHtml(v);
      });
      $('#viol-canvas').addEventListener('click', onViolCanvasClick);
    }
    violList.setItems(state.result.violations, true);
  }

  function onViolCanvasClick(e) {
    const jump = e.target.closest('[data-jump]');
    if (jump) {
      e.stopPropagation();
      jumpToCmd(Number(jump.dataset.jump), jump.dataset.bp || null);
      return;
    }
    const card = e.target.closest('.viol-card');
    if (card) {
      const seq = Number(card.dataset.vseq);
      const v = state.result.violations.find((x) => x.seq === seq);
      if (v) {
        state.focusViolSeq = seq;
        jumpToCmd(v.cmd_index, v.bind_point);
        violList.refresh();
      }
    }
  }

  /* ---------------- 步进 / 跳转 ---------------- */
  function setFrame(k, opts) {
    const M = state.result.commands.length;
    k = Math.max(0, Math.min(M, k | 0));
    state.frameK = k;
    state.selectedCmd = k - 1;
    state.pcSel = null;
    updateTransport();
    renderSnapshot();
    if (cmdList) cmdList.refresh();
    updateEditBar();
    if (opts && opts.scroll) {
      const pos = state.filtered.indexOf(k - 1);
      if (pos >= 0) cmdList.scrollToPos(pos, 'smooth');
    }
  }

  function selectCommand(ci) {
    state.selectedCmd = ci;
    setFrame(ci + 1);
  }

  function jumpToCmd(ci, bp) {
    if (!Number.isInteger(ci) || ci < 0) return;
    if (bp === 'GRAPHICS' || bp === 'COMPUTE') {
      state.bp = bp;
      syncBpTabs();
    }
    state.flashCi = ci;
    setFrame(ci + 1, { scroll: true });
    if (cmdList) cmdList.refresh();
    setTimeout(() => { state.flashCi = -1; if (cmdList) cmdList.refresh(); }, 1250);
    toast(`溯源跳转：命令 #${ci}${bp ? '（' + bp + '）' : ''}`);
  }

  function updateTransport() {
    const M = state.result ? state.result.commands.length : 0;
    const slider = $('#step-slider');
    slider.max = M;
    slider.value = state.frameK;
    $('#step-label').textContent = `${state.frameK} / ${M}`;
    $('#step-play').textContent = state.playing ? '⏸' : '▶';
  }

  function syncBpTabs() {
    $$('.bp-tab').forEach((b) => {
      const on = b.dataset.bp === state.bp;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }

  /* ---------------- 快照渲染 ---------------- */
  function renderSnapshot() {
    const body = $('#snapshot-body');
    const r = state.result;
    const M = r.commands.length;
    const k = state.frameK;
    const ci = k - 1;
    const fk = state.before ? Math.max(0, k - 1) : k;
    const frame = r.frames[fk];
    const key = state.bp === 'GRAPHICS' ? 'G' : 'C';
    const cmd = ci >= 0 ? state.doc.commands[ci] : null;

    let html = '';
    html += renderCmdCard(ci, cmd, fk);
    html += renderPipelineCard(frame, key);
    html += `<h3 class="sec-title">Set 槽状态 · ${state.bp}
      <span class="sec-note">帧 #${fk} / ${M} · ${state.before ? '该命令执行前' : '该命令执行后'}</span></h3>`;
    html += `<div class="set-grid">${frame.sets[key].map((tup, s) => renderSetCard(tup, s, state.bp)).join('')}</div>`;
    html += renderPushMatrix(frame, fk, key);
    if (cmd && (cmd.op === 'draw' || cmd.op === 'dispatch')) {
      html += renderDrawReport(ci);
    }
    html += renderRulesCard();
    body.innerHTML = html;

    // 默认 PC 详情
    const detail = $('#pc-detail');
    if (detail) detail.textContent = '点击矩阵中的字节，查看 阶段 / 有效性 / 写入布局 / 肇事命令';
  }

  function renderCmdCard(ci, cmd, fk) {
    if (ci < 0 || !cmd) {
      return `<section class="cmd-card">
        <div class="cmd-title"><span class="cmd-no">帧 #${fk}</span>
        <span class="state-badge UNBOUND">初始快照</span></div>
        <div class="form-hint">尚未执行任何命令。用底部步进条或 ← / → 开始逐命令排查。</div>
      </section>`;
    }
    const bp = effectiveBp(cmd);
    const vHere = state.result.violations.filter((v) => v.cmd_index === ci);
    const pHere = state.result.perturbations.filter((p) => p.cmd === ci);
    return `<section class="cmd-card">
      <div class="cmd-title">
        <span class="op-badge op-${cmd.op}">${OP_LABEL[cmd.op] || cmd.op}</span>
        <span class="cmd-no">命令 #${ci}</span>
        <span class="bp-chip ${bp || 'none'}">${bp || '无绑定点字段'}</span>
        ${state.before ? '<span class="mini-badge pert">当前查看执行前帧</span>' : ''}
      </div>
      <pre class="cmd-json">${esc(JSON.stringify(cmd, null, 2))}</pre>
      <div class="cmd-effect-line">
        ${vHere.map((v) => `<span class="kind-badge ${v.kind}">${KIND_LABEL[v.kind] || v.kind}${v.culprit_cmd >= 0 && v.cmd_index !== v.culprit_cmd ? ` · 归因#${v.culprit_cmd}` : ''}</span>`).join('')}
        ${pHere.length ? `<span class="mini-badge pert">本命令引发 ${pHere.length} 次槽位扰动</span>` : ''}
        ${!vHere.length && !pHere.length ? '<span class="form-hint">本命令本身无违规上报、未引发状态扰动</span>' : ''}
      </div>
    </section>`;
  }

  function renderPipelineCard(frame, key) {
    const pid = frame.pipes[key];
    const lid = frame.layouts[key];
    const cls = key === 'G' ? 'gfx' : 'cmp';
    return `<section class="check-card">
      <div class="sec-title" style="margin-bottom:2px">当前绑定管线 · ${state.bp}</div>
      <div class="pipeline-line">
        <span class="id-chip ${pid ? cls : 'muted'}">pipeline: ${esc(pid || '（无）')}</span>
        <span class="id-chip ${lid ? cls : 'muted'}">layout: ${esc(lid || '（无）')}</span>
        <span class="form-hint">GRAPHICS 与 COMPUTE 各自独立维护管线 / 集合 / Push 状态</span>
      </div>
    </section>`;
  }

  function renderSetCard(tup, s, bp) {
    const [ds, lay, code, cul] = tup;
    const stateName = STATE_LABEL[code];
    let culpritHtml;
    if (cul >= 0) {
      culpritHtml = `<button class="culprit-chip" data-jump="${cul}" data-bp="${bp}" type="button">上游肇事 #${cul} ↗</button>`;
    } else if (code === 1) {
      culpritHtml = '<span class="culprit-chip zero">兼容有效</span>';
    } else {
      culpritHtml = '<span class="culprit-chip zero">未绑定</span>';
    }
    return `<div class="set-card state-${['UNBOUND', 'VALID', 'DISTURBED'][code]}">
      <div class="set-top">
        <span class="set-no">Set ${s}</span>
        <span class="state-badge ${['UNBOUND', 'VALID', 'DISTURBED'][code]}">${stateName}</span>
      </div>
      <span class="set-id" title="${esc(ds || '')}">DS ${esc(ds || '—')}</span>
      <span class="set-layout" title="${esc(lay || '')}">layout ${esc(lay || '—')}</span>
      ${culpritHtml}
    </div>`;
  }

  function renderPushMatrix(frame, fk, key) {
    const grids = DPE.pushGridAt(state.result, fk);
    state.pcGrid = grids;
    const grid = key === 'G' ? grids.GRAPHICS : grids.COMPUTE;
    const lid = frame.layouts[key];
    const pid = frame.pipes[key];
    const pl = lid ? state.result.ctx.pipelineLayouts.get(lid) : null;
    const pipe = pid ? state.result.ctx.pipelines.get(pid) : null;
    const usedRanges = pipe ? pipe.used_push_ranges : [];

    const layoutCover = (b, stg) => (pl ? pl.ranges.some((r) =>
      r.offset <= b && b < r.offset + r.size && r.stages.includes(stg)) : false);
    const usedCover = (b, stg) => usedRanges.some((r) =>
      r.offset <= b && b < r.offset + r.size && (r.stages || []).includes(stg));

    const ruler = [0, 16, 32, 48, 64, 80, 96, 112]
      .map((x) => `<span>${x}</span>`).join('');

    const rows = STAGES.map((stg, si) => {
      const layer = grid[si]; // { v: Uint8Array(128), l: Array(128), c: Int32Array(128) }
      const cells = [];
      for (let b = 0; b < 128; b++) {
        const valid = layer.v[b] === 1;
        const cls = ['pc-cell'];
        cls.push(valid ? 'is-valid' : (layer.c[b] >= 0 ? 'is-bad' : 'is-empty'));
        if (layoutCover(b, stg)) cls.push('is-layout-range');
        if (usedCover(b, stg)) cls.push('is-used');
        if (state.pcSel && state.pcSel.stg === stg && state.pcSel.byte === b) cls.push('sel');
        const tip = `字节 ${b} · ${stg} · ${valid ? '有效' : '失效'} · 布局 ${layer.l[b] || '—'} · culprit #${layer.c[b]}`;
        cells.push(`<button type="button" class="${cls.join(' ')}" data-stg="${stg}" data-byte="${b}" title="${esc(tip)}" aria-label="${esc(tip)}"></button>`);
      }
      return `<div class="pc-row"><span class="pc-stage-label">${stg}</span><div class="pc-cells">${cells.join('')}</div></div>`;
    }).join('');

    return `<section class="check-card">
      <div class="sec-title" style="margin-bottom:8px">Push Constant 字节 × 阶段矩阵
        <span class="sec-note">128 B · 琥珀顶条=当前布局 range · 青色描边=本管线 used_push_ranges</span></div>
      <div class="pc-wrap">
        <div class="pc-ruler">${ruler}</div>
        <div class="pc-rows">${rows}</div>
        <div class="pc-legend">
          <span><i style="background:var(--ok)"></i>有效</span>
          <span><i style="background:var(--bad)"></i>失效（有肇事命令）</span>
          <span><i style="background:#1b2436;border:1px solid var(--line)"></i>从未写入/已清空</span>
          <span><i style="background:transparent;box-shadow:inset 0 0 0 1.5px var(--accent)"></i>绘制静态使用</span>
        </div>
        <div class="pc-detail" id="pc-detail"></div>
      </div>
    </section>`;
  }

  function aggregateByteRanges(list) {
    const byStage = {};
    for (const x of list) (byStage[x.stage] = byStage[x.stage] || []).push(x.byte);
    const out = [];
    for (const [stg, bytes] of Object.entries(byStage)) {
      bytes.sort((a, b) => a - b);
      let start = bytes[0], prev = bytes[0];
      const pushRange = (end) => out.push({ stage: stg, start, end });
      for (let i = 1; i < bytes.length; i++) {
        const b = bytes[i];
        if (b === prev + 1) { prev = b; continue; }
        pushRange(prev + 1);
        start = b; prev = b;
      }
      pushRange(prev + 1);
    }
    return out;
  }

  function renderDrawReport(ci) {
    const rep = state.result.drawReports.find((d) => d.cmd === ci);
    if (!rep) return '';
    const setRows = rep.checkedSets.map((c) => {
      const ok = c.ok;
      return `<div class="check-row">
        <span class="check-target">set ${c.set} · binding ${c.binding} · ${c.stages.join('/') || '—'}</span>
        <span class="state-badge ${c.state}">${STATE_LABEL[{ UNBOUND: 0, VALID: 1, DISTURBED: 2 }[c.state]]}</span>
        <span class="${ok ? 'check-ok' : 'check-fail'}">${ok ? '✓ 兼容' : '✗ 上报'}</span>
        ${c.culprit >= 0 ? `<button class="culprit-chip" data-jump="${c.culprit}" data-bp="${rep.bp}" type="button">肇事 #${c.culprit}</button>` : ''}
      </div>`;
    }).join('') || '<div class="form-hint">该管线未声明 used_bindings</div>';

    const pushRows = rep.pushChecks.map((pc) => {
      if (!pc.groups.length) {
        return `<div class="check-row"><span class="check-target">push [${pc.offset},+${pc.size}) · ${pc.stages.join('/')}</span><span class="check-ok">✓ 字节/阶段均有效且布局兼容</span></div>`;
      }
      return pc.groups.map((g) => `<div class="check-row">
        <span class="check-target">push bytes [${g.byte_range[0]}, ${g.byte_range[1]}) · ${g.stages.join('/')}</span>
        <span class="check-fail">✗ PUSH_CONSTANT_INVALID</span>
        <button class="culprit-chip" data-jump="${g.culprit_cmd}" data-bp="${rep.bp}" type="button">合并归因 #${g.culprit_cmd}</button>
      </div>`).join('');
    }).join('') || '<div class="form-hint">该管线未声明 used_push_ranges</div>';

    const latentSetHtml = rep.latentSets.map((x) =>
      `<button class="v-chip cul" data-jump="${x.culprit_cmd}" data-bp="${rep.bp}" type="button" title="未被本管线 used_bindings 引用，按规则不上报">静默 set ${x.set} · #${x.culprit_cmd} ↗</button>`).join('');
    const latentRanges = aggregateByteRanges(rep.latentPush);
    const latentPushHtml = latentRanges.map((g) =>
      `<span class="v-chip" title="未被本管线 used_push_ranges 覆盖，按规则不上报">静默字节 [${g.start},${g.end}) ${g.stage}</span>`).join('');

    return `<section class="check-card">
      <div class="sec-title" style="margin-bottom:6px">本次分派检查台账 · 命令 #${ci}（${rep.bp}）</div>
      ${setRows}
      <div style="height:4px"></div>
      ${pushRows}
      ${(latentSetHtml || latentPushHtml) ? `<div class="latent-inline" style="margin-top:6px">
        <span>未静态使用 → 抑制误报：</span>${latentSetHtml}${latentPushHtml}
      </div>` : ''}
    </section>`;
  }

  function renderRulesCard() {
    return `<details class="check-card" style="display:block">
      <summary class="sec-title" style="cursor:pointer;list-style:none">判定规则要点（与 spec.md 一致）</summary>
      <div class="form-hint" style="margin-top:8px; line-height:1.7; font-size:11.5px">
        ① GRAPHICS / COMPUTE 状态完全隔离；bind_pipeline 按管线声明的 bind_point 路由。<br>
        ② 兼容 = Push Range 规范化集合相等（pc_compat）且 set_layouts[0..k] 绑定元组
        (binding,type,count,stages) 逐项相同（前缀比较：低位不一致会令高号集级联）。<br>
        ③ 绑管线 / 绑集合时对 VALID 槽做兼容核对，失败置 DISTURBED 并记录上游命令号。<br>
        ④ Push Constant 的 pc 不符会把该绑定点全部 VALID 集合（从 0 号集起）扰动；字节按
        字节×阶段记录 valid/layout/culprit。<br>
        ⑤ 动态偏移按批内 j 升序、集合内动态槽 binding 升序消费，严格匹配数量，校验对齐与越界。<br>
        ⑥ draw/dispatch 只检查管线 used_bindings 与 used_push_ranges；未使用的失效槽位/字节不报错；
        Push 失败按连续字节区间 + 相同 culprit 合并。<br>
        ⑦ reset_bind_point 清空该绑定点全部状态并把归因记到复位命令。
      </div>
    </details>`;
  }

  /* PC 单元格点选详情（不整体重绘，避免滚动位置跳动） */
  $('#snapshot-body').addEventListener('click', (e) => {
    const jump = e.target.closest('[data-jump]');
    if (jump) { jumpToCmd(Number(jump.dataset.jump), jump.dataset.bp || null); return; }
    const cell = e.target.closest('.pc-cell');
    if (!cell || !state.pcGrid) return;
    const stg = cell.dataset.stg;
    const b = Number(cell.dataset.byte);
    const si = STAGES.indexOf(stg);
    const key = state.bp === 'GRAPHICS' ? 'GRAPHICS' : 'COMPUTE';
    const layer = state.pcGrid[key][si];
    state.pcSel = { stg, byte: b };
    $$('.pc-cell', $('#snapshot-body')).forEach((x) => x.classList.toggle('sel', x.dataset.stg === stg && Number(x.dataset.byte) === b));
    const detail = $('#pc-detail');
    if (detail) {
      detail.innerHTML = `字节 <b>${b}</b> · 阶段 <b>${stg}</b> · ${layer.v[b] ? '<span class="check-ok">有效</span>' : '<span class="check-fail">失效</span>'}
        · 写入布局 <span class="id-chip" style="height:auto">${esc(layer.l[b] || '—')}</span>
        · 归因命令 ${layer.c[b] >= 0 ? `<button class="culprit-chip" data-jump="${layer.c[b]}" data-bp="${state.bp}" type="button">#${layer.c[b]} ↗</button>` : '<span class="culprit-chip zero">-1（从未写入）</span>'}`;
    }
  });

  /* ---------------- 误报抑制总览 ---------------- */
  // 把一次分派的 latentPush（{byte,stage,culprit_cmd}）按阶段+归因聚成连续区间
  function aggregateLatentPushGroups(reports) {
    const groups = new Map();
    for (const rep of reports) {
      for (const x of rep.latentPush) {
        const key = `${rep.cmd}|${rep.bp}|${x.stage}|${x.culprit_cmd}`;
        if (!groups.has(key)) {
          groups.set(key, { cmd: rep.cmd, bp: rep.bp, stage: x.stage, cul: x.culprit_cmd, bytes: [] });
        }
        groups.get(key).bytes.push(x.byte);
      }
    }
    const chips = [];
    for (const g of groups.values()) {
      g.bytes.sort((a, b) => a - b);
      let start = g.bytes[0], prev = g.bytes[0];
      const flush = (end) => {
        chips.push(`<button class="v-chip cul" data-jump="${g.cul}" data-bp="${g.bp}" type="button"
          title="命令 #${g.cmd} 的分派未静态使用这些字节，按规则不上报；失效归因命令 #${g.cul}">
          #${g.cmd} ${g.bp} ${g.stage} 字节[${start},${end}) 静默 · 肇事#${g.cul} ↗</button>`);
      };
      for (let i = 1; i < g.bytes.length; i++) {
        const b = g.bytes[i];
        if (b === prev + 1) { prev = b; continue; }
        flush(prev + 1);
        start = b; prev = b;
      }
      flush(prev + 1);
    }
    return chips;
  }

  function renderLatent() {
    const box = $('#latent-box');
    const reports = state.result.drawReports;
    let setObs = 0, pushObs = 0;
    const chips = [];
    for (const rep of reports) {
      setObs += rep.latentSets.length;
      pushObs += rep.latentPush.length;
      for (const x of rep.latentSets) {
        if (chips.length < 40) {
          chips.push(`<button class="v-chip cul" data-jump="${x.culprit_cmd}" data-bp="${rep.bp}" type="button" title="命令 #${rep.cmd} 的 ${rep.op} 未静态使用该槽">#${rep.cmd} ${rep.bp} set${x.set} 静默 · #${x.culprit_cmd} ↗</button>`);
        }
      }
    }
    const pushChips = aggregateLatentPushGroups(reports);
    for (const c of pushChips) if (chips.length < 60) chips.push(c);
    box.innerHTML = `
      <h3>误报抑制 · 未用槽位/字节</h3>
      <p>全流程绘制分派中，<b style="color:var(--warn)">${setObs}</b> 个“已扰动但未被 used_bindings 引用”的槽位、
      <b style="color:var(--warn)">${pushObs}</b> 个“被上游失效但未被 used_push_ranges 覆盖”的字节观测，均按规则<b>不产生违规</b>。点击芯片可溯源。</p>
      <div class="latent-chips">${chips.join('') || '<span class="form-hint">当前数据流没有被忽略的扰动。</span>'}</div>`;
  }

  // 静默扰动芯片的归因跳转（委托一次，避免重算后累积监听器）
  $('#latent-box').addEventListener('click', (e) => {
    const j = e.target.closest('[data-jump]');
    if (j) jumpToCmd(Number(j.dataset.jump), j.dataset.bp || null);
  });

  /* ---------------- 编辑 / 历史 ---------------- */
  function updateEditBar() {
    const ci = state.selectedCmd;
    const info = $('#sel-info');
    if (ci >= 0 && state.doc && ci < state.doc.commands.length) {
      const cmd = state.doc.commands[ci];
      info.textContent = `选中 #${ci} · ${OP_LABEL[cmd.op] || cmd.op}`;
    } else {
      info.textContent = '未选择命令（点击列表行）';
    }
    $('#btn-undo').disabled = state.histIdx <= 0;
    $('#btn-redo').disabled = state.histIdx >= state.hist.length - 1;
    const hasSel = ci >= 0;
    $('#btn-edit').disabled = !hasSel;
    $('#btn-delete').disabled = !hasSel;
    $('#btn-insert').disabled = !hasSel;
  }

  function pushHistory() {
    state.hist.splice(state.histIdx + 1);
    state.hist.push(JSON.stringify(cloneCommands(state.doc.commands)));
    state.histIdx = state.hist.length - 1;
    if (state.hist.length > 80) { state.hist.shift(); state.histIdx--; }
    updateEditBar();
  }

  function applyMutationAndRecompute(mutate, focusFrame) {
    mutate();
    pushHistory();
    recompute(false);
    if (Number.isInteger(focusFrame)) setFrame(focusFrame, { scroll: true });
  }

  function deleteCommand(ci) {
    if (ci < 0 || ci >= state.doc.commands.length) return;
    const removed = state.doc.commands[ci];
    applyMutationAndRecompute(() => state.doc.commands.splice(ci, 1), Math.min(ci + 1, state.doc.commands.length));
    toast(`已删除命令 #${ci}（${OP_LABEL[removed.op] || removed.op}），可撤销`);
  }

  function undo() {
    if (state.histIdx <= 0) return;
    state.histIdx--;
    state.doc.commands = JSON.parse(state.hist[state.histIdx]);
    recompute(false);
    toast('已撤销上一次命令编辑');
  }
  function redo() {
    if (state.histIdx >= state.hist.length - 1) return;
    state.histIdx++;
    state.doc.commands = JSON.parse(state.hist[state.histIdx]);
    recompute(false);
    toast('已重做');
  }

  /* ---- 命令编辑模态 ---- */
  const cmdModal = $('#cmd-modal');
  let editing = null; // {mode:'edit'|'insert', index:number}

  function openCmdModal(mode, index) {
    const anchor = (mode === 'edit' && index >= 0) ? state.doc.commands[index]
      : (mode === 'insert' && index >= 0 ? JSON.parse(JSON.stringify(state.doc.commands[index])) : { op: 'draw' });
    editing = { mode, index };
    $('#cmd-modal-title').textContent = mode === 'edit'
      ? `编辑命令 #${index}`
      : (index >= 0 ? `在命令 #${index} 之后插入新命令` : '在末尾追加命令');
    renderCmdForm(anchor);
    cmdModal.hidden = false;
    setTimeout(() => { const f = $('#f-op'); if (f) f.focus(); }, 30);
  }

  function closeModal(id) { $('#' + id).hidden = true; }

  function options(map, selected) {
    return Object.keys(map || {}).map((id) =>
      `<option value="${esc(id)}"${id === selected ? ' selected' : ''}>${esc(id)}</option>`).join('');
  }

  function renderCmdForm(cmd) {
    const body = $('#cmd-modal-body');
    const op = cmd.op || 'draw';
    const stgChecks = STAGES.map((s) =>
      `<label class="check"><input type="checkbox" name="f-stg" value="${s}" ${(cmd.stages || []).includes(s) ? 'checked' : ''}>${s}</label>`).join('');
    let fields = '';
    if (op === 'bind_pipeline') {
      fields = `<div class="form-grid">
        <label>pipeline</label>
        <select id="f-pipeline" class="select" style="width:100%">${options(state.doc.pipelines, cmd.pipeline)}</select>
      </div>`;
    } else if (op === 'bind_descriptor_sets') {
      fields = `<div class="form-grid">
        <label>bind_point</label>
        <select id="f-bp" class="select" style="width:100%">
          <option value="GRAPHICS"${cmd.bind_point !== 'COMPUTE' ? ' selected' : ''}>GRAPHICS</option>
          <option value="COMPUTE"${cmd.bind_point === 'COMPUTE' ? ' selected' : ''}>COMPUTE</option>
        </select>
        <label>layout</label>
        <select id="f-layout" class="select" style="width:100%">${options(state.doc.pipeline_layouts, cmd.layout)}</select>
        <label>first_set</label>
        <input id="f-first" type="number" min="0" value="${cmd.first_set ?? 0}">
        <label>sets (DS id)</label>
        <input id="f-sets" type="text" list="ds-list" value="${esc((cmd.sets || []).join(', '))}" placeholder="DS_CAM, DS_MAT">
        <datalist id="ds-list">${options(state.doc.descriptor_sets, null)}</datalist>
        <label>dynamic_offsets</label>
        <input id="f-offsets" type="text" value="${esc((cmd.dynamic_offsets || []).join(', '))}" placeholder="按消费顺序：256, 512">
        <label class="form-hint" style="grid-column:2;text-align:left">消费顺序：批内集合 j 升序，集合内动态槽 binding 升序；数量须严格匹配。</label>
      </div>`;
    } else if (op === 'push_constants') {
      fields = `<div class="form-grid">
        <label>bind_point</label>
        <select id="f-bp" class="select" style="width:100%">
          <option value="GRAPHICS"${cmd.bind_point !== 'COMPUTE' ? ' selected' : ''}>GRAPHICS</option>
          <option value="COMPUTE"${cmd.bind_point === 'COMPUTE' ? ' selected' : ''}>COMPUTE</option>
        </select>
        <label>layout</label>
        <select id="f-layout" class="select" style="width:100%">${options(state.doc.pipeline_layouts, cmd.layout)}</select>
        <label>stages</label>
        <div class="stage-checks">${stgChecks}</div>
        <label>offset (字节)</label>
        <input id="f-offset" type="number" min="0" value="${cmd.offset ?? 0}">
        <label>size (字节)</label>
        <input id="f-size" type="number" min="1" value="${cmd.size ?? 16}">
      </div>`;
    } else if (op === 'reset_bind_point') {
      fields = `<div class="form-grid">
        <label>bind_point</label>
        <select id="f-bp" class="select" style="width:100%">
          <option value="GRAPHICS"${cmd.bind_point !== 'COMPUTE' ? ' selected' : ''}>GRAPHICS</option>
          <option value="COMPUTE"${cmd.bind_point === 'COMPUTE' ? ' selected' : ''}>COMPUTE</option>
        </select>
      </div>`;
    } else {
      fields = `<div class="form-hint">${op === 'draw' ? 'draw 固定作用于 GRAPHICS 绑定点，无参。' : 'dispatch 固定作用于 COMPUTE 绑定点，无参。'}</div>`;
    }
    body.innerHTML = `
      <div class="form-grid">
        <label>op</label>
        <select id="f-op" class="select" style="width:100%">
          ${Object.keys(OP_LABEL).map((o) => `<option value="${o}"${o === op ? ' selected' : ''}>${o}（${OP_LABEL[o]}）</option>`).join('')}
        </select>
      </div>
      ${fields}
      <div class="form-error" id="cmd-form-error"></div>`;
    $('#f-op').addEventListener('change', (e) => renderCmdForm({ op: e.target.value }));
  }

  function parseIdList(v) {
    return String(v || '').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
  }
  function parseNumList(v) {
    return String(v || '').split(/[,\s]+/).filter(Boolean).map((s) => Number(s));
  }

  function readCmdForm() {
    const op = $('#f-op').value;
    const cmd = { op };
    if (op === 'bind_pipeline') {
      cmd.pipeline = $('#f-pipeline').value;
      if (!state.doc.pipelines[cmd.pipeline]) throw new Error('请选择存在的 pipeline');
    } else if (op === 'bind_descriptor_sets') {
      cmd.bind_point = $('#f-bp').value;
      cmd.layout = $('#f-layout').value;
      cmd.first_set = Number($('#f-first').value);
      cmd.sets = parseIdList($('#f-sets').value);
      cmd.dynamic_offsets = parseNumList($('#f-offsets').value);
      if (!Number.isInteger(cmd.first_set) || cmd.first_set < 0) throw new Error('first_set 必须是非负整数');
      if (!cmd.sets.length) throw new Error('sets 至少包含一个描述符集');
      if (cmd.dynamic_offsets.some((n) => !Number.isInteger(n))) throw new Error('dynamic_offsets 必须全部是整数');
    } else if (op === 'push_constants') {
      cmd.bind_point = $('#f-bp').value;
      cmd.layout = $('#f-layout').value;
      cmd.stages = $$('input[name="f-stg"]:checked').map((c) => c.value);
      cmd.offset = Number($('#f-offset').value);
      cmd.size = Number($('#f-size').value);
      if (!cmd.stages.length) throw new Error('至少选择一个 stage');
      if (!Number.isInteger(cmd.offset) || cmd.offset < 0) throw new Error('offset 必须是非负整数');
      if (!Number.isInteger(cmd.size) || cmd.size <= 0) throw new Error('size 必须是正整数');
    } else if (op === 'reset_bind_point') {
      cmd.bind_point = $('#f-bp').value;
    }
    return cmd;
  }

  $('#cmd-modal-save').addEventListener('click', () => {
    let cmd;
    try { cmd = readCmdForm(); } catch (e) {
      const err = $('#cmd-form-error');
      if (err) err.textContent = '✗ ' + e.message;
      return;
    }
    if (editing.mode === 'edit') {
      const ci = editing.index;
      applyMutationAndRecompute(() => { state.doc.commands[ci] = cmd; }, ci + 1);
      toast(`命令 #${ci} 已更新并重算`);
    } else {
      const at = editing.index >= 0 ? editing.index + 1 : state.doc.commands.length;
      applyMutationAndRecompute(() => state.doc.commands.splice(at, 0, cmd), at + 1);
      toast(`已在位置 ${at} 插入 ${cmd.op} 并重算`);
    }
    closeModal('cmd-modal');
  });

  /* ---------------- 整份 JSON ---------------- */
  $('#btn-raw').addEventListener('click', () => {
    $('#raw-json').value = JSON.stringify(state.doc, null, 2);
    $('#raw-error').textContent = '';
    $('#raw-modal').hidden = false;
  });
  $('#raw-apply').addEventListener('click', () => {
    let parsed;
    try { parsed = JSON.parse($('#raw-json').value); }
    catch (e) { $('#raw-error').textContent = 'JSON 解析失败：' + e.message; return; }
    if (!parsed || !Array.isArray(parsed.commands)) {
      $('#raw-error').textContent = '内容必须是包含 commands 数组的 case 对象';
      return;
    }
    try { DPE.analyzeCase(parsed, { trace: false }); }
    catch (e) { $('#raw-error').textContent = '引擎拒绝该输入：' + e.message; return; }
    state.doc = parsed;
    state.sourceName = '手动编辑 JSON';
    state.hist = [JSON.stringify(cloneCommands(parsed.commands))];
    state.histIdx = 0;
    closeModal('raw-modal');
    recompute(true);
    toast('JSON 已应用并全量重算', 'ok');
  });

  /* ---------------- 导出 ---------------- */
  $('#btn-export').addEventListener('click', () => {
    const exp = DPE.toExport(state.result, state.doc.commands);
    state.exportText = JSON.stringify(exp, null, 2);
    $('#export-json').value = state.exportText;
    const kb = (new Blob([state.exportText]).size / 1024).toFixed(1);
    $('#export-hint').textContent = `violations ${exp.violations.length} 条 · commands ${exp.commands.length} 条 · ${kb} KiB`;
    $('#export-modal').hidden = false;
  });
  $('#export-download').addEventListener('click', () => {
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    const blob = new Blob([state.exportText], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `descriptor-perturb-export-${stamp}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast('已导出 descriptor-perturb-export JSON', 'ok');
  });
  $('#export-copy').addEventListener('click', async () => {
    const ta = $('#export-json');
    try {
      await navigator.clipboard.writeText(state.exportText);
      toast('导出 JSON 已复制到剪贴板', 'ok');
    } catch (e) {
      ta.select();
      try { document.execCommand('copy'); toast('导出 JSON 已复制（兼容模式）', 'ok'); }
      catch (e2) { toast('复制失败，请手动选择文本复制', 'bad'); }
    }
  });

  /* ---------------- 导入 / 拖放 / zip ---------------- */
  $('#btn-import').addEventListener('click', () => $('#file-input').click());
  $('#file-input').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) handleFile(file);
    e.target.value = '';
  });

  async function handleFile(file) {
    try {
      const name = file.name || 'data';
      if (name.toLowerCase().endsWith('.zip') || file.type === 'application/zip') {
        if (!window.ZipRead) throw new Error('zip 读取器未加载');
        const entries = await ZipRead.readZipFile(file);
        const jsonNames = Object.keys(entries).filter((n) => n.toLowerCase().endsWith('.json'));
        if (!jsonNames.length) throw new Error('zip 内没有 .json case 文件');
        let chosen = null;
        for (const n of jsonNames) {
          try { const d = JSON.parse(entries[n].text); if (Array.isArray(d.commands)) { chosen = { d, n }; break; } } catch (_) { /* try next */ }
        }
        if (!chosen) throw new Error('zip 内 JSON 都不是合法 case（缺少 commands）');
        loadDoc(chosen.d, `zip:${name}!${chosen.n}`);
        toast(`已从 ZIP 载入 ${chosen.n}`, 'ok');
      } else {
        const text = await file.text();
        const doc = JSON.parse(text);
        loadDoc(doc, name);
        toast(`已载入 ${name}`, 'ok');
      }
    } catch (e) {
      toast('导入失败：' + e.message, 'bad');
    }
  }

  $('#btn-sample').addEventListener('click', () => {
    if (!SAMPLE) { toast('内嵌样例缺失，请改用导入', 'bad'); return; }
    loadDoc(JSON.parse(JSON.stringify(SAMPLE)), '题给样例 graphics_compute_basic.json');
    toast('已载入题给样例：预期命令 #11 两条 SET_DISTURBED（肇事 #9）', 'ok');
  });

  $('#btn-fetch-zip').addEventListener('click', async () => {
    try {
      const resp = await fetch('samples/descriptor-perturb-cases.zip');
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const ab = await resp.arrayBuffer();
      const entries = await ZipRead.readZip(ab);
      const key = Object.keys(entries).find((n) => n.endsWith('graphics_compute_basic.json'))
        || Object.keys(entries).find((n) => n.endsWith('.json'));
      if (!key) throw new Error('zip 内未找到样例 JSON');
      loadDoc(JSON.parse(entries[key].text), 'samples/descriptor-perturb-cases.zip');
      toast('已从仓库 samples/ 读取 zip 样例', 'ok');
    } catch (e) {
      toast('读取仓库 zip 失败（file:// 打开时请用「导入 JSON/ZIP」或「载入题给样例」）：' + e.message, 'bad');
    }
  });

  // 拖放
  let dragDepth = 0;
  const overlay = $('#drop-overlay');
  window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; overlay.hidden = false; });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('dragleave', (e) => { e.preventDefault(); dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) overlay.hidden = true; });
  window.addEventListener('drop', (e) => {
    e.preventDefault(); dragDepth = 0; overlay.hidden = true;
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) handleFile(file);
  });

  /* ---------------- 压测 ---------------- */
  $('#btn-stress').addEventListener('click', () => {
    toast('正在生成 40000 命令 / 512 布局 / 2048 分派压测用例…');
    setTimeout(() => {
      try {
        const stress = DPE.makeStressCase({ commands: 40000, layouts: 512, draws: 2048, seed: 20261207 });
        const timings = [];
        for (let i = 0; i < 3; i++) {
          const t0 = performance.now();
          DPE.analyzeCase(stress, { trace: false });
          timings.push(performance.now() - t0);
        }
        const med = timings.slice().sort((a, b) => a - b)[1];
        state.doc = stress;
        state.sourceName = '合成压测 40000 命令 / 512 布局 / 2048 分派';
        state.hist = [JSON.stringify(cloneCommands(stress.commands))];
        state.histIdx = 0;
        state.q = ''; state.opFilter = 'ALL'; state.bpFilter = 'ALL'; state.violOnly = false;
        $('#cmd-search').value = ''; $('#filter-op').value = 'ALL';
        $('#filter-bp').value = 'ALL'; $('#filter-viol').checked = false;
        recompute(false);
        toast(`压测完成：纯校验中位 ${med.toFixed(0)} ms（预算 2000 ms）；页面快照路径 ${state.result.summary.total_ms.toFixed(0)} ms`, 'ok');
      } catch (e) {
        toast('压测失败：' + e.message, 'bad');
      }
    }, 40);
  });

  /* ---------------- 传输控件 ---------------- */
  $('#step-first').addEventListener('click', () => setFrame(0, { scroll: true }));
  $('#step-prev').addEventListener('click', () => setFrame(state.frameK - 1, { scroll: true }));
  $('#step-next').addEventListener('click', () => setFrame(state.frameK + 1, { scroll: true }));
  $('#step-last').addEventListener('click', () => setFrame(state.result.commands.length, { scroll: true }));
  $('#step-slider').addEventListener('input', (e) => setFrame(Number(e.target.value)));
  $('#step-play').addEventListener('click', togglePlay);

  function togglePlay() {
    if (state.playing) { stopPlay(); return; }
    if (state.frameK >= state.result.commands.length) setFrame(0);
    state.playing = true;
    updateTransport();
    const tick = () => {
      if (!state.playing) return;
      if (state.frameK >= state.result.commands.length) { stopPlay(); return; }
      setFrame(state.frameK + 1, { scroll: true });
      const speed = Number($('#play-speed').value) || 10;
      state.playTimer = setTimeout(tick, 1000 / speed);
    };
    tick();
  }
  function stopPlay() {
    state.playing = false;
    clearTimeout(state.playTimer);
    if ($('#step-play')) $('#step-play').textContent = '▶';
  }

  /* ---------------- 筛选控件 ---------------- */
  $('#cmd-search').addEventListener('input', (e) => {
    state.q = e.target.value; applyFilters(); cmdList.setItems(state.filtered, true);
  });
  $('#filter-op').addEventListener('change', (e) => { state.opFilter = e.target.value; applyFilters(); cmdList.setItems(state.filtered, true); });
  $('#filter-bp').addEventListener('change', (e) => { state.bpFilter = e.target.value; applyFilters(); cmdList.setItems(state.filtered, true); });
  $('#filter-viol').addEventListener('change', (e) => { state.violOnly = e.target.checked; applyFilters(); cmdList.setItems(state.filtered, true); });

  /* ---------------- 绑定点 tab / 执行前 ---------------- */
  $$('.bp-tab').forEach((b) => b.addEventListener('click', () => {
    state.bp = b.dataset.bp;
    state.pcSel = null;
    syncBpTabs();
    renderSnapshot();
  }));
  $('#snap-before').addEventListener('change', (e) => { state.before = e.target.checked; renderSnapshot(); });

  /* ---------------- 编辑栏按钮 ---------------- */
  $('#btn-insert-end').addEventListener('click', () => openCmdModal('insert', -1));
  $('#btn-insert').addEventListener('click', () => openCmdModal('insert', state.selectedCmd));
  $('#btn-edit').addEventListener('click', () => { if (state.selectedCmd >= 0) openCmdModal('edit', state.selectedCmd); });
  $('#btn-delete').addEventListener('click', () => { if (state.selectedCmd >= 0) deleteCommand(state.selectedCmd); });
  $('#btn-undo').addEventListener('click', undo);
  $('#btn-redo').addEventListener('click', redo);

  /* ---------------- 模态关闭 ---------------- */
  $$('[data-close]').forEach((b) => b.addEventListener('click', () => closeModal(b.dataset.close)));
  $$('.modal-backdrop').forEach((m) => m.addEventListener('click', (e) => { if (e.target === m) m.hidden = true; }));
  document.addEventListener('keydown', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    const typing = tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable;
    const openModals = $$('.modal-backdrop').filter((m) => !m.hidden);
    if (e.key === 'Escape' && openModals.length) {
      openModals[openModals.length - 1].hidden = true;
      return;
    }
    const modalOpen = openModals.length > 0;
    if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) {
      if (typing) return; // 让输入框原生撤销
      e.preventDefault();
      if (e.shiftKey) redo(); else undo();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || e.key === 'Y')) {
      if (typing) return;
      e.preventDefault(); redo(); return;
    }
    if (modalOpen || typing) return;
    if (e.key === 'ArrowLeft') { e.preventDefault(); setFrame(state.frameK - 1, { scroll: true }); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); setFrame(state.frameK + 1, { scroll: true }); }
    else if (e.key === 'Home') { e.preventDefault(); setFrame(0, { scroll: true }); }
    else if (e.key === 'End') { e.preventDefault(); setFrame(state.result.commands.length, { scroll: true }); }
  });

  /* ---------------- 状态栏 ---------------- */
  function updateStatus() {
    const s = state.result.summary;
    $('#st-engine').textContent = `engine ${DPE.VERSION} · 自研状态机`;
    $('#st-dataset').textContent = `数据集：${state.sourceName}`;
    $('#st-timing').textContent = `校验 ${s.validate_ms.toFixed(1)} ms / 含快照 ${s.total_ms.toFixed(1)} ms`;
  }

  /* ---------------- 启动 ---------------- */
  if (SAMPLE) {
    loadDoc(JSON.parse(JSON.stringify(SAMPLE)), '题给样例 graphics_compute_basic.json');
  } else {
    state.doc = { commands: [] };
    state.result = DPE.analyzeCase(state.doc);
    renderKpi(); renderCmdList(); renderViolList(); renderSnapshot(); renderLatent();
    updateTransport(); updateEditBar(); updateStatus();
    toast('未找到内嵌样例，请导入 samples 中的 JSON/ZIP', 'bad');
  }

  // 供自动化冒烟 / 外部调用
  window.DPApp = {
    state,
    loadDoc,
    recompute,
    setFrame,
    jumpToCmd,
    openCmdModal,
    deleteCommand,
    undo, redo,
    exportObject: () => DPE.toExport(state.result, state.doc.commands),
    engine: DPE
  };
})();
