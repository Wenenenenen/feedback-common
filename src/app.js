/*!
 * pose-corrective-field / src/app.js
 * 校样台界面接线：数据导入、双控制杆 + 四滑杆、半径、标定表/稀疏位移编辑、
 * 秩亏相关样本提示与上次有效结果冻结、顶点分数核对、OBJ/JSON 约分分数导出。
 */
(function () {
  'use strict';

  const PF = window.PoseField;
  const View3D = window.PoseView3D.PoseView3D;
  const $ = (id) => document.getElementById(id);
  const clamp = PF.clampInt;

  const state = {
    doc: null,            // 当前工作文档（可能含导致奇异的编辑）
    sourceName: '',
    cur: [0, 0, 0, 0],
    selectedPose: 0,
    selectedVertex: 0,
    field: null,          // 最近一次对当前 doc 的成功 computeField
    error: null,          // {indices, coefficients, ...}
    lastGood: null,       // {doc, cur, positions} 最近一次有效求解+求值快照
    view: null,
    recomputeRAF: 0,
    fracRAF: 0,
    toastTimer: 0,
    deltaValid: true,
  };

  /* ============================ 工具 ============================ */

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (ch) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
    ));
  }

  function showToast(msg, kind) {
    const t = $('toast');
    t.textContent = msg;
    t.className = 'toast' + (kind === 'error' ? ' error' : kind === 'ok' ? ' ok' : '');
    t.hidden = false;
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
  }

  function setBadge(kind, text) {
    const b = $('solveBadge');
    b.className = 'badge ' + (kind === 'ok' ? 'badge-ok' : kind === 'err' ? 'badge-err' : kind === 'warn' ? 'badge-warn' : '');
    $('solveBadgeText').textContent = text;
  }

  function fmtErr(e) {
    if (!Number.isFinite(e)) return '—';
    if (e === 0) return '0 ✓';
    if (e < 1e-9) return e.toExponential(1) + ' ✓';
    return PF.formatSci(e);
  }

  /** 导出/核对使用的快照：奇异期间使用上次有效快照（冻结结果）。 */
  function activeSnapshot() {
    if (state.error && state.lastGood) {
      return { doc: state.lastGood.doc, cur: state.lastGood.cur.slice(), frozen: true };
    }
    return { doc: state.doc, cur: state.cur.slice(), frozen: false };
  }

  function flattenBase(doc) {
    const p = new Float64Array(doc.vertices.length * 3);
    doc.vertices.forEach((v, i) => { p[i * 3] = v[0]; p[i * 3 + 1] = v[1]; p[i * 3 + 2] = v[2]; });
    return p;
  }

  /* ============================ 载入文档 ============================ */

  function loadDocument(raw, sourceName) {
    let doc;
    try {
      doc = PF.normalizeDocument(raw, sourceName);
    } catch (e) {
      showToast('导入失败：' + e.message, 'error');
      return false;
    }
    state.doc = doc;
    state.sourceName = sourceName;
    state.cur = doc.controls.slice();
    state.selectedPose = Math.min(0, Math.max(0, doc.poses.length - 1));
    state.selectedVertex = 0;
    state.field = null;
    state.error = null;
    state.lastGood = null;
    state.deltaValid = true;

    $('sourceBadge').textContent = sourceName;
    $('sourceBadge').title = sourceName;
    $('alertBar').hidden = true;

    state.view.setBase(doc.vertices, doc.faces);
    state.view.setSelectedVertex(0);
    populateControlSliders();
    syncCurControlsUI();
    syncRadiusUI();
    populatePoseTable();
    populatePoseEditor();
    populateArrowSelect();
    populateVertexSelect();
    updateHeatLegend();
    scheduleRecompute();
    return true;
  }

  async function fetchSample() {
    const url = new URL('samples/pose-correctives.json', document.baseURI).href;
    const resp = await fetch(url, { cache: 'no-store' });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    return await resp.json();
  }

  async function boot() {
    state.view = new View3D($('view'), {
      onPickVertex: (v) => {
        if (v < 0) return;
        state.selectedVertex = v;
        $('vertexSelect').value = String(v);
        state.view.setSelectedVertex(v);
        updateInspector();
      },
    });

    bindStaticControls();
    bindSticks();
    bindTableDelegation();
    bindFileImport();

    try {
      const raw = await fetchSample();
      loadDocument(raw, 'samples/pose-correctives.json');
    } catch (e) {
      if (window.POSE_SAMPLE_FALLBACK) {
        loadDocument(window.POSE_SAMPLE_FALLBACK, '内置副本 samples/pose-correctives.json');
        showToast('未通过 HTTP 读取 samples 文件（' + e.message + '），已载入内置副本；可用「导入 JSON」选择文件', 'warn');
      } else {
        setBadge('err', '样例加载失败');
        showToast('无法读取 samples/pose-correctives.json，请用「导入 JSON」载入', 'error');
      }
    }
  }

  /* ============================ 控制量 UI ============================ */

  function populateControlSliders() {
    const wrap = $('curSliders');
    wrap.innerHTML = '';
    for (let k = 0; k < 4; k++) {
      const row = document.createElement('div');
      row.className = 'slider-row';
      row.innerHTML =
        `<label for="curRange${k}">c${k}</label>` +
        `<input type="range" id="curRange${k}" min="-32" max="32" step="1" value="${state.cur[k]}" aria-label="当前控制量 c${k}">` +
        `<input type="number" id="curNum${k}" class="num-input mono" min="-32" max="32" step="1" value="${state.cur[k]}" aria-label="当前控制量 c${k} 数值">`;
      wrap.appendChild(row);
      const range = row.querySelector(`#curRange${k}`);
      const num = row.querySelector(`#curNum${k}`);
      const paintFill = () => {
        const pct = ((state.cur[k] + 32) / 64) * 100;
        range.style.setProperty('--fill', pct + '%');
      };
      paintFill();
      range.addEventListener('input', () => { setCurrentControl(k, range.value); paintFill(); });
      num.addEventListener('input', () => {
        const v = parseInt(num.value, 10);
        if (Number.isFinite(v)) setCurrentControl(k, v);
      });
      num.addEventListener('blur', () => { num.value = state.cur[k]; });
    }
  }

  function syncCurControlsUI() {
    for (let k = 0; k < 4; k++) {
      const r = $('curRange' + k), n = $('curNum' + k);
      if (r) { r.value = state.cur[k]; r.style.setProperty('--fill', ((state.cur[k] + 32) / 64) * 100 + '%'); }
      if (n && document.activeElement !== n) n.value = state.cur[k];
    }
    for (let p = 0; p < 2; p++) {
      const c0 = state.cur[2 * p], c1 = state.cur[2 * p + 1];
      const track = $('stickTrack' + p);
      const rad = (track.clientWidth || 148) / 2 - 16;
      const ox = (c0 / 32) * rad;
      const oy = (-c1 / 32) * rad; // 上推（c1 增大）对应屏幕向上
      $('knob' + p).style.transform = `translate(${ox.toFixed(1)}px, ${oy.toFixed(1)}px)`;
      $('stickVals' + p).textContent = `(${c0}, ${c1})`;
      const stick = $('stick' + p);
      stick.setAttribute('aria-valuenow', String(c0));
    }
  }

  function setCurrentControl(k, value) {
    const v = clamp(value, PF.LIMITS.CONTROL_MIN, PF.LIMITS.CONTROL_MAX);
    state.cur[k] = v;
    syncCurControlsUI();
    if (state.field && !state.error) {
      const pos = PF.evaluatePositions(state.doc, state.field.C, state.cur);
      state.lastGood.positions = pos;
      state.lastGood.cur = state.cur.slice();
      state.view.setPositions(pos);
      updateRangeBadge();
      updateInspectorNumeric();
      scheduleFracUpdate();
    } else {
      updateRangeBadge();
    }
  }

  function bindSticks() {
    for (let p = 0; p < 2; p++) {
      const el = $('stick' + p);
      const track = $('stickTrack' + p);
      let dragging = false;

      const apply = (clientX, clientY) => {
        const r = track.getBoundingClientRect();
        const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        const rad = r.width / 2 - 15;
        let dx = clientX - cx, dy = clientY - cy;
        const dist = Math.hypot(dx, dy);
        if (dist > rad) { dx = (dx / dist) * rad; dy = (dy / dist) * rad; }
        const x = Math.round((dx / rad) * 32);
        const y = Math.round((-dy / rad) * 32);
        setCurrentControl(2 * p, x);
        setCurrentControl(2 * p + 1, y);
      };

      el.addEventListener('pointerdown', (e) => {
        dragging = true;
        el.classList.add('is-active');
        el.setPointerCapture(e.pointerId);
        apply(e.clientX, e.clientY);
        e.preventDefault();
      });
      el.addEventListener('pointermove', (e) => { if (dragging) apply(e.clientX, e.clientY); });
      const stop = () => { dragging = false; el.classList.remove('is-active'); };
      el.addEventListener('pointerup', stop);
      el.addEventListener('pointercancel', stop);
      // 键盘微调（方向键）
      el.addEventListener('keydown', (e) => {
        const map = { ArrowLeft: [2 * p, -1], ArrowRight: [2 * p, 1], ArrowUp: [2 * p + 1, 1], ArrowDown: [2 * p + 1, -1] };
        const m = map[e.key];
        if (!m) return;
        e.preventDefault();
        setCurrentControl(m[0], state.cur[m[0]] + m[1]);
      });
    }
  }

  /* ============================ 半径 ============================ */

  function syncRadiusUI() {
    $('radiusRange').value = state.doc.radius;
    $('radiusNum').value = state.doc.radius;
    $('radiusRange').style.setProperty('--fill', ((state.doc.radius - 1) / 63) * 100 + '%');
  }

  function setRadius(value) {
    const v = clamp(value, PF.LIMITS.RADIUS_MIN, PF.LIMITS.RADIUS_MAX);
    if (state.doc.radius === v) { syncRadiusUI(); return; }
    state.doc.radius = v;
    syncRadiusUI();
    scheduleRecompute();
  }

  /* ============================ 标定表 / 位移编辑 ============================ */

  function populatePoseTable() {
    const tbody = $('poseTbody');
    const poses = state.doc.poses;
    $('poseCount').textContent = `${poses.length} / ${PF.LIMITS.MAX_POSES}`;
    tbody.innerHTML = poses.map((p, i) => `
      <tr data-i="${i}" class="${i === state.selectedPose ? 'selected' : ''}">
        <td class="idx mono">${i}</td>
        <td><span class="id-chip" title="姿势编号">${escapeHtml(String(p.id))}</span></td>
        <td><div class="ctrl-inputs">
          ${[0, 1, 2, 3].map((k) => `
            <input class="pose-ctrl-input" type="number" min="-32" max="32" step="1"
                   data-i="${i}" data-k="${k}" value="${p.controls[k]}"
                   aria-label="姿势 ${escapeHtml(String(p.id))} 控制量 c${k}">`).join('')}
        </div></td>
        <td class="mono" data-role="dcnt">${p.delta.length}</td>
        <td class="res-cell mono" data-role="res">计算中…</td>
      </tr>`).join('');
  }

  function syncPoseCtrlInputs() {
    document.querySelectorAll('.pose-ctrl-input').forEach((inp) => {
      const i = +inp.dataset.i, k = +inp.dataset.k;
      const v = state.doc.poses[i].controls[k];
      if (document.activeElement !== inp) inp.value = v;
    });
    $('editorTitle').textContent = state.doc.poses[state.selectedPose]
      ? `编辑姿势 #${state.doc.poses[state.selectedPose].id} 的位移项` : '编辑位移项';
  }

  function markCorrelatedRows(indices) {
    const set = new Set(indices);
    document.querySelectorAll('#poseTbody tr').forEach((tr) => {
      tr.classList.toggle('correlated', set.has(+tr.dataset.i));
    });
  }

  function renderResidualCells(residuals) {
    document.querySelectorAll('#poseTbody tr').forEach((tr) => {
      const i = +tr.dataset.i;
      const cell = tr.querySelector('[data-role="res"]');
      if (!cell) return;
      const r = residuals[i];
      cell.textContent = fmtErr(r);
      cell.className = 'res-cell mono ' + (r <= PF.CALIB_PASS_EPS ? 'res-ok' : r < 1e-4 ? 'res-warn' : 'res-bad');
      cell.title = `该姿势全部顶点分量的最大还原误差：${r}`;
    });
  }

  function populatePoseEditor() {
    const p = state.doc.poses[state.selectedPose];
    const list = $('deltaList');
    if (!p) {
      $('editorTitle').textContent = '暂无标定姿势';
      list.innerHTML = '<div class="delta-empty">没有标定姿势，可点击「＋ 添加姿势」。</div>';
      $('deletePoseBtn').disabled = true;
      $('addDeltaBtn').disabled = true;
      return;
    }
    $('deletePoseBtn').disabled = false;
    $('addDeltaBtn').disabled = false;
    syncPoseCtrlInputs();
    renderDeltaRows();
  }

  function renderDeltaRows() {
    const p = state.doc.poses[state.selectedPose];
    const list = $('deltaList');
    if (!p) { list.innerHTML = ''; return; }
    if (!p.delta.length) {
      list.innerHTML = '<div class="delta-empty">该姿势没有稀疏位移项（联立中按全零目标参与）。</div>';
      return;
    }
    list.innerHTML = p.delta.map((e, di) => `
      <div class="delta-row" data-di="${di}">
        <input type="number" step="1" class="d-v" value="${e[0]}" aria-label="位移项 ${di} 顶点编号" title="顶点编号（0..${state.doc.vertices.length - 1}）">
        <input type="number" step="1" class="d-x" value="${e[1]}" aria-label="位移项 ${di} dx">
        <input type="number" step="1" class="d-y" value="${e[2]}" aria-label="位移项 ${di} dy">
        <input type="number" step="1" class="d-z" value="${e[3]}" aria-label="位移项 ${di} dz">
        <button class="delta-del" type="button" data-del="${di}" aria-label="删除位移项 ${di}">×</button>
      </div>`).join('');
  }

  function bindTableDelegation() {
    const tbody = $('poseTbody');

    tbody.addEventListener('click', (e) => {
      if (e.target.closest('input, button')) return;
      const tr = e.target.closest('tr');
      if (!tr) return;
      selectPose(+tr.dataset.i);
    });

    // 聚焦/编辑某行的控制量输入时，把下方位移编辑器联动到该姿势（点击行内输入也算选中该行）
    tbody.addEventListener('focusin', (e) => {
      const inp = e.target.closest('.pose-ctrl-input');
      if (!inp) return;
      const i = +inp.dataset.i;
      if (state.selectedPose !== i) selectPose(i);
    });

    // 姿势控制量编辑（事件委托，表格重渲染后仍生效）
    tbody.addEventListener('input', (e) => {
      const inp = e.target.closest('.pose-ctrl-input');
      if (!inp) return;
      const i = +inp.dataset.i, k = +inp.dataset.k;
      const v = parseInt(inp.value, 10);
      if (!Number.isFinite(v)) return;
      state.doc.poses[i].controls[k] = clamp(v, -32, 32);
      syncPoseCtrlInputs();
      refreshArrowOptionLabels();
      scheduleRecompute();
    });

    // 位移项编辑
    $('deltaList').addEventListener('input', (e) => {
      const row = e.target.closest('.delta-row');
      if (!row) return;
      const di = +row.dataset.di;
      const p = state.doc.poses[state.selectedPose];
      if (!p || !p.delta[di]) return;
      const cls = ['d-v', 'd-x', 'd-y', 'd-z'];
      const vals = cls.map((c) => {
        const inp = row.querySelector('.' + c);
        return { inp, v: parseInt(inp.value, 10) };
      });
      const [vv, dx, dy, dz] = vals.map((x) => x.v);
      const vertexOk = Number.isInteger(vv) && vv >= 0 && vv < state.doc.vertices.length;
      const compsOk = [dx, dy, dz].every((x) => Number.isInteger(x));
      if (!vertexOk || !compsOk) {
        row.classList.add('invalid');
        state.deltaValid = false;
        return;
      }
      row.classList.remove('invalid');
      state.deltaValid = true;
      p.delta[di] = [vv, dx, dy, dz];
      const cnt = document.querySelector(`#poseTbody tr[data-i="${state.selectedPose}"] [data-role="dcnt"]`);
      if (cnt) cnt.textContent = p.delta.length;
      scheduleRecompute();
    });

    $('deltaList').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-del]');
      if (!btn) return;
      const di = +btn.dataset.del;
      const p = state.doc.poses[state.selectedPose];
      if (!p) return;
      p.delta.splice(di, 1);
      renderDeltaRows();
      populatePoseTable(); // 刷新计数与残差单元格（保留选中态）
      selectPose(state.selectedPose, true);
      scheduleRecompute();
    });

    $('addDeltaBtn').addEventListener('click', () => {
      const p = state.doc.poses[state.selectedPose];
      if (!p) return;
      const used = new Set(p.delta.map((e) => e[0]));
      let v = 0;
      while (used.has(v) && v < state.doc.vertices.length) v++;
      p.delta.push([Math.min(v, state.doc.vertices.length - 1), 0, 0, 0]);
      renderDeltaRows();
      const rows = $('deltaList').querySelectorAll('.delta-row');
      const last = rows[rows.length - 1];
      if (last) last.querySelector('.d-x').focus();
      populatePoseTable();
      selectPose(state.selectedPose, true);
      scheduleRecompute();
    });

    $('addPoseBtn').addEventListener('click', () => {
      if (state.doc.poses.length >= PF.LIMITS.MAX_POSES) {
        showToast(`最多 ${PF.LIMITS.MAX_POSES} 个标定姿势`, 'error');
        return;
      }
      const ids = state.doc.poses.map((p) => (typeof p.id === 'number' ? p.id : NaN));
      let nextId = ids.filter(Number.isFinite).reduce((a, b) => Math.max(a, b), 0) + 1;
      if (!Number.isFinite(nextId) || nextId <= 0) nextId = 'P' + (state.doc.poses.length + 1);
      state.doc.poses.push({ id: nextId, controls: [0, 0, 0, 0], delta: [] });
      state.selectedPose = state.doc.poses.length - 1;
      populatePoseTable();
      populatePoseEditor();
      populateArrowSelect();
      scheduleRecompute();
      showToast('已添加空白标定姿势（位移按全零参与联立）', 'ok');
    });

    $('deletePoseBtn').addEventListener('click', () => {
      if (state.doc.poses.length === 0) return;
      state.doc.poses.splice(state.selectedPose, 1);
      state.selectedPose = Math.max(0, Math.min(state.selectedPose, state.doc.poses.length - 1));
      populatePoseTable();
      populatePoseEditor();
      populateArrowSelect();
      scheduleRecompute();
    });
  }

  function selectPose(i, keepTable) {
    state.selectedPose = i;
    if (!keepTable) {
      document.querySelectorAll('#poseTbody tr').forEach((tr) => {
        tr.classList.toggle('selected', +tr.dataset.i === i);
      });
    } else {
      document.querySelectorAll('#poseTbody tr').forEach((tr) => {
        tr.classList.toggle('selected', +tr.dataset.i === i);
      });
    }
    populatePoseEditor();
    // 联动标定箭头
    $('arrowPoseSelect').value = String(i);
    state.view.setArrows(buildArrows(i));
  }

  function populateArrowSelect() {
    const sel = $('arrowPoseSelect');
    sel.innerHTML = '<option value="-1">关闭</option>' +
      state.doc.poses.map((p, i) => `<option value="${i}">#${escapeHtml(String(p.id))} · [${p.controls.join(',')}]</option>`).join('');
    sel.value = String(state.doc.poses.length ? state.selectedPose : -1);
  }

  /** 表格内直接改控制量后，同步刷新箭头下拉选项里的控制量标签（保留当前选择）。 */
  function refreshArrowOptionLabels() {
    const sel = $('arrowPoseSelect');
    const curVal = sel.value;
    Array.from(sel.options).forEach((opt) => {
      const i = +opt.value;
      if (i >= 0 && state.doc.poses[i]) {
        opt.textContent = `#${state.doc.poses[i].id} · [${state.doc.poses[i].controls.join(',')}]`;
      }
    });
    sel.value = curVal;
  }

  function buildArrows(poseIndex) {
    const i = poseIndex == null ? +$('arrowPoseSelect').value : poseIndex;
    if (i < 0 || !state.doc || !state.doc.poses[i]) return [];
    const p = state.doc.poses[i];
    return p.delta.map((e) => {
      const b = state.doc.vertices[e[0]];
      return {
        from: [b[0], b[1], b[2]],
        to: [b[0] + e[1], b[1] + e[2], b[2] + e[3]],
        label: '#' + p.id,
        color: '#ffb020',
      };
    });
  }

  function populateVertexSelect() {
    const sel = $('vertexSelect');
    sel.innerHTML = state.doc.vertices.map((v, i) =>
      `<option value="${i}">顶点 ${i} · (${v.join(',')})</option>`).join('');
    sel.value = String(state.selectedVertex);
  }

  function updateHeatLegend() {
    $('heatLegend').hidden = !state.view.showHeat;
    $('heatMaxLabel').textContent = PF.formatSci(state.view.heatMax);
  }

  /* ============================ 求解与状态 ============================ */

  function scheduleRecompute() {
    if (state.recomputeRAF) return;
    state.recomputeRAF = requestAnimationFrame(() => {
      state.recomputeRAF = 0;
      recompute();
    });
  }

  function recompute() {
    if (!state.doc) return;
    if (!state.deltaValid) {
      setBadge('warn', '存在非法位移输入，未参与求解');
      return;
    }
    const f = PF.computeField(state.doc);

    if (!f.ok) {
      state.error = f.correlated;
      state.field = null;
      showSingularAlert(f.correlated);
      setBadge('err', `方程不可逆 · 相关样本 ${f.correlated.indices.length} 个 · 预览已冻结`);
      $('residBadge').textContent = '标定残差 —';
      $('diagOk').hidden = true;
      $('diagBad').hidden = false;
      $('diagBadText').textContent =
        `K 矩阵秩亏：第 ${f.correlated.indices.map((i) => '#' + state.doc.poses[i].id).join('、')} 个标定姿势的核方程线性相关。` +
        '当前参数下不存在唯一系数，已保留上一次有效求解的预览与导出结果。';
      markCorrelatedRows(f.correlated.indices);
      // 视口保持上一网格；首次即失败时退回基础网格
      if (!state.lastGood) state.view.setPositions(flattenBase(state.doc));
      updateRangeBadge();
      updateInspector();
      scheduleFracUpdate();
      return;
    }

    // 求解有效
    state.error = null;
    state.field = f;
    hideSingularAlert();
    markCorrelatedRows([]);
    $('diagOk').hidden = false;
    $('diagBad').hidden = true;

    const pos = PF.evaluatePositions(state.doc, f.C, state.cur);
    state.lastGood = { doc: PF.cloneDocument(state.doc), cur: state.cur.slice(), positions: pos };
    state.view.setPositions(pos);
    state.view.setArrows(buildArrows());
    updateHeatLegend();

    setBadge('ok', `求解有效 · 标定精确还原`);
    $('residBadge').textContent = `标定最大残差 ${PF.formatSci(f.maxResidual)}`;
    $('diagResidual').textContent = fmtErr(f.maxResidual);
    $('diagResidual').className = 'mono ' + (f.maxResidual <= PF.CALIB_PASS_EPS ? 'res-ok' : 'res-warn');
    $('diagPivot').textContent = PF.formatSci(f.minPivot);
    $('diagCounts').textContent = `${f.n} 姿势 / ${f.V} 顶点 / ${f.m} 输出分量`;
    $('matrixInfo').textContent = `${f.n}×${f.n} K · ${f.m} 右端项（共用分解）`;
    renderResidualCells(f.residuals);
    updateRangeBadge();
    updateInspector();
    scheduleFracUpdate();
  }

  function showSingularAlert(corr) {
    const bar = $('alertBar');
    bar.hidden = false;
    bar.classList.add('is-danger');
    $('alertIcon').textContent = '!';
    $('alertTitle').textContent = '方程不可逆：检测到一组线性相关的标定样本';
    const names = corr.indices.map((i) => {
      const p = state.doc.poses[i];
      return `#${escapeHtml(String(p.id))} <span class="hint">[${p.controls.join(',')}]</span>`;
    });
    $('alertText').innerHTML =
      '核矩阵 K 的消元主元低于阈值，以下样本的核行（列）线性相关，联立系数不唯一：';
    $('correlatedList').innerHTML = corr.indices.map((i, k) => {
      const p = state.doc.poses[i];
      return `<span class="corr-chip" data-pose="${i}">编号 #${escapeHtml(String(p.id))} · 控制量 [${p.controls.join(',')}]</span>`;
    }).join('');
    // 关系描述（由零向量系数给出）
    const rel = corr.indices.map((i, k) => {
      const coef = corr.coefficients[k];
      return `${coef >= 0 ? '+' : '−'}${Math.abs(coef).toFixed(3)}·#${state.doc.poses[i].id}`;
    }).join('  ');
    $('corrRel').textContent = '相关关系（近似零向量）：' + rel + ' ≈ 0';
  }

  function hideSingularAlert() {
    $('alertBar').hidden = true;
    $('alertBar').classList.remove('is-danger');
  }

  function recoverLastGood() {
    if (!state.lastGood) { showToast('还没有可恢复的有效结果', 'error'); return; }
    state.doc = PF.cloneDocument(state.lastGood.doc);
    state.cur = state.lastGood.cur.slice();
    state.selectedPose = Math.min(state.selectedPose, state.doc.poses.length - 1);
    state.error = null;
    $('alertBar').hidden = true;
    $('alertBar').classList.remove('is-danger');
    populateControlSliders();
    syncCurControlsUI();
    syncRadiusUI();
    populatePoseTable();
    populatePoseEditor();
    populateArrowSelect();
    populateVertexSelect();
    scheduleRecompute();
    showToast('已恢复到上次有效参数与姿态', 'ok');
  }

  /* ============================ 范围 / 核对面板 / 分数预览 ============================ */

  function updateRangeBadge() {
    if (!state.doc) return;
    const n = PF.countInRange(state.cur, state.doc.poses.map((p) => p.controls), state.doc.radius);
    const total = state.doc.poses.length;
    const badge = $('rangeBadge');
    if (total === 0) {
      badge.textContent = '无标定姿势 → 基础网格';
      badge.className = 'range-badge outside';
    } else if (n === 0) {
      badge.textContent = `当前姿态超出全部 ${total} 个核的有限范围 → 回到基础网格`;
      badge.className = 'range-badge outside';
    } else {
      badge.textContent = `当前有 ${n}/${total} 个核权重非零（双杆重叠区正常融合）`;
      badge.className = 'range-badge';
    }
    $('inRangeCount').textContent = `${n} / ${total}`;
  }

  function updateInspectorNumeric() {
    const v = state.selectedVertex;
    if (!state.doc || v == null || !state.doc.vertices[v]) return;
    const snap = activeSnapshot();
    let pos, disp;
    if (state.error && state.lastGood) {
      pos = state.lastGood.positions;
      disp = [
        pos[v * 3] - snap.doc.vertices[v][0],
        pos[v * 3 + 1] - snap.doc.vertices[v][1],
        pos[v * 3 + 2] - snap.doc.vertices[v][2],
      ];
    } else if (state.field) {
      const r = PF.vertexNumeric(state.doc, state.field.C, state.cur, v);
      pos = r.position; disp = r.displacement;
    } else {
      pos = flattenBase(state.doc);
      disp = [0, 0, 0];
    }
    const b = state.doc.vertices[v];
    $('vBase').textContent = `(${b.join(', ')})`;
    $('vCoordDec').textContent = `(${fmtNum(pos[v * 3])}, ${fmtNum(pos[v * 3 + 1])}, ${fmtNum(pos[v * 3 + 2])})`;
    $('vDispFrac').dataset.numeric = disp.map(fmtNum).join(', ');
    $('frozenTag').hidden = !snap.frozen;
  }

  function fmtNum(x) {
    if (Math.abs(x) < 1e-12) x = 0;
    return Math.abs(x) >= 1e6 || (Math.abs(x) < 1e-4 && x !== 0) ? x.toExponential(3) : x.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  }

  function updateInspector() {
    updateInspectorNumeric();
    scheduleFracUpdate();
  }

  function scheduleFracUpdate() {
    if (state.fracRAF) return;
    state.fracRAF = requestAnimationFrame(() => {
      state.fracRAF = 0;
      updateFractionPanels();
    });
  }

  function updateFractionPanels() {
    const v = state.selectedVertex;
    try {
      const snap = activeSnapshot();
      const r = PF.exactVertex(snap.doc, snap.cur, v);
      $('vCoordFrac').textContent = `(${r.coord.map(PF.Frac.text).join(', ')})`;
      $('vDispFrac').textContent = `(${r.disp.map(PF.Frac.text).join(', ')})`;
      $('fracState').textContent = snap.frozen ? '（冻结的上次有效结果）' : '（当前有效解）';
      const lines = PF.fractionPreviewLines(snap.doc, snap.cur, 6);
      $('fracPreview').textContent = lines.join('\n');
    } catch (e) {
      $('vCoordFrac').textContent = '—';
      $('vDispFrac').textContent = '—';
      $('fracPreview').textContent = '分数计算不可用：' + e.message;
    }
  }

  /* ============================ 导出 ============================ */

  function downloadText(filename, text, mime) {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  function doExport(kind) {
    if (!state.doc) { showToast('请先导入数据', 'error'); return; }
    const snap = activeSnapshot();
    try {
      let text, filename, mime;
      if (kind === 'obj') {
        text = PF.buildOBJ(snap.doc, snap.cur);
        filename = 'pose-corrective.obj';
        mime = 'text/plain;charset=utf-8';
      } else {
        text = PF.buildFractionJSON(snap.doc, snap.cur);
        filename = 'pose-corrective-fractions.json';
        mime = 'application/json;charset=utf-8';
      }
      downloadText(filename, text, mime);
      state.lastExport = { kind, text, frozen: snap.frozen, at: new Date().toISOString() };
      showToast((snap.frozen ? '已导出上次有效结果：' : '已导出当前有效解：') + filename, 'ok');
    } catch (e) {
      showToast('导出失败：' + e.message, 'error');
    }
  }

  /* ============================ 文件导入 / 静态控件 ============================ */

  function bindFileImport() {
    $('importBtn').addEventListener('click', () => $('fileInput').click());
    $('fileInput').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) readFileAsJSON(file);
      e.target.value = '';
    });
    let dragDepth = 0;
    window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; });
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('dragleave', () => { dragDepth--; if (dragDepth <= 0) dragDepth = 0; });
    window.addEventListener('drop', (e) => {
      e.preventDefault(); dragDepth = 0;
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file && /\.json$/i.test(file.name)) readFileAsJSON(file);
      else if (file) showToast('请拖入 .json 数据文件', 'error');
    });
  }

  function readFileAsJSON(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const raw = JSON.parse(String(reader.result));
        loadDocument(raw, file.name);
      } catch (e) {
        showToast('JSON 解析失败：' + e.message, 'error');
      }
    };
    reader.onerror = () => showToast('文件读取失败', 'error');
    reader.readAsText(file);
  }

  function bindStaticControls() {
    $('reloadBtn').addEventListener('click', async () => {
      try {
        const raw = await fetchSample();
        loadDocument(raw, 'samples/pose-correctives.json');
        showToast('已重新载入 samples/pose-correctives.json', 'ok');
      } catch (e) {
        showToast('重新载入失败：' + e.message, 'error');
      }
    });

    $('radiusRange').addEventListener('input', (e) => setRadius(parseInt(e.target.value, 10)));
    $('radiusNum').addEventListener('input', (e) => {
      const v = parseInt(e.target.value, 10);
      if (Number.isFinite(v)) setRadius(v);
    });
    $('radiusNum').addEventListener('blur', syncRadiusUI);

    $('resetCurBtn').addEventListener('click', () => {
      state.cur = state.doc.controls.slice();
      syncCurControlsUI();
      if (state.field && !state.error) {
        const pos = PF.evaluatePositions(state.doc, state.field.C, state.cur);
        state.lastGood.positions = pos; state.lastGood.cur = state.cur.slice();
        state.view.setPositions(pos);
        updateRangeBadge(); updateInspector();
      } else updateRangeBadge();
      showToast('控制量已复位为文件中的 controls', 'ok');
    });

    $('toggleEdges').addEventListener('click', (e) => {
      const b = !state.view.showEdges;
      state.view.setEdges(b);
      e.currentTarget.classList.toggle('active', b);
      e.currentTarget.setAttribute('aria-pressed', String(b));
    });
    $('toggleGhost').addEventListener('click', (e) => {
      const b = !state.view.showGhost;
      state.view.setGhost(b);
      e.currentTarget.classList.toggle('active', b);
      e.currentTarget.setAttribute('aria-pressed', String(b));
    });
    $('toggleHeat').addEventListener('click', (e) => {
      const b = !state.view.showHeat;
      state.view.setHeat(b);
      e.currentTarget.classList.toggle('active', b);
      e.currentTarget.setAttribute('aria-pressed', String(b));
      updateHeatLegend();
    });
    $('toggleAuto').addEventListener('click', (e) => {
      const b = !state.view.autoRotate;
      state.view.setAutoRotate(b);
      e.currentTarget.classList.toggle('active', b);
      e.currentTarget.setAttribute('aria-pressed', String(b));
    });
    $('resetView').addEventListener('click', () => state.view.resetCamera());

    $('arrowPoseSelect').addEventListener('change', (e) => {
      state.view.setArrows(buildArrows(+e.target.value));
    });

    $('vertexSelect').addEventListener('change', (e) => {
      state.selectedVertex = +e.target.value;
      state.view.setSelectedVertex(state.selectedVertex);
      updateInspector();
    });

    $('exportObjBtn').addEventListener('click', () => doExport('obj'));
    $('exportObjTop').addEventListener('click', () => doExport('obj'));
    $('exportJsonBtn').addEventListener('click', () => doExport('json'));
    $('exportJsonTop').addEventListener('click', () => doExport('json'));

    $('recoverBtn').addEventListener('click', recoverLastGood);
    $('dismissAlertBtn').addEventListener('click', hideSingularAlert);

    $('injectDupBtn').addEventListener('click', () => {
      if (state.doc.poses.length < 2) { showToast('至少需要 2 个标定姿势才能演示相关', 'error'); return; }
      state.doc.poses[1].controls = state.doc.poses[0].controls.slice();
      populatePoseTable();
      populatePoseEditor();
      populateArrowSelect();
      scheduleRecompute();
      showToast('已把第 2 个姿势的控制量改为与第 1 个相同（位移保持不同）', 'warn');
    });

    // 窗口尺寸变化后让视口重新适配
    window.addEventListener('resize', () => { if (state.view) state.view._resize(); });
  }

  /* ============================ 自动化 / 质检钩子 ============================ */

  window.__poseProof = {
    PF,
    version: 1,
    /** 以文本方式导入同构 JSON（测试/质检用）。 */
    loadJSONText(text, name) {
      const raw = typeof text === 'string' ? JSON.parse(text) : text;
      return loadDocument(raw, name || 'test-fixture.json');
    },
    async loadSample() {
      const raw = await fetchSample();
      return loadDocument(raw, 'samples/pose-correctives.json');
    },
    setCurrent(arr) { arr.forEach((v, k) => setCurrentControl(k, v)); },
    setRadius(r) { setRadius(r); },
    setPoseControls(i, arr) {
      state.doc.poses[i].controls = arr.slice();
      populatePoseTable(); populatePoseEditor(); populateArrowSelect();
      scheduleRecompute();
    },
    setPoseDelta(i, rows) {
      state.doc.poses[i].delta = rows.map((r) => [r[0] | 0, r[1] | 0, r[2] | 0, r[3] | 0]);
      state.deltaValid = true;
      renderDeltaRows(); populatePoseTable(); populatePoseEditor();
      scheduleRecompute();
    },
    addPose(controls) {
      $('addPoseBtn').click();
      if (controls && state.doc.poses.length) state.doc.poses[state.doc.poses.length - 1].controls = controls.slice();
    },
    selectPose(i) { selectPose(i); },
    selectVertex(v) { state.selectedVertex = v; $('vertexSelect').value = String(v); state.view.setSelectedVertex(v); updateInspector(); },
    /** 某顶点的核对数据：数值 + 精确分数（与导出同源）。 */
    getVertex(v) {
      const snap = activeSnapshot();
      const r = PF.exactVertex(snap.doc, snap.cur, v);
      let numeric = null;
      if (state.error && state.lastGood) {
        const p = state.lastGood.positions;
        numeric = {
          position: [p[v * 3], p[v * 3 + 1], p[v * 3 + 2]],
          displacement: [p[v * 3] - snap.doc.vertices[v][0], p[v * 3 + 1] - snap.doc.vertices[v][1], p[v * 3 + 2] - snap.doc.vertices[v][2]],
          frozen: true,
        };
      } else if (state.field) {
        numeric = PF.vertexNumeric(state.doc, state.field.C, state.cur, v);
      }
      return {
        vertex: v,
        cur: snap.cur.slice(),
        frozen: snap.frozen,
        base: snap.doc.vertices[v].slice(),
        coordFrac: r.coord.map(PF.Frac.text),
        dispFrac: r.disp.map(PF.Frac.text),
        numeric,
        radius: snap.doc.radius,
      };
    },
    getExportText(kind) {
      const snap = activeSnapshot();
      return kind === 'json' ? PF.buildFractionJSON(snap.doc, snap.cur) : PF.buildOBJ(snap.doc, snap.cur);
    },
    async recomputeAsync() {
      recompute();
      // 等待 rAF 回调链完成
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return this.getStatus();
    },
    getStatus() {
      return {
        loaded: !!state.doc,
        source: state.sourceName,
        nPoses: state.doc ? state.doc.poses.length : 0,
        nVerts: state.doc ? state.doc.vertices.length : 0,
        radius: state.doc ? state.doc.radius : null,
        cur: state.cur.slice(),
        solveOk: !!state.field,
        singular: !!state.error,
        correlated: state.error ? state.error.indices.map((i) => ({
          index: i,
          id: state.doc.poses[i].id,
          controls: state.doc.poses[i].controls.slice(),
          coefficients: state.error.correlated ? undefined : state.error.coefficients,
        })) : null,
        maxResidual: state.field ? state.field.maxResidual : null,
        frozen: !!(state.error && state.lastGood),
        lastExport: state.lastExport || null,
      };
    },
    /** 等待求解稳定（测试用）。 */
    waitFor(ms) { return new Promise((r) => setTimeout(r, ms || 120)); },
  };

  // 启动
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
