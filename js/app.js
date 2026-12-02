/* 工坊循环审计台 —— 界面逻辑（依赖 js/core.js 的 WorkshopCore） */
(function () {
  'use strict';
  const Core = window.WorkshopCore;
  const LS_KEY = 'workshop-auditor-state-v1';

  // 内置样例（与 samples/workshop-cycles.json 同源，便于 file:// 直接打开）
  const EMBEDDED_SAMPLE = {
    materials: ['木料', '木片'], caps: [2, 3], start: [1, 0],
    recipes: [
      { id: 1, need: [0, 0], take: [1, 0], give: [0, 2], coins: -1 },
      { id: 2, need: [0, 0], take: [0, 1], give: [0, 0], coins: 2 },
    ],
  };

  // ---------- 应用状态 ----------
  const state = {
    raw: null,            // 最近一次成功导入的原始 JSON
    model: null,          // 规范化后的模型
    startInv: null,       // 当前（可编辑的）初始库存
    disabled: new Set(),  // 被禁用的配方 id
    lastResult: null,     // 最近一次有效审计结论（超限不覆盖）
    // 单步核对
    manual: { inv: null, cum: 0, snaps: [] },
  };

  const $ = (id) => document.getElementById(id);
  const els = {};
  ['fileInput', 'pasteArea', 'loadSampleBtn', 'parsePasteBtn', 'importAlert', 'configCard',
    'startEditor', 'resetStartBtn', 'recipeToggles', 'warnArea', 'auditBtn', 'auditAlert',
    'resultArea', 'exportCsvBtn', 'copyCsvBtn', 'manualCard', 'manualInv', 'stepRecipeSelect',
    'stepDoBtn', 'stepUndoBtn', 'stepResetBtn', 'stepMsg', 'snapTable', 'toast', 'themeBtn']
    .forEach((id) => { els[id] = $(id); });

  function toast(msg) {
    els.toast.textContent = msg;
    els.toast.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => els.toast.classList.remove('show'), 2600);
  }

  function setAlert(container, msg, kind) {
    if (!msg) { container.innerHTML = ''; return; }
    const div = document.createElement('div');
    div.className = 'alert' + (kind === 'warn' ? ' warn' : '');
    div.textContent = msg;
    container.innerHTML = '';
    container.appendChild(div);
  }

  function fmtCoin(c) {
    const cls = c > 0 ? 'coin-pos' : c < 0 ? 'coin-neg' : 'coin-zero';
    const sign = c > 0 ? '+' : '';
    return `<span class="${cls} mono">${sign}${c}</span>`;
  }
  function fmtInv(inv, model) {
    return model.materials.map((m, i) => `${m} ${inv[i]}/${model.caps[i]}`).join('　');
  }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }

  // ---------- 持久化（仅记住编辑草稿，try/catch 全包） ----------
  function saveDraft() {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({
        raw: state.raw, startInv: state.startInv, disabled: Array.from(state.disabled),
      }));
    } catch (_) { /* 存储不可用时静默降级 */ }
  }
  function loadDraft() {
    try {
      const s = JSON.parse(localStorage.getItem(LS_KEY));
      if (s && s.raw) return s;
    } catch (_) { /* 忽略损坏草稿 */ }
    return null;
  }

  // ---------- 导入与建模 ----------
  function loadData(raw) {
    let checked;
    try {
      checked = Core.validateModel(raw);
    } catch (e) {
      setAlert(els.importAlert, '导入失败：' + e.message);
      return false;
    }
    state.raw = raw;
    state.model = checked.model;
    state.startInv = checked.model.start.slice();
    state.disabled = new Set();
    state.lastResult = null;
    setAlert(els.importAlert, '');
    renderConfig(checked.warnings);
    renderManualReset();
    els.auditBtn.disabled = false;
    els.configCard.hidden = false;
    els.manualCard.hidden = false;
    els.resultArea.innerHTML = '<div class="empty">数据已载入，点击「开始核算」生成结论。</div>';
    els.exportCsvBtn.disabled = true;
    els.copyCsvBtn.disabled = true;
    saveDraft();
    return true;
  }

  function renderConfig(warnings) {
    const m = state.model;
    // 初始库存编辑器
    els.startEditor.innerHTML = m.materials.map((name, i) => `
      <label class="fld">
        <span>${esc(name)}（仓容 ${m.caps[i]}）</span>
        <div class="inv-edit">
          <input type="number" min="0" max="${m.caps[i]}" step="1" value="${state.startInv[i]}" data-i="${i}" class="start-input">
        </div>
      </label>`).join('');
    els.startEditor.querySelectorAll('.start-input').forEach((inp) => {
      inp.addEventListener('change', () => {
        const i = Number(inp.dataset.i);
        const v = Number(inp.value);
        if (!Number.isInteger(v) || v < 0 || v > m.caps[i]) {
          toast('库存需为 0 到仓容之间的整数');
          inp.value = state.startInv[i];
          return;
        }
        state.startInv[i] = v;
        state.lastResult = null; // 改了初始库存，旧结论作废
        renderManualReset();
        saveDraft();
      });
    });

    // 配方启停
    els.recipeToggles.innerHTML = '<div class="tbl-scroll"><table class="recipe-table"><thead><tr>' +
      '<th>启用</th><th>编号</th><th>催化 need</th><th>消耗 take</th><th>产出 give</th><th class="num">币差</th>' +
      '</tr></thead><tbody>' +
      m.recipes.map((r) => {
        const off = state.disabled.has(r.id);
        return `<tr class="recipe-row${off ? ' disabled' : ''}" data-rid="${r.id}">
          <td><input type="checkbox" class="toggle-recipe" data-rid="${r.id}" ${off ? '' : 'checked'}></td>
          <td><span class="recipe-id">${r.id}</span></td>
          <td class="vec">[${r.need.join(',')}]</td>
          <td class="vec">[${r.take.join(',')}]</td>
          <td class="vec">[${r.give.join(',')}]</td>
          <td class="num">${fmtCoin(r.coins)}</td>
        </tr>`;
      }).join('') + '</tbody></table></div>';
    els.recipeToggles.querySelectorAll('.toggle-recipe').forEach((cb) => {
      cb.addEventListener('change', () => {
        const id = Number(cb.dataset.rid);
        if (cb.checked) state.disabled.delete(id);
        else state.disabled.add(id);
        state.lastResult = null;
        cb.closest('tr').classList.toggle('disabled', !cb.checked);
        renderManualReset();
        saveDraft();
      });
    });

    // 校验告警（永不触发的配方）
    if (warnings && warnings.length) {
      const lines = warnings.map((w) => {
        const why = w.reason === 'catalyst' ? '催化门槛高于仓容' : '消耗量高于仓容';
        return `配方 ${w.recipeId}（${esc(w.material)}）：${why}，永远无法执行`;
      });
      els.warnArea.innerHTML = `<div class="alert warn" style="margin-top:12px">${lines.map(esc).join('<br>')}</div>`;
    } else {
      els.warnArea.innerHTML = '';
    }
  }

  // ---------- 审计 ----------
  function effectiveModel() {
    // 用当前可编辑初始库存覆盖模型副本
    const base = state.model;
    return {
      materials: base.materials, caps: base.caps,
      start: state.startInv.slice(),
      recipes: base.recipes,
    };
  }

  function runAudit() {
    setAlert(els.auditAlert, '');
    const model = effectiveModel();
    let result;
    try {
      result = Core.analyze(model, state.disabled);
    } catch (e) {
      // 超限/安全上限：明确提示，且不覆盖上次有效方案
      const label = {
        STATE_LIMIT: '可达库存种类',
        TRANSITION_LIMIT: '可达转移条数',
        RELAX_CAP: '松弛迭代',
      }[e.code] || '核算';
      setAlert(els.auditAlert, `${label}超出安全上限，已中止且未生成结论${e.states ? `（已枚举 ${e.states} 种库存 / ${e.transitions} 条转移）` : ''}。上次有效方案仍保留在下方。`);
      toast('已中止：' + label + '超限，上次方案未被覆盖');
      return;
    }
    state.lastResult = result;
    els.exportCsvBtn.disabled = false;
    els.copyCsvBtn.disabled = false;
    renderResult(result, model);
    saveDraft();
  }

  function seqChips(seq, cls) {
    if (!seq.length) return '<span class="muted">（空）</span>';
    return '<div class="seq-chips">' + seq.map((id) => `<span class="chip ${cls}">#${id}</span>`).join('') + '</div>';
  }

  function renderResult(res, model) {
    const st = res.stats;
    const statGrid = `
      <div class="stat-grid">
        <div class="stat"><div class="k">可达库存</div><div class="v">${st.states}</div></div>
        <div class="stat"><div class="k">可达转移</div><div class="v">${st.transitions}</div></div>
        <div class="stat"><div class="k">松弛次数</div><div class="v">${st.relaxations}</div></div>
        <div class="stat"><div class="k">核算用时</div><div class="v">${Math.round(st.elapsedMs)} ms</div></div>
      </div>`;

    if (res.kind === 'infinite') {
      const e = res.entry, c = res.cycle;
      els.resultArea.innerHTML = `
        <div class="verdict infinite">
          <h2><span class="pill jade">可无限领币</span></h2>
          <div class="muted" style="margin:6px 0">存在从初始库存可达、且回到同一库存的正净币循环，可无限重复。</div>
          <div style="margin-top:8px"><b>进场步骤</b>（${e.recipes.length} 步，累计 ${fmtCoin(e.coins)}，到达 ${esc(fmtInv(e.endInv, model))}）</div>
          ${seqChips(e.recipes, 'entry')}
          <div style="margin-top:12px"><b>一轮循环</b>（${c.length} 步，净币差 <span class="coin-pos mono">+${c.coinSum}</span>）</div>
          ${seqChips(c.recipes, 'cycle')}
          <div class="muted" style="margin-top:8px">循环起点=终点库存：${esc(fmtInv(c.startInv, model))}</div>
        </div>
        ${statGrid}
        ${snapshotBlock('进场逐步快照', e.snaps, model)}
        ${snapshotBlock('一轮循环逐步快照', c.snaps, model)}`;
    } else {
      els.resultArea.innerHTML = `
        <div class="verdict finite">
          <h2><span class="pill brass">有限方案（可随时停手）</span></h2>
          <div style="display:flex; gap:26px; flex-wrap:wrap; margin-top:10px; align-items:baseline">
            <div><span class="muted">最大净得币 </span><span class="big-num ${res.coins > 0 ? 'coin-pos' : ''}">${res.coins}</span></div>
            <div><span class="muted">步数 </span><span class="big-num">${res.steps}</span></div>
          </div>
          <div style="margin-top:10px"><b>配方编号序列</b>（同分先比步数少，再比编号字典序）</div>
          ${seqChips(res.recipes, 'entry')}
          <div class="muted" style="margin-top:8px">终点库存：${esc(fmtInv(res.endInv, model))}${res.steps === 0 ? '；所有可做配方都不增收，空方案（原地不动）即最优。' : ''}</div>
        </div>
        ${statGrid}
        ${snapshotBlock('最优方案逐步快照', res.snaps, model)}`;
    }
  }

  function snapshotBlock(title, snaps, model) {
    const rows = snaps.map((s) => `<tr>
      <td class="num">${s.step}</td>
      <td>${s.recipe === null ? '<span class="muted">起始</span>' : `<span class="recipe-id">${s.recipe}</span>`}</td>
      <td class="inv-cell">${esc(fmtInv(s.inv, model))}</td>
      <td class="num">${s.recipe === null ? '—' : fmtCoin(s.coinDelta)}</td>
      <td class="num">${fmtCoin(s.cum)}</td>
    </tr>`).join('');
    return `<h3 style="margin-top:16px">${esc(title)}</h3>
      <div class="tbl-scroll"><table class="snap-table">
        <thead><tr><th>步</th><th>配方</th><th>执行后库存</th><th class="num">本步币差</th><th class="num">累计币</th></tr></thead>
        <tbody>${rows}</tbody></table></div>`;
  }

  // ---------- 单步核对 ----------
  function renderManualReset() {
    state.manual = { inv: state.startInv.slice(), cum: 0, snaps: [] };
    renderManual();
  }

  function renderManual() {
    const model = effectiveModel();
    const mn = state.manual;
    els.manualInv.innerHTML = '当前库存：<b>' + esc(fmtInv(mn.inv, model)) + '</b>　累计币：<b class="mono">' + mn.cum + '</b>';

    // 配方下拉：标注当前是否可做及原因
    els.stepRecipeSelect.innerHTML = model.recipes.map((r) => {
      const t = Core.tryRecipe(model, mn.inv, r.id);
      const off = state.disabled.has(r.id);
      const label = off ? `（已禁用）#${r.id}` : t.ok ? `#${r.id}（可做，${t.coins >= 0 ? '+' : ''}${t.coins} 币）`
        : `#${r.id}（不可做：${reasonText(t)}）`;
      return `<option value="${r.id}" ${off || !t.ok ? 'disabled' : ''}>${esc(label)}</option>`;
    }).join('');

    els.snapTable.querySelector('tbody').innerHTML = mn.snaps.length
      ? mn.snaps.map((s, idx) => `<tr class="${idx === mn.snaps.length - 1 ? 'current' : ''}">
          <td class="num">${s.step}</td>
          <td><span class="recipe-id">${s.recipe}</span></td>
          <td class="inv-cell">${esc(fmtInv(s.inv, model))}</td>
          <td class="num">${fmtCoin(s.coinDelta)}</td>
          <td class="num">${fmtCoin(s.cum)}</td></tr>`).join('')
      : '<tr><td colspan="5" class="empty">尚未执行任何步骤</td></tr>';
    els.stepUndoBtn.disabled = mn.snaps.length === 0;
  }

  function reasonText(t) {
    return { catalyst: '催化门槛不足', material: '材料不足', capacity: '执行后超仓', unknown: '配方不存在' }[t.reason] || '不可做';
  }

  function doStep() {
    const model = effectiveModel();
    const id = Number(els.stepRecipeSelect.value);
    if (!id) { toast('请选择一条可做的配方'); return; }
    const t = Core.tryRecipe(model, state.manual.inv, id);
    if (!t.ok) {
      els.stepMsg.innerHTML = `<span class="badge-block">✕ 配方 #${id} 不能执行：${esc(t.detail)}</span>`;
      return;
    }
    const fromInv = state.manual.inv.slice();
    state.manual.inv = t.next;
    state.manual.cum += t.coins;
    state.manual.snaps.push({
      step: state.manual.snaps.length + 1, recipe: id, fromInv,
      inv: t.next.slice(), coinDelta: t.coins, cum: state.manual.cum,
    });
    els.stepMsg.innerHTML = `<span class="badge-ok">✓ 配方 #${id} 执行成功，本步 ${t.coins >= 0 ? '+' : ''}${t.coins} 币（币差不挡执行）</span>`;
    renderManual();
  }

  function undoStep() {
    const model = effectiveModel();
    const last = state.manual.snaps.pop();
    if (!last) return;
    state.manual.inv = last.fromInv.slice();
    state.manual.cum -= last.coinDelta;
    els.stepMsg.innerHTML = `<span class="muted">已撤销配方 #${last.recipe}</span>`;
    renderManual();
    void model;
  }

  // ---------- 导出 CSV（含逐步库存与累计币） ----------
  function buildCsv() {
    const model = effectiveModel();
    const res = state.lastResult;
    if (!res) return null;
    const header = ['阶段', '步', '配方编号', ...model.materials.map((m) => `库存:${m}`),
      ...model.materials.map((m) => `仓容:${m}`), '本步币差', '累计币'];
    const rows = [header];
    const push = (phase, s) => {
      rows.push([phase, s.step, s.recipe === null ? '' : s.recipe,
        ...s.inv, ...model.caps, s.recipe === null ? '' : s.coinDelta, s.cum]);
    };
    if (res.kind === 'infinite') {
      res.entry.snaps.forEach((s) => push('进场', s));
      res.cycle.snaps.slice(1).forEach((s) => push('循环', s));
    } else {
      res.snaps.forEach((s) => push('方案', s));
    }
    return rows.map((r) => r.map((x) => {
      const str = String(x);
      return /[",\n]/.test(str) ? '"' + str.replace(/"/g, '""') + '"' : str;
    }).join(',')).join('\n');
  }

  function exportCsv() {
    const csv = buildCsv();
    if (!csv) { toast('暂无可导出的结论'); return; }
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'workshop-audit.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('CSV 账单已导出');
  }

  function copyCsv() {
    const csv = buildCsv();
    if (!csv) { toast('暂无可复制的结论'); return; }
    const fallback = () => {
      const ta = document.createElement('textarea');
      ta.value = csv;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); toast('账单已复制（兼容模式）'); }
      catch (_) { toast('复制失败，请手动选择文本'); }
      ta.remove();
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(csv).then(() => toast('账单已复制到剪贴板'), fallback);
    } else fallback();
  }

  // ---------- 主题 ----------
  function initTheme() {
    let theme = null;
    try { theme = localStorage.getItem('workshop-theme'); } catch (_) {}
    if (theme) document.documentElement.setAttribute('data-theme', theme);
    els.themeBtn.addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-theme');
      const next = cur === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      try { localStorage.setItem('workshop-theme', next); } catch (_) {}
    });
  }

  // ---------- 事件绑定 ----------
  els.fileInput.addEventListener('change', (ev) => {
    const file = ev.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const raw = JSON.parse(reader.result);
        if (loadData(raw)) toast('文件导入成功');
      } catch (_) {
        setAlert(els.importAlert, '导入失败：文件不是合法 JSON');
      }
    };
    reader.onerror = () => setAlert(els.importAlert, '导入失败：无法读取文件');
    reader.readText(file);
  });
  els.loadSampleBtn.addEventListener('click', () => {
    els.pasteArea.value = JSON.stringify(EMBEDDED_SAMPLE);
    if (loadData(EMBEDDED_SAMPLE)) toast('已载入内置样例');
  });
  els.parsePasteBtn.addEventListener('click', () => {
    try {
      const raw = JSON.parse(els.pasteArea.value);
      if (loadData(raw)) toast('粘贴内容解析成功');
    } catch (_) {
      setAlert(els.importAlert, '解析失败：粘贴内容不是合法 JSON');
    }
  });
  els.resetStartBtn.addEventListener('click', () => {
    state.startInv = state.model.start.slice();
    state.lastResult = null;
    renderConfig([]);
    renderManualReset();
    saveDraft();
    toast('初始库存已恢复为导入值');
  });
  els.auditBtn.addEventListener('click', runAudit);
  els.exportCsvBtn.addEventListener('click', exportCsv);
  els.copyCsvBtn.addEventListener('click', copyCsv);
  els.stepDoBtn.addEventListener('click', doStep);
  els.stepUndoBtn.addEventListener('click', undoStep);
  els.stepResetBtn.addEventListener('click', () => { renderManualReset(); els.stepMsg.innerHTML = ''; toast('已回到初始库存'); });

  // ---------- 启动：恢复草稿，否则载入样例 ----------
  initTheme();
  window.__appState = state; // 便于端到端测试检查内部状态（不影响正常使用）
  const draft = loadDraft();
  if (draft && draft.raw) {
    try {
      const checked = Core.validateModel(draft.raw);
      state.raw = draft.raw;
      state.model = checked.model;
      state.startInv = (Array.isArray(draft.startInv) &&
        draft.startInv.length === checked.model.materials.length &&
        draft.startInv.every((v, i) => Number.isInteger(v) && v >= 0 && v <= checked.model.caps[i]))
        ? draft.startInv.slice() : checked.model.start.slice();
      state.disabled = new Set(Array.isArray(draft.disabled)
        ? draft.disabled.filter((id) => checked.model.recipes.some((r) => r.id === id)) : []);
      state.lastResult = null;
      setAlert(els.importAlert, '');
      renderConfig(checked.warnings);
      renderManualReset();
      els.auditBtn.disabled = false;
      els.configCard.hidden = false;
      els.manualCard.hidden = false;
      els.resultArea.innerHTML = '<div class="empty">已恢复上次草稿，点击「开始核算」生成结论。</div>';
      toast('已恢复上次编辑草稿');
    } catch (_) {
      loadData(EMBEDDED_SAMPLE);
    }
  } else {
    loadData(EMBEDDED_SAMPLE);
  }
})();
