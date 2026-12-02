/*
 * app.js — 牵引绳探勘路线校验台 · 界面交互（无依赖，经典脚本，file:// 也可运行）
 * 求解核心在 js/solver.js（window.TetherSolver）。
 */
(function () {
  'use strict';

  const S = window.TetherSolver;
  const $ = (id) => document.getElementById(id);

  // 与 samples/tether-gates.json 完全一致的内置兜底数据（file:// 下 fetch 被拦时使用）
  const EMBEDDED_SAMPLE = {
    说明: '路段数组下标即编号；路段依次给起点、终点、代价、带符号的扣编号，0表示不穿扣。目标按入绳先后书写，取数组尾作为可消去的一端。',
    nodes: ['入口', '绳柱', '平台', '出口'],
    edges: [
      ['入口', '绳柱', 2, 1],
      ['绳柱', '平台', 2, -1],
      ['平台', '出口', 2, 2],
      ['入口', '出口', 8, 0]
    ],
    start: '入口',
    goal: '出口',
    word: [2]
  };

  const state = {
    data: null,
    model: null,
    sourceName: '',
    wordRows: [],          // [{gate:1..6, face:1|-1}]
    result: null,          // 最近一次有效求解结果（含逐段 trace，名称已固化）
    context: null,         // 该结果对应的查询快照（导出 / 过期提示用）
    dirty: false,          // 结果之后查询条件是否被改动
    step: 0                // 检视器当前段（0 基）
  };

  let toastTimer = null;

  // -------------------------------------------------------------------------
  // 小工具
  // -------------------------------------------------------------------------

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function fmtTok(t) {
    if (t === 0) return '0';
    return t > 0 ? `+${t}` : `−${Math.abs(t)}`; // 显示用 U+2212
  }

  function wordText(tokens) {
    if (!tokens || !tokens.length) return '[]（空绳序）';
    return '[' + tokens.map((t) => (t > 0 ? `+${t}` : `${t}`)).join(', ') + ']';
  }

  function chipHtml(tok, size) {
    const cls = ['chip', size === 'sm' ? 'sm' : '',
      tok === 0 ? 'chip-zero' : (tok > 0 ? 'chip-pos g' + Math.abs(tok) : 'chip-neg g' + Math.abs(tok))]
      .filter(Boolean).join(' ');
    const style = tok !== 0 ? ` style="--gc:var(--g${Math.abs(tok)})"` : '';
    return `<span class="${cls}"${style}>${fmtTok(tok)}</span>`;
  }

  function chipsLine(tokens, size) {
    if (!tokens || !tokens.length) return '<span class="muted small">（空绳序 ε）</span>';
    return tokens.map((t) => chipHtml(t, size)).join('');
  }

  function badgeHtml(tok) {
    if (tok === 0) return '<span class="gate-badge gate-zero">不穿扣 · 0</span>';
    const g = Math.abs(tok);
    const face = tok > 0 ? 'face-pos' : 'face-neg';
    return `<span class="gate-badge g${g} ${face}" style="--gc:var(--g${g})" title="第 ${g} 种扣 · ${tok > 0 ? '正面' : '反面'}">` +
      `${fmtTok(tok)}<span class="gb-label">扣${g}${tok > 0 ? '正' : '反'}</span></span>`;
  }

  function gateName(tok) {
    return `第 ${Math.abs(tok)} 种扣 · ${tok > 0 ? '正面' : '反面'}`;
  }

  function toast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2800);
  }

  function downloadJson(filename, text) {
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
      ta.remove();
      return ok;
    }
  }

  // -------------------------------------------------------------------------
  // 数据加载与错误展示
  // -------------------------------------------------------------------------

  function showDataErrors(errors, sourceName) {
    const box = $('dataErrors');
    box.hidden = false;
    box.innerHTML =
      `<div class="err-title">${sourceName ? `文件「${esc(sourceName)}」` : '数据'}格式校验未通过（${errors.length} 处）；当前数据与上次结果均保留：</div><ul>` +
      errors.slice(0, 60).map((e) => {
        const pos = e.line ? `<span class="err-pos">第 ${e.line} 行第 ${e.col} 列</span> ` : '';
        return `<li><span class="err-path">${esc(e.path)}</span> ${pos}${esc(e.message)}</li>`;
      }).join('') +
      (errors.length > 60 ? `<li>…其余 ${errors.length - 60} 处从略</li>` : '') +
      '</ul>';
    toast('导入失败：格式有误，错误位置见「路线数据」卡片');
  }

  function clearDataErrors() {
    const box = $('dataErrors');
    box.hidden = true;
    box.innerHTML = '';
  }

  function loadDataset(data, sourceName) {
    state.data = data;
    state.model = S.buildModel(data);
    state.sourceName = sourceName;
    state.wordRows = (Array.isArray(data.word) ? data.word : [])
      .map((t) => ({ gate: Math.abs(t), face: t > 0 ? 1 : -1 }));

    const ss = $('startSelect');
    const gs = $('goalSelect');
    ss.innerHTML = data.nodes.map((n, i) => `<option value="${i}">${esc(n)}</option>`).join('');
    gs.innerHTML = data.nodes.map((n, i) => `<option value="${i}">${esc(n)}</option>`).join('');
    ss.value = String(state.model.start);
    gs.value = String(state.model.goal);

    $('edgeFilter').value = '';
    $('filterCount').textContent = '';
    renderWordRows();
    paintWordValidation();
    renderEdgeList();
    renderDataInfo();
    clearDataErrors();

    // 若此前已有结果，新数据集下它只是过期快照，继续保留显示
    state.dirty = !!state.result;
    updateDirtyUI();
  }

  async function importFile(file) {
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) {
      showDataErrors([{ path: 'file', message: `文件过大（${(file.size / 1024 / 1024).toFixed(1)} MB），请确认是路线 JSON（满额数据应远小于 1 MB）` }], file.name);
      return;
    }
    let text;
    try {
      text = await file.text();
    } catch (err) {
      showDataErrors([{ path: 'file', message: `读取文件失败：${err.message}` }], file.name);
      return;
    }
    const parsed = S.parseDatasetText(text);
    if (!parsed.ok) {
      showDataErrors(parsed.errors, file.name);
      return;
    }
    loadDataset(parsed.data, file.name);
    toast(`已导入「${file.name}」：${parsed.data.nodes.length} 个路点、${parsed.data.edges.length} 条路段`);
  }

  function renderDataInfo() {
    const d = state.data;
    const m = state.model;
    const enabled = m.edges.filter((e) => e.enabled).length;
    $('dataInfo').innerHTML = [
      `<span class="info-pill">来源 <strong>${esc(state.sourceName)}</strong></span>`,
      `<span class="info-pill">路点 <strong>${d.nodes.length}</strong>/${S.LIMITS.NODES}</span>`,
      `<span class="info-pill">路段 <strong>${d.edges.length}</strong>/${S.LIMITS.EDGES}</span>`,
      `<span class="info-pill">启用 <strong>${enabled}</strong></span>`
    ].join('');
    $('edgeCountText').textContent = `（${enabled}/${m.edges.length} 启用）`;
  }

  function renderGateLegend() {
    const items = [];
    for (let g = 1; g <= S.LIMITS.GATES; g++) {
      items.push(`<span class="legend-item">${chipHtml(g, 'sm')}<span>扣${g}：实心=正面 +${g}，描边=反面 −${g}</span></span>`);
    }
    items.push(`<span class="legend-item">${chipHtml(0, 'sm')}<span>0 = 不穿扣</span></span>`);
    $('gateLegend').innerHTML = items.join('');
  }

  // -------------------------------------------------------------------------
  // 目标绳序编辑器
  // -------------------------------------------------------------------------

  function collectWord() {
    return state.wordRows.map((r) => r.face * r.gate);
  }

  function renderWordRows() {
    const box = $('wordRows');
    box.innerHTML = state.wordRows.map((r, i) => `
      <div class="word-row" data-i="${i}">
        <span class="word-index" title="第 ${i + 1} 项（入绳顺序）">${i + 1}</span>
        <select class="gate-sel" aria-label="第 ${i + 1} 项绳扣编号">
          ${[1, 2, 3, 4, 5, 6].map((g) => `<option value="${g}"${g === r.gate ? ' selected' : ''}>扣 ${g}</option>`).join('')}
        </select>
        <div class="face-seg" role="group" aria-label="第 ${i + 1} 项正反面">
          <button type="button" class="face-btn${r.face === 1 ? ' active' : ''}" data-face="1"
                  aria-pressed="${r.face === 1}">正面 +${r.gate}</button>
          <button type="button" class="face-btn${r.face === -1 ? ' active' : ''}" data-face="-1"
                  aria-pressed="${r.face === -1}">反面 −${r.gate}</button>
        </div>
        <button type="button" class="row-del" aria-label="删除第 ${i + 1} 项">×</button>
      </div>`).join('');
    $('btnAddWord').disabled = state.wordRows.length >= S.LIMITS.WORD;
    $('wordCount').textContent = `${state.wordRows.length}/${S.LIMITS.WORD}`;
  }

  /** 校验当前编辑内容，渲染错误位置与预览；返回 validateWord 结果 */
  function paintWordValidation() {
    const tokens = collectWord();
    $('wordCount').textContent = `${tokens.length}/${S.LIMITS.WORD}`;
    $('wordPreview').innerHTML = tokens.length
      ? chipsLine(tokens, 'sm')
      : '<span class="muted small">空绳序 ε（目标为约简后无扣的路线，可直接求解）</span>';

    const v = S.validateWord(tokens, S.LIMITS.WORD);
    const bad = new Set();
    for (const er of v.errors) if (er.index >= 0) bad.add(er.index);
    for (const p of v.pairs) { bad.add(p.i); bad.add(p.j); }
    document.querySelectorAll('#wordRows .word-row').forEach((row, i) => {
      row.classList.toggle('row-error', bad.has(i));
    });

    const box = $('wordErrors');
    if (v.ok) {
      box.hidden = true;
      box.innerHTML = '';
    } else {
      box.hidden = false;
      box.innerHTML =
        `<div class="err-title">目标绳序填写有误（${v.errors.length} 处，对应行已标红）：</div><ul>` +
        v.errors.map((er) =>
          `<li>${er.index >= 0 ? `<span class="err-path">第 ${er.index + 1} 项</span> ` : ''}${esc(er.message)}</li>`
        ).join('') + '</ul>';
    }
    return v;
  }

  function parseWordText(text) {
    const t = (text || '').trim();
    if (!t) return { tokens: [] };
    let tokens = null;
    if (t.charAt(0) === '[') {
      try {
        const v = JSON.parse(t);
        if (!Array.isArray(v)) return { error: '方括号内必须是数组，例如 [2, -1, 3]' };
        tokens = v;
      } catch (err) {
        return { error: `数组文本不是合法 JSON：${err.message}` };
      }
    } else {
      tokens = t.split(/[\s,，、;；]+/).filter(Boolean).map((x) => Number(x));
    }
    for (let i = 0; i < tokens.length; i++) {
      const x = tokens[i];
      if (typeof x !== 'number' || !Number.isInteger(x) || x === 0 || Math.abs(x) > S.LIMITS.GATES) {
        return { error: `第 ${i + 1} 项「${String(x)}」不是 ±1..±${S.LIMITS.GATES} 的整数（0 不能作为目标绳符）` };
      }
    }
    return { tokens };
  }

  function applyWordText() {
    const parsed = parseWordText($('wordText').value);
    const box = $('wordErrors');
    if (parsed.error) {
      box.hidden = false;
      box.innerHTML = `<div class="err-title">批量输入无法解析，已保留当前编辑：</div><ul><li>${esc(parsed.error)}</li></ul>`;
      toast('绳序文本解析失败，位置见绳序卡片');
      return;
    }
    if (parsed.tokens.length > S.LIMITS.WORD) {
      box.hidden = false;
      box.innerHTML = `<div class="err-title">目标绳序至多 ${S.LIMITS.WORD} 项，当前 ${parsed.tokens.length} 项，请删减后再应用。</div>`;
      toast('绳序超过 12 项');
      return;
    }
    state.wordRows = parsed.tokens.map((t) => ({ gate: Math.abs(t), face: t > 0 ? 1 : -1 }));
    renderWordRows();
    const v = paintWordValidation();
    markDirty();
    toast(v.ok ? '已应用目标绳序' : '已应用，但绳序未约简：红色标记处需修正后才能求解');
  }

  // -------------------------------------------------------------------------
  // 路段开关列表
  // -------------------------------------------------------------------------

  function renderEdgeList() {
    $('edgeList').innerHTML = state.model.edges.map((e) => {
      const search = `${e.id} ${e.fromName} ${e.toName} ${e.tok} ${e.cost} ${e.tok === 0 ? '不穿扣' : '扣' + Math.abs(e.tok)}`
        .toLowerCase();
      return `<label class="edge-row${e.enabled ? '' : ' is-off'}" data-id="${e.id}" data-search="${esc(search)}">
        <input type="checkbox" class="edge-check"${e.enabled ? ' checked' : ''}
               aria-label="启用路段 #${e.id}：${esc(e.fromName)} 到 ${esc(e.toName)}">
        <span class="e-id">#${e.id}</span>
        <span class="e-names"><span>${esc(e.fromName)}</span><span class="arrow">→</span><span>${esc(e.toName)}</span></span>
        <span class="e-cost" title="代价">${e.cost.toString()}</span>
        ${badgeHtml(e.tok)}
      </label>`;
    }).join('');
  }

  function setAllEdges(on) {
    for (const e of state.model.edges) e.enabled = on;
    document.querySelectorAll('#edgeList .edge-row').forEach((row) => {
      row.classList.toggle('is-off', !on);
      const cb = row.querySelector('.edge-check');
      if (cb) cb.checked = on;
    });
    renderDataInfo();
    markDirty();
  }

  // -------------------------------------------------------------------------
  // 脏状态 / 错误条
  // -------------------------------------------------------------------------

  function markDirty() {
    state.dirty = true;
    updateDirtyUI();
  }

  function updateDirtyUI() {
    $('dirtyHint').hidden = !state.dirty;
    $('staleBanner').hidden = !(state.dirty && state.result);
  }

  function showFormError(msg) {
    const box = $('formError');
    box.hidden = false;
    box.textContent = msg;
  }

  function hideFormError() {
    $('formError').hidden = true;
    $('formError').textContent = '';
  }

  function setLoading(on) {
    const btn = $('btnSolve');
    btn.disabled = on;
    $('solveSpinner').hidden = !on;
    btn.querySelector('.solve-label').textContent = on ? '求解中…' : '求解最优路线';
    const badge = $('statusBadge');
    if (on) {
      badge.className = 'badge badge-loading';
      badge.textContent = '求解中…';
    } else if (state.result) {
      badge.className = 'badge ' + (state.result.status === 'ok' ? 'badge-ok' : 'badge-unsat');
      badge.textContent = state.result.status === 'ok' ? '有解' : '无解';
    } else {
      badge.className = 'badge badge-idle';
      badge.textContent = '待求解';
    }
  }

  // -------------------------------------------------------------------------
  // 求解与结果渲染
  // -------------------------------------------------------------------------

  async function onSolve() {
    const v = paintWordValidation();
    if (!v.ok) {
      $('wordErrors').scrollIntoView({ behavior: 'smooth', block: 'center' });
      toast('目标绳序填写有误，位置已标出；上次有效结果保留');
      return;
    }
    const startIdx = Number($('startSelect').value);
    const goalIdx = Number($('goalSelect').value);
    if (Number.isNaN(startIdx) || Number.isNaN(goalIdx)) {
      showFormError('请先选择起点和终点。');
      return;
    }
    hideFormError();

    const word = collectWord();
    const disabledIds = [];
    state.model.edges.forEach((e) => { if (!e.enabled) disabledIds.push(e.id); });

    setLoading(true);
    await new Promise((r) => setTimeout(r, 40)); // 让加载态先绘制
    let res;
    try {
      res = S.solveGraph(state.model, { startIdx, goalIdx, word, disabledIds });
    } catch (err) {
      console.error(err);
      setLoading(false);
      showFormError(`求解过程中发生错误：${(err && err.message) || err}；上次有效结果已保留。`);
      return;
    }

    state.result = res;
    state.context = {
      sourceName: state.sourceName,
      nodeCount: state.model.names.length,
      edgeCount: state.model.edges.length,
      enabledCount: state.model.edges.filter((e) => e.enabled).length,
      startName: state.model.names[startIdx],
      goalName: state.model.names[goalIdx],
      word: word.slice(),
      disabledIds,
      exportedAt: new Date().toISOString()
    };
    state.dirty = false;
    updateDirtyUI();
    setLoading(false);
    renderResult();

    if (res.status === 'ok') {
      toast(`求解完成：最低代价 ${res.cost}，${res.edgeCount} 段，核心用时 ${res.ms.toFixed(0)} ms`);
    } else {
      toast('求解完成：当前条件下无解（可调整开关或目标后重试）');
    }
    // 无论宽窄屏，都把结果区带到视口（桌面端求解按钮在左栏底部）
    $('resultPanel').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function renderResult() {
    const r = state.result;
    const ctx = state.context;
    $('resultEmpty').hidden = true;
    $('resultPanel').hidden = false;

    const badge = $('resultStatus');
    badge.className = 'badge ' + (r.status === 'ok' ? 'badge-ok' : 'badge-unsat');
    badge.textContent = r.status === 'ok' ? '● 有解 · 最低代价' : '● 无解';
    $('resultTitle').textContent = r.status === 'ok' ? '找到满足绳序的最优路线' : '找不到满足条件的路线';
    $('resultQuery').textContent =
      `${ctx.startName} → ${ctx.goalName} ｜ 目标 ${wordText(ctx.word)} ｜ 启用路段 ${ctx.enabledCount}/${ctx.edgeCount}`;
    $('solveTime').textContent = `核心求解 ${r.ms.toFixed(0)} ms`;

    $('btnExport').disabled = false;
    $('btnCopy').disabled = false;
    $('btnExport2').disabled = false;
    $('btnCopy2').disabled = false;
    $('btnExportUnsat').disabled = false;

    if (r.status === 'ok') {
      $('statCost').textContent = r.cost.toString();
      $('statEdges').textContent = String(r.edgeCount);
      $('statRaw').innerHTML = chipsLine(r.rawWord) +
        `<span class="muted small" style="margin-left:6px">（${r.rawWord.length} 个穿扣符号，0 号边不计）</span>`;
      $('statReduced').innerHTML = chipsLine(r.reducedWord) +
        '<span class="ok-check" style="color:var(--ok);font-size:12.5px;font-weight:800;margin-left:8px">✓ 与目标一致</span>';
      $('resultNote').textContent =
        `路线由 ${r.edgeCount} 个路段组成；发生 ${r.cancellations.length} 次同扣反号消去。` +
        `求解器在 ${r.stats.finalized} 个点对身份事实上完成饱和，核心计算 ${r.ms.toFixed(1)} ms（不含页面渲染）。`;
      $('inspectorCard').hidden = false;
      $('cancelCard').hidden = false;
      $('unsatCard').hidden = true;
      setupInspector(r);
      renderCancelList(r);
    } else {
      $('statCost').textContent = '—';
      $('statEdges').textContent = '—';
      $('statRaw').innerHTML = '<span class="muted">—</span>';
      $('statReduced').innerHTML = '<span class="muted">—</span>';
      $('resultNote').textContent = '求解器已穷尽当前启用路段下的绳序状态组合（算法不设中途绳序长度上限）。';
      $('inspectorCard').hidden = true;
      $('cancelCard').hidden = true;
      $('unsatCard').hidden = false;
      $('unsatReason').textContent =
        `在起点「${ctx.startName}」、终点「${ctx.goalName}」、目标绳序 ${wordText(ctx.word)}、` +
        `${ctx.enabledCount} 条启用路段的条件下，不存在约简结果恰好等于目标的路线。`;
      $('unsatHints').innerHTML = [
        '确认起点、终点选择无误（可尝试交换或更换出口）。',
        '目标绳序里的每种扣（含正 / 反方向）都需要图中存在相应的启用路段才能参与构成。',
        '在「路段开关」中启用更多路段，尤其是连接关键路点、能形成同扣配对的路段。',
        '若刚修改过目标绳序，请确认它已是<b>约简</b>形式（编辑器会标出相邻可消去对）。',
        '注意关闭的路段不会参与求解；可点击「全部启用」后重试。'
      ].map((t) => `<li>${t}</li>`).join('');
    }
    updateDirtyUI();
  }

  // -------------------------------------------------------------------------
  // 逐段检视器
  // -------------------------------------------------------------------------

  function setupInspector(r) {
    state.step = 0;
    const total = r.steps.length;
    $('stepTotal').textContent = String(total);
    const slider = $('stepSlider');
    slider.min = '1';
    slider.max = String(Math.max(1, total));
    slider.value = '1';
    $('stepJump').max = String(Math.max(1, total));
    $('stepJump').value = '1';
    $('edgeJump').value = '';

    $('ropeStrip').innerHTML = r.steps.map((st, i) => {
      const cls = ['rope-bead',
        st.tok === 0 ? 'zero' : (st.tok > 0 ? 'pos' : 'neg'),
        st.action === 'cancel' ? 'is-cancel' : ''].filter(Boolean).join(' ');
      const style = st.tok !== 0 ? ` style="--gc:var(--g${st.gate})"` : '';
      const tokLabel = st.tok === 0 ? '·' : fmtTok(st.tok);
      return `<button type="button" class="${cls}"${style} data-pos="${i}"
        title="第 ${st.pos} 段 · 路段 #${st.edgeId} · ${esc(st.fromName)}→${esc(st.toName)} · ${tokLabel}${st.action === 'cancel' ? ' · 发生消去' : ''}">
        <span class="rb-tok">${tokLabel}</span><span class="rb-pos">${st.pos}</span></button>`;
    }).join('');

    renderStep(0);
  }

  function stackHtml(entries, highlightPos) {
    if (!entries || !entries.length) return '<span class="stack-empty">空绳栈 ε</span>';
    return entries.map((en) =>
      `<span class="stack-entry${en.pos === highlightPos ? ' paired' : ''}">${chipHtml(en.tok, 'sm')}` +
      `<span class="stack-origin">第${en.pos}段 #${en.edgeId}</span></span>`).join('');
  }

  function opHtml(st) {
    if (st.action === 'zero') {
      return `本段是路段 <b class="mono">#${st.edgeId}</b>（${esc(st.fromName)} → ${esc(st.toName)}），` +
        `穿扣标记为 <code>0</code>（不穿扣），绳序不变。`;
    }
    if (st.action === 'push') {
      return `本段穿过 ${badgeHtml(st.tok)}（${gateName(st.tok)}）：在绳尾追加 <b>${fmtTok(st.tok)}</b>，` +
        `栈顶没有同扣反号项，因此 <b>压入绳栈</b>，绳序增长为 ${chipsLine(st.stackAfter.map((x) => x.tok), 'sm')}。`;
    }
    return `本段穿过 ${badgeHtml(st.tok)}（${gateName(st.tok)}）：追加 <b>${fmtTok(st.tok)}</b> 时，` +
      `栈顶恰为 ${chipHtml(st.canceled.tok, 'sm')}（来自<b>第 ${st.canceled.pos} 段 · 路段 #${st.canceled.edgeId}</b>），` +
      `二者是同扣正反对，<b>当场消去</b>。` +
      `<button type="button" class="pair-link-btn" data-jump-pos="${st.canceled.pos - 1}">查看配对段 →</button>`;
  }

  function renderStep(i) {
    const r = state.result;
    if (!r || r.status !== 'ok') return;
    const total = r.steps.length;
    i = Math.max(0, Math.min(total - 1, Math.floor(i) || 0));
    state.step = i;
    const st = r.steps[i];

    $('stepSlider').value = String(i + 1);
    $('stepJump').value = String(i + 1);
    $('stepPrev').disabled = (i === 0);
    $('stepNext').disabled = (i === total - 1);

    const beads = $('ropeStrip').children;
    for (let k = 0; k < beads.length; k++) beads[k].classList.toggle('active', k === i);
    const activeBead = beads[i];
    if (activeBead && typeof activeBead.scrollIntoView === 'function') {
      activeBead.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    }

    const highlightPos = st.canceled ? st.canceled.pos : null;
    $('stepDetail').innerHTML = `
      <div class="step-meta">
        <div class="meta-cell"><span class="meta-k">路线位置</span><span class="meta-v">第 ${st.pos} / ${total} 段</span></div>
        <div class="meta-cell"><span class="meta-k">路段编号（数组下标）</span><span class="meta-v mono">#${st.edgeId}</span></div>
        <div class="meta-cell"><span class="meta-k">走向</span><span class="meta-v">${esc(st.fromName)} → ${esc(st.toName)}</span></div>
        <div class="meta-cell"><span class="meta-k">本段代价</span><span class="meta-v">${st.cost.toString()}</span></div>
        <div class="meta-cell"><span class="meta-k">穿扣情况</span><span class="meta-v">${badgeHtml(st.tok)}</span></div>
      </div>
      <div class="reduction">
        <div class="stack-row">
          <span class="stack-label">本段之前的绳栈<br>（栈尾在最右）</span>
          <div class="stack-beads">${stackHtml(st.stackBefore, st.action === 'cancel' ? st.canceled.pos : null)}</div>
        </div>
        <div class="op-line ${st.action}">${opHtml(st)}</div>
        <div class="stack-row">
          <span class="stack-label">本段之后的绳栈<br>（栈尾在最右）</span>
          <div class="stack-beads">${stackHtml(st.stackAfter, highlightPos)}</div>
        </div>
      </div>`;
  }

  function renderCancelList(r) {
    $('cancelCount').textContent = `共 ${r.cancellations.length} 次 · 点击任意行跳到对应段`;
    const list = $('cancelList');
    if (!r.cancellations.length) {
      list.innerHTML = '<p class="muted small" style="margin:4px 2px">整条路线没有发生相邻同扣反号消去，原始穿扣序列即为最终绳序。</p>';
      return;
    }
    list.innerHTML = r.cancellations.map((c) => {
      const pairedTok = r.steps[c.pairedStep - 1] ? r.steps[c.pairedStep - 1].tok : -c.token;
      return `<button type="button" class="cancel-row" data-jump-pos="${c.atStep - 1}">
        <span class="cr-seq">第 ${c.atStep} 段 · #${c.edgeId}</span>
        <span class="cr-tokens">${chipHtml(c.token, 'sm')}<span class="muted small">消去</span>${chipHtml(pairedTok, 'sm')}</span>
        <span class="cr-pair">配对第 ${c.pairedStep} 段 · #${c.pairedEdgeId}（扣 ${c.gate}）</span>
        <span class="cr-jump">跳看 →</span>
      </button>`;
    }).join('');
  }

  function jumpByEdgeId(raw) {
    const r = state.result;
    if (!r || r.status !== 'ok') return;
    const q = String(raw || '').trim().replace(/^#/, '');
    const id = Number(q);
    if (!Number.isInteger(id)) { toast('请输入整数路段编号（即路段数组下标）'); return; }
    const hits = [];
    r.steps.forEach((s, i) => { if (s.edgeId === id) hits.push(i); });
    if (!hits.length) { toast(`当前路线中没有经过路段 #${id}`); return; }
    renderStep(hits[0]);
    if (hits.length > 1) {
      toast(`路段 #${id} 在路线中出现 ${hits.length} 次（允许重复经过），已跳到第 ${hits[0] + 1} 段；用「下一段」查看其余出现`);
    }
  }

  // -------------------------------------------------------------------------
  // 导出 / 复制
  // -------------------------------------------------------------------------

  function doExport() {
    if (!state.result || !state.context) return;
    const payload = S.buildExportPayload(state.result, state.context);
    const text = S.stringifyExact(payload, 2);
    downloadJson('tether-gate-route-result.json', text);
    toast('已导出 tether-gate-route-result.json：精确代价、路段数与可还原路线');
  }

  async function doCopy() {
    if (!state.result || !state.context) return;
    const text = S.stringifyExact(S.buildExportPayload(state.result, state.context), 2);
    const ok = await copyText(text);
    toast(ok ? '结果 JSON 已复制到剪贴板' : '复制失败，请改用「导出 JSON」下载文件');
  }

  // -------------------------------------------------------------------------
  // 事件绑定与启动
  // -------------------------------------------------------------------------

  function wireEvents() {
    // 导入
    const dz = $('dropZone');
    const fi = $('fileInput');
    $('btnImport').addEventListener('click', (e) => { e.stopPropagation(); fi.click(); });
    dz.addEventListener('click', (e) => { if (!e.target.closest('button')) fi.click(); });
    dz.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fi.click(); }
    });
    fi.addEventListener('change', async () => {
      const f = fi.files && fi.files[0];
      if (f) await importFile(f);
      fi.value = '';
    });
    ['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => {
      e.preventDefault(); dz.classList.add('dragover');
    }));
    ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => {
      e.preventDefault(); dz.classList.remove('dragover');
    }));
    dz.addEventListener('drop', async (e) => {
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) await importFile(f);
    });
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => e.preventDefault());
    $('btnSample').addEventListener('click', () => {
      loadDataset(EMBEDDED_SAMPLE, '内置示例（与 samples/tether-gates.json 同内容）');
      toast('已载入示例：入口 → 出口，目标 [2]');
    });

    // 起终点
    $('startSelect').addEventListener('change', markDirty);
    $('goalSelect').addEventListener('change', markDirty);

    // 绳序编辑
    $('wordRows').addEventListener('click', (e) => {
      const faceBtn = e.target.closest('.face-btn');
      if (faceBtn) {
        const row = faceBtn.closest('.word-row');
        state.wordRows[Number(row.dataset.i)].face = Number(faceBtn.dataset.face);
        renderWordRows();
        paintWordValidation();
        markDirty();
        return;
      }
      const del = e.target.closest('.row-del');
      if (del) {
        const row = del.closest('.word-row');
        state.wordRows.splice(Number(row.dataset.i), 1);
        renderWordRows();
        paintWordValidation();
        markDirty();
      }
    });
    $('wordRows').addEventListener('change', (e) => {
      if (e.target.classList.contains('gate-sel')) {
        const row = e.target.closest('.word-row');
        state.wordRows[Number(row.dataset.i)].gate = Number(e.target.value);
        paintWordValidation();
        markDirty();
      }
    });
    $('btnAddWord').addEventListener('click', () => {
      if (state.wordRows.length >= S.LIMITS.WORD) return;
      state.wordRows.push({ gate: 1, face: 1 });
      renderWordRows();
      paintWordValidation();
      markDirty();
      const rows = $('wordRows').children;
      const last = rows[rows.length - 1];
      if (last) last.querySelector('.gate-sel').focus();
    });
    $('btnApplyWordText').addEventListener('click', applyWordText);
    $('wordText').addEventListener('keydown', (e) => { if (e.key === 'Enter') applyWordText(); });

    // 路段开关
    $('edgeList').addEventListener('change', (e) => {
      if (!e.target.classList.contains('edge-check')) return;
      const row = e.target.closest('.edge-row');
      const id = Number(row.dataset.id);
      state.model.edges[id].enabled = e.target.checked;
      row.classList.toggle('is-off', !e.target.checked);
      renderDataInfo();
      markDirty();
    });
    $('edgeFilter').addEventListener('input', () => {
      const q = $('edgeFilter').value.trim().toLowerCase();
      let shown = 0;
      for (const row of $('edgeList').children) {
        const match = !q || row.dataset.search.includes(q);
        row.classList.toggle('filtered-out', !match);
        if (match) shown++;
      }
      $('filterCount').textContent = q ? `筛选匹配 ${shown}/${state.model.edges.length} 条` : '';
    });
    $('btnAllOn').addEventListener('click', () => setAllEdges(true));
    $('btnAllOff').addEventListener('click', () => setAllEdges(false));

    // 求解 / 导出
    $('btnSolve').addEventListener('click', onSolve);
    $('btnExport').addEventListener('click', doExport);
    $('btnExport2').addEventListener('click', doExport);
    $('btnExportUnsat').addEventListener('click', doExport);
    $('btnCopy').addEventListener('click', doCopy);
    $('btnCopy2').addEventListener('click', doCopy);

    // 检视器导航
    $('stepPrev').addEventListener('click', () => renderStep(state.step - 1));
    $('stepNext').addEventListener('click', () => renderStep(state.step + 1));
    $('stepSlider').addEventListener('input', (e) => renderStep(Number(e.target.value) - 1));
    const jumpByNumber = () => {
      const v = Number($('stepJump').value);
      if (Number.isInteger(v)) renderStep(v - 1);
    };
    $('stepJump').addEventListener('change', jumpByNumber);
    $('stepJump').addEventListener('keydown', (e) => { if (e.key === 'Enter') jumpByNumber(); });
    $('edgeJumpBtn').addEventListener('click', () => jumpByEdgeId($('edgeJump').value));
    $('edgeJump').addEventListener('keydown', (e) => { if (e.key === 'Enter') jumpByEdgeId($('edgeJump').value); });

    // 结果区内的委托跳转（绳珠 / 消去行 / 配对按钮）
    $('resultPanel').addEventListener('click', (e) => {
      const jump = e.target.closest('[data-jump-pos]');
      if (jump) { renderStep(Number(jump.dataset.jumpPos)); return; }
      const bead = e.target.closest('.rope-bead');
      if (bead) renderStep(Number(bead.dataset.pos));
    });

    // 键盘 ←/→ 翻段（不在输入控件中时）
    document.addEventListener('keydown', (e) => {
      if (!state.result || state.result.status !== 'ok') return;
      const tag = (e.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'select' || tag === 'textarea' || e.target.isContentEditable) return;
      if (e.key === 'ArrowLeft') { renderStep(state.step - 1); e.preventDefault(); }
      else if (e.key === 'ArrowRight') { renderStep(state.step + 1); e.preventDefault(); }
    });
  }

  async function boot() {
    wireEvents();
    renderWordRows();
    paintWordValidation();
    renderGateLegend();
    // 优先加载仓库自带样例（静态服务器 / 部署环境）；file:// 下 fetch 通常被拦，回退内置同内容数据
    try {
      const resp = await fetch('samples/tether-gates.json', { cache: 'no-store' });
      if (resp.ok) {
        const text = await resp.text();
        const parsed = S.parseDatasetText(text);
        if (parsed.ok) {
          loadDataset(parsed.data, 'samples/tether-gates.json');
          return;
        }
        console.warn('自带样例校验未通过，改用内置示例', parsed.errors);
      }
    } catch (err) {
      /* file:// 或无服务：使用内置示例 */
    }
    loadDataset(EMBEDDED_SAMPLE, '内置示例（与 samples/tether-gates.json 同内容）');
  }

  document.readyState === 'loading'
    ? document.addEventListener('DOMContentLoaded', boot)
    : boot();
})();
