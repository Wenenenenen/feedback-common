/*!
 * 材质变体接口分配器 —— 网页交互层
 * 依赖 src/solver.js（window.MVSolver）。纯原生 JS，无第三方运行时。
 */
(function () {
  'use strict';
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  // 应用状态
  const state = {
    rawText: '',          // 当前项目 JSON 文本
    project: null,        // 解析后的项目对象
    result: null,         // 最近一次求解结果（成功）
    failed: null,         // 最近一次失败结果（错误展示）
    lastExport: null,     // 上次成功导出（失败时保留）
    comboMask: 0,         // 当前勾选的开关组合
    sample: null,         // 内置示例 JSON 文本
  };

  // ---------------------------------------------------------------- 工具
  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function download(filename, content, mime) {
    // artifact 沙箱里 <a download> 可能失效，但本地 file:// 与普通浏览器可用；做能力降级
    try {
      const blob = new Blob([content], { type: mime || 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = el('a');
      a.href = url; a.download = filename;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return true;
    } catch (e) { return false; }
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(() => true).catch(() => fallbackCopy(text));
    }
    return Promise.resolve(fallbackCopy(text));
  }
  function fallbackCopy(text) {
    const ta = el('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    return ok;
  }

  // ---------------------------------------------------------------- 求解入口
  function runSolve() {
    const text = $('#jsonInput').value;
    state.rawText = text;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      state.failed = { status: 'error', errorCode: 'invalid', reasons: ['JSON 解析失败：' + e.message] };
      state.project = null;
      renderError();
      return;
    }
    state.project = parsed;
    const r = window.MVSolver.analyze(parsed);
    if (r.status === 'ok') {
      state.result = r;
      state.failed = null;
      state.lastExport = {
        unified: r.exports.unified,
        perVariant: r.exports.perVariant,
        at: Date.now(),
      };
      // 默认勾选第一个合法组合
      state.comboMask = r.legalCombos[0].mask;
      renderSuccess();
    } else {
      state.failed = r;
      renderError();
    }
  }

  // ---------------------------------------------------------------- 错误渲染
  function renderError() {
    $('#resultPanel').hidden = false;
    $('#successView').hidden = true;
    $('#errorView').hidden = false;
    const codeMap = {
      invalid: '输入校验未通过',
      'no-combination': '无合法开关组合',
      'pin-out-of-range': '锁位越界',
      unsolvable: '空间无解',
      timeout: '求解超时',
    };
    const r = state.failed;
    $('#errorTitle').textContent = codeMap[r.errorCode] || '求解失败';
    $('#errorCard').className = 'error-card severity-' + severityOf(r.errorCode);
    $('#errorReasons').innerHTML = '';
    (r.reasons || []).forEach((reason) => {
      $('#errorReasons').appendChild(el('div', 'error-reason', reason));
    });
    // 保留上次成功导出的提示
    const retained = $('#retainedExport');
    if (state.lastExport) {
      retained.hidden = false;
      retained.querySelector('.retained-time').textContent =
        new Date(state.lastExport.at).toLocaleTimeString();
      retained.querySelectorAll('[data-retained]').forEach((b) => {
        b.onclick = () => {
          const payload = b.dataset.retained === 'unified'
            ? state.lastExport.unified : state.lastExport.perVariant;
          copyText(JSON.stringify(payload, null, 2)).then((ok) =>
            flashToast(ok ? '已复制上次成功导出' : '复制失败'));
        };
      });
    } else retained.hidden = true;
    $('#solveMeta').textContent = r.elapsedMs !== undefined ? `耗时 ${r.elapsedMs} ms` : '';
  }

  function severityOf(code) {
    if (code === 'invalid' || code === 'pin-out-of-range') return 'warn';
    if (code === 'no-combination' || code === 'unsolvable') return 'critical';
    return 'warn';
  }

  // ---------------------------------------------------------------- 成功渲染
  function renderSuccess() {
    $('#resultPanel').hidden = false;
    $('#errorView').hidden = true;
    $('#successView').hidden = false;
    const r = state.result;

    // 概要指标
    $('#metaFlags').textContent = r.project.flags.length;
    $('#metaVaryings').textContent = r.varyings.filter((v) => v.active).length +
      (r.varyings.some((v) => !v.active) ? `（另 ${r.varyings.filter((v) => !v.active).length} 个从不活跃）` : '');
    $('#metaSlots').textContent = `${r.slotsUsed} / 声明 ${r.project.slots}`;
    $('#metaCombos').textContent = `${r.limits.legalComboCount} / ${r.limits.totalCombos}`;
    $('#metaTime').textContent = r.elapsedMs + ' ms';
    $('#metaLB').textContent = r.lowerBoundSlots;
    const gap = $('#metaGap');
    if (r.stats.optimalGap) {
      gap.hidden = false;
      gap.textContent = '时间预算内未完全证明最优，返回已验证最优可行解';
    } else gap.hidden = true;

    renderFlagToggles();
    renderVariantLayout();
    renderUnifiedTable();
    renderVaryingList();
    $('#solveMeta').textContent = `求解完成 · ${r.stats.nodes} 个搜索节点 · ${r.stats.feasibilitySolves} 次可行性检查`;
  }

  // 开关勾选区
  function renderFlagToggles() {
    const r = state.result;
    const box = $('#flagToggles');
    box.innerHTML = '';
    r.project.flags.forEach((flag, idx) => {
      const label = el('label', 'flag-chip');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = ((state.comboMask >>> idx) & 1) === 1;
      cb.addEventListener('change', () => {
        if (cb.checked) state.comboMask |= 1 << idx;
        else state.comboMask &= ~(1 << idx);
        renderVariantLayout();
      });
      label.appendChild(cb);
      label.appendChild(el('span', null, flag));
      box.appendChild(label);
    });
    // 快捷：上一个/下一个合法组合
    $('#prevCombo').onclick = () => stepCombo(-1);
    $('#nextCombo').onclick = () => stepCombo(1);
    renderVariantLayout();
  }

  function stepCombo(delta) {
    const r = state.result;
    const combos = r.legalCombos;
    let idx = combos.findIndex((c) => c.mask === state.comboMask);
    if (idx < 0) idx = 0;
    idx = (idx + delta + combos.length) % combos.length;
    state.comboMask = combos[idx].mask;
    renderFlagToggles();
  }

  // 当前变体布局
  function renderVariantLayout() {
    const r = state.result;
    const host = $('#variantSlots');
    host.innerHTML = '';
    const status = $('#comboStatus');

    if (!r.isLegal(state.comboMask)) {
      const rule = r.forbiddenRuleFor(state.comboMask);
      status.className = 'combo-banner banned';
      status.innerHTML = '';
      status.appendChild(el('strong', null, '当前组合被禁用'));
      if (rule) {
        status.appendChild(document.createTextNode(
          ` · 命中 forbidden[${rule.index}]：必开 [${rule.on.join(', ') || '无'}]，必关 [${rule.off.join(', ') || '无'}]`));
      }
      $('#variantMeta').textContent = '该开关组合不产生接口布局';
      return;
    }
    const combo = r.legalCombos.find((c) => c.mask === state.comboMask);
    status.className = 'combo-banner legal';
    status.textContent = `合法变体 #${combo.index} · 开 [${combo.on.join(', ') || '无'}] · 关 [${combo.off.join(', ') || '无'}] · ${combo.entries.length} 个接口变量`;
    $('#variantMeta').textContent = `该变体占用 ${new Set(combo.entries.map((e) => e.slot)).size} 个槽`;

    // 只展示该变体用到的槽
    const usedSlots = [...new Set(combo.entries.map((e) => e.slot))].sort((a, b) => a - b);
    usedSlots.forEach((s) => {
      const card = el('div', 'slot-card');
      const head = el('div', 'slot-head');
      const interp = combo.entries.find((e) => e.slot === s).interpolation;
      head.appendChild(el('span', 'slot-name', `槽 ${s}`));
      head.appendChild(el('span', 'interp-badge', interp));
      card.appendChild(head);
      const grid = el('div', 'comp-grid');
      // 起始分量 -> 该变量；延续分量由起始格 gridColumn span 覆盖，不单独建格
      const startAt = new Map();
      combo.entries.filter((e) => e.slot === s).forEach((e) => startAt.set(e.start, e));
      for (let c = 0; c < 4; c++) {
        if (startAt.has(c)) {
          const e = startAt.get(c);
          const cell = el('div', 'comp-cell filled');
          cell.style.gridColumn = `span ${e.width}`;
          cell.appendChild(el('span', 'comp-var', e.variable));
          cell.appendChild(el('span', 'comp-sub', `w${e.width} · c${e.components.join(',')}`));
          grid.appendChild(cell);
          c += e.width - 1; // 跳过被 span 覆盖的列
        } else {
          const cell = el('div', 'comp-cell empty');
          cell.appendChild(el('span', 'comp-empty', '·'));
          grid.appendChild(cell);
        }
      }
      card.appendChild(grid);
      host.appendChild(card);
    });
  }

  // 统一槽表（全变量、跨变体）
  function renderUnifiedTable() {
    const r = state.result;
    const host = $('#unifiedSlots');
    host.innerHTML = '';
    r.exports.unified.slots.forEach((slot) => {
      const card = el('div', 'slot-card unified');
      const head = el('div', 'slot-head');
      head.appendChild(el('span', 'slot-name', `槽 ${slot.slot}`));
      head.appendChild(el('span', 'interp-badge', slot.interpolation || '空'));
      card.appendChild(head);
      const grid = el('div', 'comp-grid');
      slot.components.forEach((comp, c) => {
        const cell = el('div', 'comp-cell' + (comp ? ' filled' : ' empty'));
        if (comp) {
          cell.appendChild(el('span', 'comp-var', comp.variable + (comp.pin ? ' · 锁' : '')));
          cell.appendChild(el('span', 'comp-sub', `分量 ${c}`));
        } else cell.appendChild(el('span', 'comp-empty', '空闲'));
        grid.appendChild(cell);
      });
      card.appendChild(grid);
      host.appendChild(card);
    });
  }

  // 变量清单
  function renderVaryingList() {
    const r = state.result;
    const host = $('#varyingList');
    host.innerHTML = '';
    r.varyings.forEach((v) => {
      const row = el('div', 'varying-row' + (v.active ? '' : ' inactive'));
      const name = el('div', 'varying-name');
      name.appendChild(el('strong', null, v.name));
      if (v.pin !== null && v.pin !== undefined) {
        name.appendChild(el('span', 'pin-tag', `pin=${v.pin}`));
      }
      if (!v.active) name.appendChild(el('span', 'inactive-tag', '从不活跃'));
      row.appendChild(name);
      const detail = el('div', 'varying-detail');
      if (v.active) {
        detail.textContent = `槽 ${v.slot} · 起始 ${v.start} · 宽 ${v.width} · ${v.interpolation} · 出现于 ${v.activeComboCount} 个变体`;
      } else {
        detail.textContent = `宽 ${v.width} · ${v.interpolation} · 条件在所有合法组合下均不满足`;
      }
      row.appendChild(detail);
      host.appendChild(row);
    });
  }

  // ---------------------------------------------------------------- 导出
  function setupExport() {
    $('#exportUnified').onclick = () => doExport('unified');
    $('#exportVariant').onclick = () => doExport('variant');
    $('#copyUnified').onclick = () => doCopy('unified');
    $('#copyVariant').onclick = () => doCopy('variant');
  }
  function doExport(kind) {
    if (!state.lastExport) return;
    const payload = kind === 'unified' ? state.lastExport.unified : state.lastExport.perVariant;
    const ok = download(
      kind === 'unified' ? 'unified-slot-table.json' : 'per-variant-interface.json',
      JSON.stringify(payload, null, 2));
    flashToast(ok ? '已导出 ' + kind : '当前环境拦截了下载，请改用复制按钮');
  }
  function doCopy(kind) {
    if (!state.lastExport) return;
    const payload = kind === 'unified' ? state.lastExport.unified : state.lastExport.perVariant;
    copyText(JSON.stringify(payload, null, 2)).then((ok) =>
      flashToast(ok ? '已复制到剪贴板' : '复制失败，请手动选择文本'));
  }
  let toastTimer = null;
  function flashToast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
  }

  // ---------------------------------------------------------------- 载入示例 / 文件
  async function loadSample() {
    if (!state.sample) {
      // 优先 fetch 同目录示例；file:// 下失败则用内联兜底
      try {
        const resp = await fetch('samples/material-variant-slots.json');
        if (resp.ok) state.sample = await resp.text();
      } catch (e) { /* fall through */ }
      if (!state.sample) state.sample = JSON.stringify(window.MV_SAMPLE_FALLBACK, null, 2);
    }
    $('#jsonInput').value = state.sample;
    runSolve();
  }

  function setupFileInput() {
    $('#fileInput').addEventListener('change', (ev) => {
      const file = ev.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => { $('#jsonInput').value = String(reader.result); runSolve(); };
      reader.readAsText(file);
    });
  }

  // ---------------------------------------------------------------- 启动
  function start() {
    setupExport();
    setupFileInput();
    $('#loadSample').onclick = loadSample;
    $('#runSolve').onclick = runSolve;
    $('#jsonInput').addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') runSolve();
    });
    // 自动载入示例，让首屏是真实工作状态
    loadSample();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
