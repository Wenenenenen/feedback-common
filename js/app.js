/* Impulse Islands — UI controller.
 *
 * Holds one session (see js/session.js), drives every panel from a single
 * render pass, and keeps the DOM writes proportional to what changed: the
 * tables are rebuilt only when the displayed step changes or an edit lands,
 * and number formatting is shared so every panel reads the same way.
 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const COMP = ['vx', 'vy', 'ω'];

  const dom = {
    banner: $('banner'),
    projectLabel: $('projectLabel'),
    projectMeta: $('projectMeta'),
    stepCount: $('stepCount'),
    stepInput: $('stepInput'),
    stepMax: $('stepMax'),
    scrubber: $('scrubber'),
    stepStrip: $('stepStrip'),
    stepTitle: $('stepTitle'),
    stepSub: $('stepSub'),
    solveStatus: $('solveStatus'),
    bodyList: $('bodyList'),
    bodyCount: $('bodyCount'),
    diagnostics: $('diagnostics'),
    deltaTable: $('deltaTable').querySelector('tbody'),
    deltaCount: $('deltaCount'),
    velocityTable: $('velocityTable').querySelector('tbody'),
    impulseTable: $('impulseTable').querySelector('tbody'),
    rowTable: $('rowTable').querySelector('tbody'),
    rowCount: $('rowCount'),
    issues: $('issues'),
    issueCount: $('issueCount'),
    toast: $('toast'),
    fileInput: $('fileInput'),
    dropOverlay: $('dropOverlay'),
  };

  let session = null;
  let validation = { errors: [], warnings: [] };
  let currentStep = 0;
  let selectedBody = null;
  let stressInfo = null;

  // ------------------------------------------------------------- formatting

  const MINUS = '−'; // U+2212, so minus signs line up with digits
  function fmt(v, digits) {
    if (v === null || v === undefined || Number.isNaN(v)) return '—';
    if (!Number.isFinite(v)) return v > 0 ? '∞' : '−∞';
    if (v === 0) return '0';
    const d = digits === undefined ? 4 : digits;
    const a = Math.abs(v);
    let s;
    if (a < 1e-3 || a >= 1e6) {
      s = v.toExponential(2);
      s = s.replace(/e([+-])0*(\d+)/, (m, sign, exp) => `e${sign === '-' ? MINUS : ''}${exp}`);
      return s.replace('-', MINUS);
    }
    s = v.toFixed(d);
    // Trim trailing zeros, but keep one decimal so "1.0" never becomes "1.".
    if (s.includes('.')) s = s.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '.0');
    if (s === '-0' || s === '-0.0') s = '0';
    return s.replace('-', MINUS);
  }

  function fmtShort(v) { return fmt(v, 3); }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  let toastTimer = null;
  function toast(message, bad) {
    dom.toast.textContent = message;
    dom.toast.classList.toggle('bad', !!bad);
    dom.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { dom.toast.hidden = true; }, 3200);
  }

  // --------------------------------------------------------------- booting

  function loadProject(raw, label, sourceName) {
    if (raw && typeof raw === 'object' && raw.format === 'impulse-islands/replay') {
      // A replay is an output, not an input: say so instead of listing its
      // missing bodies/steps as validation errors.
      toast('这是逐拍求解记录，不能作为工程导入。请导入「导出工程」生成的 JSON', true);
      if (!session) showBanner('这份 JSON 是逐拍求解记录（format: impulse-islands/replay），不是工程文件。');
      return false;
    }
    const norm = Model.normalizeProject(raw);
    if (!norm.ok) {
      // Bad input must not clobber the current project: report every located
      // error in the validation panel and leave the session untouched.
      validation = { errors: norm.errors, warnings: norm.warnings };
      renderIssues();
      const first = norm.errors[0];
      showBanner(`导入失败：${norm.errors.length} 处错误，当前工程保持不变。${first ? describeIssue(first) : ''}`);
      toast(`导入失败 · ${locate(first)}`, true);
      return false;
    }
    validation = { errors: norm.errors, warnings: norm.warnings };
    session = Session.createSession(norm.project);
    session.state.label = label || '未命名工程';
    session.state.sourceName = sourceName || null;
    dom.projectLabel.value = session.state.label;
    currentStep = 0;
    selectedBody = null;
    stressInfo = null;
    hideBanner();
    renderAll();
    return true;
  }

  function loadStress() {
    const t0 = performance.now();
    const result = Stress.run(Session, Sim, Model);
    const wall = performance.now() - t0;
    if (!result.ok) {
      showBanner(`整链挤压测试项目生成失败：${result.errors.length} 处错误`);
      return;
    }
    session = result.session;
    session.state.label = `整链挤压 · ${result.bodyCount}体/${result.stepCount}拍/${result.rowCount}行`;
    session.state.sourceName = 'stress';
    validation = { errors: [], warnings: [] };
    currentStep = 0;
    selectedBody = null;
    hideBanner();
    dom.projectLabel.value = session.state.label;
    stressInfo = {
      wall,
      totalMs: result.totalMs,
      normalizeMs: result.normalizeMs,
      steps: result.stepCount,
      bodies: result.bodyCount,
      rows: result.rowCount,
      worstConstraint: result.worstConstraint,
      worstStationarity: result.worstStationarity,
      worstComplementarity: result.worstComplementarity,
      maxIter: result.maxIter,
      avgIter: result.avgIter,
      nonOk: result.nonOkSteps,
    };
    renderAll();
    const under = result.totalMs <= 8000;
    toast(`整链 ${result.bodyCount}体 × ${result.rowCount}行 × ${result.stepCount}拍：求解 ${Math.round(result.totalMs)} ms ${under ? '✓ ≤ 8s' : '✗ 超过 8s'}`, !under);
  }

  // ------------------------------------------------------------- rendering

  function renderAll() {
    renderMeta();
    if (!session) {
      renderEmptyMain();
      renderIssues();
      renderBodies();
      renderDiagnostics(null);
      return;
    }
    const n = session.state.project.steps.length;
    const chain = session.solveThrough(currentStep);
    const item = chain[currentStep] || null;
    renderMeta();
    renderTimeline(n, chain);
    renderBodies(item);
    renderStepHead(item, n);
    renderDeltaTable(item);
    renderVelocityTable(item);
    renderImpulseTable(item);
    renderRowTable(item);
    renderDiagnostics(item);
    renderIssues();
  }

  function renderMeta() {
    if (!session) {
      dom.projectMeta.textContent = '—';
      dom.stepCount.textContent = '0 拍';
      return;
    }
    const p = session.state.project;
    const rows = p.steps.reduce((a, s) => a + s.rows.length, 0);
    dom.projectMeta.textContent = `${p.bodies.length} 体 · ${p.steps.length} 拍 · ${rows} 行`;
    dom.stepCount.textContent = `${p.steps.length} 拍`;
    dom.bodyCount.textContent = `${p.bodies.length}`;
  }

  function renderTimeline(n, chain) {
    const max = Math.max(0, n - 1);
    dom.stepInput.max = String(max);
    dom.stepInput.value = String(currentStep);
    dom.stepMax.textContent = String(max);
    dom.scrubber.max = String(max);
    dom.scrubber.value = String(currentStep);

    // chips: rebuild only when the count changed
    const strip = dom.stepStrip;
    if (strip.childElementCount !== n) {
      strip.textContent = '';
      for (let i = 0; i < n; i++) {
        const chip = el('button', 'step-chip', String(i));
        chip.type = 'button';
        chip.dataset.step = String(i);
        chip.setAttribute('role', 'listitem');
        chip.addEventListener('click', () => goTo(i));
        strip.appendChild(chip);
      }
    }
    const chips = strip.children;
    for (let i = 0; i < n; i++) {
      const chip = chips[i];
      chip.classList.toggle('current', i === currentStep);
      const hasRows = session.state.project.steps[i].rows.length > 0;
      chip.classList.toggle('has-rows', hasRows);
    }
    const active = chips[currentStep];
    if (active && active.scrollIntoView) {
      const r = active.getBoundingClientRect();
      const sr = strip.getBoundingClientRect();
      if (r.top < sr.top || r.bottom > sr.bottom) active.scrollIntoView({ block: 'nearest' });
    }

    $('btnFirst').disabled = currentStep <= 0;
    $('btnPrev').disabled = currentStep <= 0;
    $('btnNext').disabled = currentStep >= max;
    $('btnLast').disabled = currentStep >= max;
    $('btnUndo').disabled = !session.canUndo();
    $('btnRedo').disabled = !session.canRedo();
  }

  function renderStepHead(item, n) {
    if (!item) {
      const empty = !session || session.state.project.steps.length === 0;
      dom.stepTitle.textContent = empty ? '空时间轴' : '尚未求解';
      dom.stepSub.textContent = empty
        ? '这个工程没有 steps：导入带拍的数据，或点「整链挤压测试」生成一个'
        : '把拍输入框或滑动条移到有效范围';
      dom.solveStatus.hidden = true;
      return;
    }
    dom.stepTitle.textContent = `第 ${item.step} 拍`;
    const r = item.result;
    const parts = [`${session.state.project.steps[item.step].rows.length} 条约束`];
    parts.push(`${r.iterations} 次迭代`);
    dom.stepSub.textContent = parts.join(' · ');

    const worst = Math.max(
      r.residuals.constraint,
      r.residuals.stationarity,
      r.residuals.complementarity
    );
    dom.solveStatus.hidden = false;
    if (r.status !== 'ok') {
      dom.solveStatus.className = 'status-pill bad';
      dom.solveStatus.textContent = `求解未收敛 · ${r.status}`;
    } else if (worst > 1e-6) {
      dom.solveStatus.className = 'status-pill warn';
      dom.solveStatus.textContent = `残差 ${fmt(worst)}`;
    } else {
      dom.solveStatus.className = 'status-pill';
      dom.solveStatus.textContent = `残差 ≤ 1e−6`;
    }
  }

  function renderEmptyMain() {
    dom.stepTitle.textContent = '尚未载入工程';
    dom.stepSub.textContent = '导入 samples/impulse-islands.json，点击「整链挤压测试」，或把 JSON 文件拖进窗口';
    dom.solveStatus.hidden = true;
    for (const tbody of [dom.deltaTable, dom.velocityTable, dom.impulseTable, dom.rowTable]) tbody.textContent = '';
    dom.deltaCount.textContent = '0 项';
    dom.rowCount.textContent = '0 行';
    dom.stepTitle.textContent = '尚未载入工程';
  }

  function renderBodies(item) {
    const list = dom.bodyList;
    list.textContent = '';
    if (!session) return;
    const p = session.state.project;
    const idx = session.state.index;
    for (let i = 0; i < p.bodies.length; i++) {
      const b = p.bodies[i];
      const row = el('div', 'body-row' + (selectedBody === b.id ? ' selected' : ''));
      row.dataset.body = b.id;
      row.tabIndex = 0;
      row.setAttribute('role', 'button');
      const left = el('div');
      left.appendChild(el('div', 'body-name', b.id));
      const spec = el('div', 'body-spec', `m ${fmtShort(b.mass)} · I ${fmtShort(b.inertia)}`);
      left.appendChild(spec);
      row.appendChild(left);
      if (b.locked.length) {
        row.appendChild(el('span', 'body-lock', '锁定 ' + b.locked.map(c => COMP[c]).join('/')));
      }
      const pick = () => {
        selectedBody = selectedBody === b.id ? null : b.id;
        renderBodies(item);
        renderDeltaTable(item);
      };
      row.addEventListener('click', pick);
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); }
      });
      list.appendChild(row);
    }
  }

  function bodyIds() {
    return session ? session.state.project.bodies.map(b => b.id) : [];
  }

  function renderDeltaTable(item) {
    const tbody = dom.deltaTable;
    tbody.textContent = '';
    if (!session || !item) { dom.deltaCount.textContent = '0 项'; return; }
    const step = session.state.project.steps[item.step];
    const all = bodyIds();
    const ids = all.filter(id => step.delta[id] && step.delta[id].some(v => v !== 0));
    if (selectedBody && !ids.includes(selectedBody)) ids.push(selectedBody);
    const sorted = ids.sort((a, b) => {
      if (a === selectedBody) return -1;
      if (b === selectedBody) return 1;
      return all.indexOf(a) - all.indexOf(b);
    });
    dom.deltaCount.textContent = `${Object.keys(step.delta).length} 项`;

    for (const id of sorted) {
      const body = session.state.index.bodies[session.state.index.index.get(id)];
      const tr = document.createElement('tr');
      const nameTd = el('td', 'col-name', id);
      tr.appendChild(nameTd);
      const vals = step.delta[id] || [0, 0, 0];
      for (let c = 0; c < 3; c++) {
        const td = el('td', 'imp-cell');
        const input = document.createElement('input');
        input.type = 'text';
        input.inputMode = 'decimal';
        input.value = fmt(vals[c], 4);
        input.dataset.body = id;
        input.dataset.comp = String(c);
        input.setAttribute('aria-label', `${id} 的 ${COMP[c]} 冲击`);
        if (body.locked.includes(c)) {
          input.disabled = true;
          input.classList.add('locked');
          input.value = '锁定';
          input.title = `${COMP[c]} 已锁定，恒为 0`;
        } else {
          input.addEventListener('change', () => commitImpulse(input, body, c));
          input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
            if (e.key === 'Escape') { input.value = fmt(session.getImpulse(item.step, id, c), 4); input.blur(); }
          });
        }
        td.appendChild(input);
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    if (!sorted.length) {
      const tr = document.createElement('tr');
      const td = el('td', 'muted', '本拍没有冲击');
      td.colSpan = 4;
      td.style.textAlign = 'center';
      tr.appendChild(td);
      tbody.appendChild(tr);
    }
  }

  function commitImpulse(input, body, comp) {
    const raw = input.value
      .trim()
      .replace(/[−–—]/g, '-') // U+2212 / en / em dash from an IME or a paste
      .replace(/[，,]/g, '')
      .replace(/^\+/, '');
    const value = raw === '' ? NaN : Number(raw);
    if (!Number.isFinite(value)) {
      input.classList.add('invalid');
      toast(raw === '' ? '冲击不能为空，按 Esc 取消编辑' : '冲击必须是有限数值', true);
      return;
    }
    input.classList.remove('invalid');
    const res = session.setImpulse(currentStep, body.id, comp, value);
    if (!res.ok) { toast(res.message, true); return; }
    renderAll();
    input.blur();
  }

  function renderVelocityTable(item) {
    const tbody = dom.velocityTable;
    tbody.textContent = '';
    if (!session || !item) return;
    const ids = bodyIds();
    const idx = session.state.index;
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const body = idx.bodies[i];
      const tr = document.createElement('tr');
      tr.appendChild(el('td', 'col-name', id));
      for (let c = 0; c < 3; c++) {
        const td = el('td', 'num-free', body.locked.includes(c) ? '锁定' : fmt(item.freeVelocity[i][c], 4));
        if (body.locked.includes(c)) td.classList.add('dim');
        tr.appendChild(td);
      }
      for (let c = 0; c < 3; c++) {
        const td = el('td', 'num-solved', body.locked.includes(c) ? '锁定' : fmt(item.velocity[i][c], 4));
        if (body.locked.includes(c)) td.classList.add('dim');
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
  }

  function renderImpulseTable(item) {
    const tbody = dom.impulseTable;
    tbody.textContent = '';
    if (!session || !item) return;
    const ids = bodyIds();
    const idx = session.state.index;
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const body = idx.bodies[i];
      const J = item.impulse[i];
      const tr = document.createElement('tr');
      tr.appendChild(el('td', 'col-name', id));
      const cell = (c, v) => {
        if (body.locked.includes(c)) return el('td', 'dim', '锁定');
        return el('td', signClass(v), fmt(v, 4));
      };
      tr.appendChild(cell(0, J[0]));
      tr.appendChild(cell(1, J[1]));
      tr.appendChild(cell(2, J[2]));
      tr.appendChild(el('td', 'muted', fmt(Math.hypot(J[0], J[1]), 4)));
      tbody.appendChild(tr);
    }
  }

  function signClass(v) {
    if (v > 1e-12) return 'num-pos';
    if (v < -1e-12) return 'num-neg';
    return 'zero';
  }

  function rowExpression(def) {
    const parts = [];
    for (const t of def.terms) {
      for (let c = 0; c < 3; c++) {
        const a = t.coef[c];
        if (a === 0) continue;
        const abs = Math.abs(a);
        const mag = Math.abs(abs - 1) < 1e-12 ? '' : fmtShort(abs);
        const sign = a < 0 ? '−' : (parts.length ? '+' : '');
        parts.push(`${sign}${mag}${COMP[c]}(${t.body})`);
      }
    }
    if (!parts.length) parts.push('0');
    parts.push(def.op === 'eq' ? '= 0' : '≥ 0');
    return parts.join(' ');
  }

  function renderRowTable(item) {
    const tbody = dom.rowTable;
    tbody.textContent = '';
    if (!session || !item) { dom.rowCount.textContent = '0 行'; return; }
    const step = session.state.project.steps[item.step];
    dom.rowCount.textContent = `${step.rows.length} 行`;
    if (!item.result.rows.length) {
      const tr = document.createElement('tr');
      const td = el('td', 'muted', '本拍没有约束，速度等于自由速度');
      td.colSpan = 8; td.style.textAlign = 'center';
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }
    for (const crow of item.result.rows) {
      const def = step.rows[crow.rowIndex];
      const tr = document.createElement('tr');
      if (crow.zero) tr.classList.add('row-zero');
      tr.appendChild(el('td', 'col-idx', String(crow.rowIndex)));
      const expr = el('td', 'col-expr', rowExpression(def));
      expr.title = rowExpression(def);
      tr.appendChild(expr);
      tr.appendChild(el('td', 'num-free', fmt(crow.lhsFree, 4)));
      tr.appendChild(el('td', 'num-solved', fmt(crow.lhsSolved, 4)));
      tr.appendChild(el('td', 'muted', '0'));
      tr.appendChild(el('td', signClass(-crow.residual), fmt(crow.residual, 4)));

      const lam = el('td', signClass(crow.multiplier), fmt(crow.multiplier, 4));
      if (crow.op === 'eq') lam.style.fontStyle = 'italic';
      tr.appendChild(lam);

      const statusTd = document.createElement('td');
      if (crow.zero) {
        statusTd.appendChild(el('span', 'pill zero', '恒成立'));
      } else if (crow.op === 'eq') {
        statusTd.appendChild(el('span', 'pill eq', '等式'));
      } else if (crow.active) {
        statusTd.appendChild(el('span', 'pill ok', '顶住'));
      } else if (crow.residual > 1e-9) {
        statusTd.appendChild(el('span', 'pill bad', '违反'));
      } else {
        statusTd.appendChild(el('span', 'pill', '松弛'));
      }
      tr.appendChild(statusTd);
      tbody.appendChild(tr);
    }
  }

  function renderDiagnostics(item) {
    const dl = dom.diagnostics;
    dl.textContent = '';
    const add = (label, value, cls) => {
      dl.appendChild(el('dt', null, label));
      const dd = el('dd', cls || null, value);
      dl.appendChild(dd);
      return dd;
    };
    if (!session) {
      add('状态', '尚未载入');
      return;
    }
    const p = session.state.project;
    add('刚体 / 拍', `${p.bodies.length} / ${p.steps.length}`);
    add('当前拍', `${currentStep}`);
    if (!item) { add('状态', '无结果'); return; }
    const r = item.result;
    add('求解状态', r.status === 'ok' ? '收敛' : r.status,
      r.status === 'ok' ? 'ok' : 'bad');
    add('迭代次数', String(r.iterations));
    add('约束残差', fmt(r.residuals.constraint, 3), residualClass(r.residuals.constraint));
    add('平衡残差', fmt(r.residuals.stationarity, 3), residualClass(r.residuals.stationarity));
    add('互补残差', fmt(r.residuals.complementarity, 3), residualClass(r.residuals.complementarity));
    if (stressInfo) {
      add('整链耗时', `${Math.round(stressInfo.totalMs)} ms`,
        stressInfo.totalMs <= 8000 ? 'ok' : 'bad');
      add('迭代 最多/平均', `${stressInfo.maxIter} / ${stressInfo.avgIter.toFixed(1)}`);
    }
  }

  function residualClass(v) {
    if (!Number.isFinite(v)) return 'bad';
    if (v <= 1e-6) return 'ok';
    if (v <= 1e-3) return 'warn';
    return 'bad';
  }

  // --------------------------------------------------------------- issues

  function locate(issue) {
    if (!issue) return '未知位置';
    const bits = [];
    if (issue.step !== undefined) bits.push(`第 ${issue.step} 拍`);
    if (issue.row !== undefined) bits.push(`#${issue.row}`);
    if (issue.body !== undefined) bits.push(`刚体 ${issue.body}`);
    return bits.length ? bits.join(' ') : issue.path || '';
  }

  function describeIssue(issue) {
    return `${locate(issue)}：${issue.message}`;
  }

  function renderIssues() {
    const host = dom.issues;
    host.textContent = '';
    const errors = validation.errors || [];
    const warnings = validation.warnings || [];
    dom.issueCount.textContent = String(errors.length + warnings.length);
    dom.issueCount.style.color = errors.length ? 'var(--danger)' : (warnings.length ? 'var(--warn)' : '');
    if (!errors.length && !warnings.length) {
      const empty = el('div', 'empty good', '✓ 没有发现问题');
      host.appendChild(empty);
      return;
    }
    const make = (issue, kind) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `issue ${kind}`;
      const where = el('div', 'where');
      where.appendChild(el('span', 'kind', kind === 'error' ? '错误' : '提示'));
      if (issue.step !== undefined) where.appendChild(el('span', null, `拍 ${issue.step}`));
      if (issue.row !== undefined) where.appendChild(el('span', null, `行 ${issue.row}`));
      if (issue.body !== undefined) where.appendChild(el('span', null, `体 ${issue.body}`));
      b.appendChild(where);
      b.appendChild(el('div', 'msg', issue.message));
      if (issue.path) b.appendChild(el('div', 'path', issue.path));
      b.addEventListener('click', () => focusIssue(issue));
      return b;
    };
    for (const e of errors) host.appendChild(make(e, 'error'));
    for (const w of warnings) host.appendChild(make(w, 'warning'));
  }

  function focusIssue(issue) {
    if (issue && issue.step !== undefined && session) goTo(issue.step);
    if (issue && issue.body) {
      selectedBody = issue.body;
      renderBodies(null);
    }
  }

  function showBanner(text) {
    dom.banner.textContent = '';
    dom.banner.appendChild(el('b', null, text));
    dom.banner.hidden = false;
  }
  function hideBanner() {
    dom.banner.hidden = true;
    dom.banner.textContent = '';
  }

  // -------------------------------------------------------------- transport

  function goTo(step) {
    if (!session) return;
    const n = session.state.project.steps.length;
    if (!n) return;
    currentStep = Math.max(0, Math.min(step, n - 1));
    session.setCursor(currentStep);
    renderAll();
  }

  // --------------------------------------------------------------- import

  function readFile(file) {
    if (!file) return;
    if (file.size > 24 * 1024 * 1024) {
      toast('文件超过 24 MB，拒绝导入', true);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      let raw;
      try {
        raw = JSON.parse(String(reader.result));
      } catch (e) {
        // Parse failure keeps the current project untouched: the session is
        // only replaced after validation succeeds, so report and stop.
        showBanner(`无法解析 JSON：${e.message}（当前工程保持不变）`);
        toast('JSON 解析失败，当前工程保持不变', true);
        return;
      }
      const label = file.name.replace(/\.json$/i, '');
      loadProject(raw, label, file.name);
    };
    reader.onerror = () => toast('读取文件失败', true);
    reader.readAsText(file);
  }

  // ------------------------------------------------------------- events

  function bind() {
    $('btnSample').addEventListener('click', () => {
      if (loadProject(window.SAMPLE_PROJECT, '示例 · 两块活动板', 'samples/impulse-islands.json')) {
        toast('已载入示例工程');
      }
    });

    $('btnImport').addEventListener('click', () => dom.fileInput.click());
    dom.fileInput.addEventListener('change', () => {
      readFile(dom.fileInput.files && dom.fileInput.files[0]);
      dom.fileInput.value = '';
    });

    $('btnExportProject').addEventListener('click', () => {
      if (!session) { toast('还没有工程可导出', true); return; }
      const json = Exporter.projectJson(session.state.project);
      Exporter.download(`${safeName(session.state.label)}.project.json`, JSON.stringify(json, null, 2));
    });

    $('btnExportReplay').addEventListener('click', () => {
      if (!session) { toast('还没有工程可导出', true); return; }
      const chain = session.solveAll();
      const json = Exporter.replayJson(session.state.project, chain, { label: session.state.label });
      Exporter.download(`${safeName(session.state.label)}.replay.json`, JSON.stringify(json, null, 2));
      toast(`已导出 ${chain.length} 拍求解记录`);
    });

    $('btnStress').addEventListener('click', () => loadStress());
    $('btnUndo').addEventListener('click', () => {
      if (!session) return;
      const r = session.undo();
      if (!r.ok) { toast(r.message, true); return; }
      renderAll();
    });
    $('btnRedo').addEventListener('click', () => {
      if (!session) return;
      const r = session.redo();
      if (!r.ok) { toast(r.message, true); return; }
      renderAll();
    });

    $('btnFirst').addEventListener('click', () => goTo(0));
    $('btnPrev').addEventListener('click', () => goTo(currentStep - 1));
    $('btnNext').addEventListener('click', () => goTo(currentStep + 1));
    $('btnLast').addEventListener('click', () => goTo(session ? session.state.project.steps.length - 1 : 0));

    dom.stepInput.addEventListener('change', () => {
      const v = parseInt(dom.stepInput.value, 10);
      if (Number.isFinite(v)) goTo(v);
      else dom.stepInput.value = String(currentStep);
    });
    dom.scrubber.addEventListener('input', () => goTo(parseInt(dom.scrubber.value, 10)));

    dom.projectLabel.addEventListener('change', () => {
      if (session) session.state.label = dom.projectLabel.value.trim() || '未命名工程';
    });

    document.addEventListener('keydown', (e) => {
      if (e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); goTo(currentStep - 1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); goTo(currentStep + 1); }
      else if (e.key === 'Home') { e.preventDefault(); goTo(0); }
      else if (e.key === 'End') { e.preventDefault(); goTo(session ? session.state.project.steps.length - 1 : 0); }
      else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (session) { session.undo(); renderAll(); }
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (session) { session.redo(); renderAll(); }
      }
    });

    // drag and drop
    let dragDepth = 0;
    window.addEventListener('dragenter', (e) => {
      if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
      dragDepth++;
      dom.dropOverlay.hidden = false;
    });
    window.addEventListener('dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) dom.dropOverlay.hidden = true;
    });
    window.addEventListener('dragover', (e) => { e.preventDefault(); });
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      dragDepth = 0;
      dom.dropOverlay.hidden = true;
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      readFile(file);
    });
  }

  function safeName(s) {
    return String(s || 'project').replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, '_').slice(0, 80) || 'project';
  }

  // ------------------------------------------------------------------ start

  function start() {
    bind();
    // Boot with the bundled sample so the page is useful immediately. Try the
    // real sample file first (so the sample stays a single source of truth),
    // then fall back to the inline copy, which also covers file:// pages
    // where fetching a sibling file is blocked.
    const inline = window.SAMPLE_PROJECT;
    const bootInline = () => {
      if (inline) loadProject(inline, '示例 · 两块活动板', 'samples/impulse-islands.json');
      else {
        renderAll();
        showBanner('未能自动载入示例工程。请点击「导入」或拖入 JSON 文件。');
      }
    };
    // file:// pages cannot fetch siblings at all, so skip the request there.
    if (location.protocol === 'file:') { bootInline(); return; }
    fetch('samples/impulse-islands.json')
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then(raw => loadProject(raw, '示例 · 两块活动板', 'samples/impulse-islands.json'))
      .catch(bootInline);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();

  // Expose a tiny hook for tests / the console.
  window.__impulse = {
    get session() { return session; },
    loadProject, loadStress, goTo, renderAll,
    get currentStep() { return currentStep; },
    get stressInfo() { return stressInfo; },
    get validation() { return validation; },
  };
})();
