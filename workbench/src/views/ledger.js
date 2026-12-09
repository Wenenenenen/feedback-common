import { CURVE_PARAMS } from '../curve/params.js';
import { getAdvisory } from '../data/advisory.js';

const STATUS_LABEL = {
  PASS: '合格',
  WARN: '裕度偏紧',
  FAIL: '越限',
};

function makeSparklineSvg(feeder, ev) {
  const w = 64;
  const h = 20;
  const x1 = 4;
  const y1 = 16;
  const x2 = 34;
  const y2 = Math.max(3, Math.min(16, 16 - (ev.minMarginMs / 500) * 12));
  const x3 = 60;
  const y3 = Math.max(2, Math.min(17, 17 - feeder.tms * 18));
  const color = ev.status === 'FAIL' ? '#dc2626' : ev.status === 'WARN' ? '#d97706' : '#2563eb';
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><path d="M${x1},${y1} Q${x2},${y2} ${x3},${y3}" fill="none" stroke="${color}" stroke-width="2"/></svg>`;
}

function advisoryHtml(stationId) {
  const adv = getAdvisory(stationId);
  const bars = (adv.buses || [])
    .map(
      (b) => `
        <div class="bus-card">
          <div class="bus-name">${b.name}</div>
          <div class="bus-bar-track"><div class="bus-bar-fill" style="width:${b.loadPct}%"></div></div>
          <div class="mono bus-meta">负荷 ${b.loadPct}% · 短路容量 ${b.faultMva} MVA</div>
        </div>
      `
    )
    .join('');
  return `
    <div class="advisory-ribbon">
      <div class="advisory-head">
        <span class="mono advisory-code">${adv.batchCode}</span>
        <span class="advisory-note">${adv.dispatchNote}</span>
        <span class="mono advisory-temp">环境基准 ${adv.ambientC}°C</span>
      </div>
      <div class="advisory-shift">${adv.dutyShift || ''}</div>
      <div class="bus-grid">${bars}</div>
      <div class="bus-schematic-strip">
        <svg width="100%" height="56" viewBox="0 0 960 56" role="img" aria-label="母线负荷概览">
          <line x1="20" y1="22" x2="940" y2="22" stroke="#1e293b" stroke-width="4"/>
          <rect x="110" y="10" width="90" height="24" rx="4" fill="#eff6ff" stroke="#2563eb"/>
          <text x="155" y="26" text-anchor="middle" fill="#1d4ed8" font-size="11">主变进线 A</text>
          <rect x="435" y="10" width="90" height="24" rx="4" fill="#fef3c7" stroke="#d97706"/>
          <text x="480" y="26" text-anchor="middle" fill="#92400e" font-size="11">母联开关</text>
          <rect x="760" y="10" width="90" height="24" rx="4" fill="#eff6ff" stroke="#2563eb"/>
          <text x="805" y="26" text-anchor="middle" fill="#1d4ed8" font-size="11">主变进线 B</text>
        </svg>
      </div>
    </div>
  `;
}

export function renderLedgerView(container, store, navigate) {
  let searchQuery = '';

  container.innerHTML = `
    <div id="advisory-slot">${advisoryHtml(store.stationId)}</div>
    <section class="ledger-layout">
      <div class="panel table-panel">
        <div class="panel-header">
          <div>
            <h1 class="panel-title" id="station-heading">${store.station.name} 定值台账</h1>
            <p class="panel-sub" id="station-meta">共 ${store.station.feeders.length} 条馈线 · 电压等级 ${store.station.voltageLevel}</p>
          </div>
          <input id="feeder-filter" class="search-input" type="search" placeholder="筛选馈线编号或名称..." />
        </div>
        <div class="summary-strip" id="summary-strip"></div>
        <div class="feeder-table-wrap" id="feeder-table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>馈线</th>
                <th>名称 / 母线</th>
                <th>I_set (A)</th>
                <th>TMS</th>
                <th>曲线</th>
                <th>最小裕度 Δt</th>
                <th>趋势</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody id="feeder-tbody"></tbody>
          </table>
        </div>
      </div>
      <aside class="panel editor-panel" id="editor-panel"></aside>
    </section>
  `;

  const tbody = container.querySelector('#feeder-tbody');
  const tableWrap = container.querySelector('#feeder-table-wrap');
  const summaryStrip = container.querySelector('#summary-strip');
  const editorPanel = container.querySelector('#editor-panel');
  const filterInput = container.querySelector('#feeder-filter');

  function renderSummary() {
    const s = store.summary;
    summaryStrip.innerHTML = `
      <span class="kpi-pill">总计 <strong>${s.total}</strong></span>
      <span class="kpi-pill kpi-pass">合格 <strong>${s.pass}</strong></span>
      <span class="kpi-pill kpi-warn">裕度偏紧 <strong>${s.warn}</strong></span>
      <span class="kpi-pill kpi-fail">越限 <strong>${s.fail}</strong></span>
      <span class="kpi-pill kpi-mod">已修订 <strong>${s.modified}</strong></span>
    `;
  }

  function rowHtml(f) {
    const ev = store.evalMap.get(f.id);
    const active = f.id === store.activeFeederId ? 'row-active' : '';
    const modMark = store.isFeederModified(f.id) ? '<span class="mod-dot" title="已修改">●</span>' : '';
    return `<tr class="feeder-row ${active}" data-feeder-id="${f.id}">
      <td class="mono cell-id">${modMark}${f.id}</td>
      <td>
        <div class="cell-main">${f.name}</div>
        <div class="cell-sub">${f.bus} · ${f.bay}</div>
      </td>
      <td class="mono cell-pickup">${f.pickupA}</td>
      <td class="mono cell-tms">${f.tms}</td>
      <td class="mono cell-curve">${f.curveFamily}</td>
      <td class="mono margin-cell" data-margin-for="${f.id}">${ev.minMarginMs} ms</td>
      <td class="cell-trend">${makeSparklineSvg(f, ev)}</td>
      <td><span class="badge badge-${ev.status.toLowerCase()} cell-status">${STATUS_LABEL[ev.status]}</span></td>
    </tr>`;
  }

  function visibleFeeders() {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return store.station.feeders;
    return store.station.feeders.filter(
      (f) => f.id.toLowerCase().includes(q) || f.name.toLowerCase().includes(q) || f.bus.toLowerCase().includes(q)
    );
  }

  // Full table build — used only on first paint and when the search filter changes.
  function renderTable(resetScroll = false) {
    tbody.innerHTML = visibleFeeders().map(rowHtml).join('');
    if (resetScroll) tableWrap.scrollTop = 0;
  }

  // Single-row refresh — keeps scroll position and focus intact while editing.
  function updateRow(f) {
    const existing = tbody.querySelector(`tr[data-feeder-id="${f.id}"]`);
    if (!existing) return;
    const tpl = document.createElement('tbody');
    tpl.innerHTML = rowHtml(f);
    const next = tpl.firstElementChild;
    existing.replaceWith(next);
  }

  function updateActiveRows(previousId, nextId) {
    if (previousId) {
      const prev = tbody.querySelector(`tr[data-feeder-id="${previousId}"]`);
      if (prev) prev.classList.remove('row-active');
    }
    if (nextId) {
      const next = tbody.querySelector(`tr[data-feeder-id="${nextId}"]`);
      if (next) next.classList.add('row-active');
    }
  }

  function renderEditor() {
    const f = store.getFeeder(store.activeFeederId) || store.station.feeders[0];
    if (!f) {
      editorPanel.innerHTML = '<p>无可编辑馈线</p>';
      return;
    }
    const inc = store.getIncomer(f.upstreamId);
    const ev = store.evalMap.get(f.id);
    const curveOptions = Object.entries(CURVE_PARAMS)
      .map(([k, v]) => `<option value="${k}" ${f.curveFamily === k ? 'selected' : ''}>${k} - ${v.name}</option>`)
      .join('');

    editorPanel.innerHTML = `
      <div class="editor-head">
        <div>
          <span class="mono tag-id">${f.id}</span>
          <h2 class="editor-title">${f.name}</h2>
          <p class="panel-sub">${f.bus} · ${f.bay} · CT ${f.ctRatio}</p>
        </div>
        <span id="editor-status-badge" class="badge badge-lg badge-${ev.status.toLowerCase()}">${STATUS_LABEL[ev.status]}</span>
      </div>

      <div class="upstream-box">
        <div class="upstream-label">上级进线保护 (${inc ? inc.id : '无'})</div>
        <div class="mono upstream-val">
          ${inc ? `I_set=${inc.pickupA}A · TMS=${inc.tms} · ${inc.curveFamily} · 速断=${inc.instMultiple}×` : '未配置'}
        </div>
        <div class="upstream-sub">
          最大负荷 ${f.maxLoadA}A · 末端短路 ${f.minFaultA}A · 首端短路 ${f.maxFaultA}A · 热稳定 ${f.thermalLimitSec}s
        </div>
      </div>

      <form class="editor-form" id="feeder-editor-form">
        <label class="field">
          <span>启动电流 I_set (A)</span>
          <input id="edit-pickup" name="pickupA" type="number" step="10" min="50" max="5000" value="${f.pickupA}" />
        </label>
        <label class="field">
          <span>时间系数 TMS</span>
          <input id="edit-tms" name="tms" type="number" step="0.01" min="0.05" max="2.0" value="${f.tms}" />
        </label>
        <label class="field">
          <span>反时限曲线类型</span>
          <select id="edit-curve" name="curveFamily">${curveOptions}</select>
        </label>
        <label class="field">
          <span>速断倍数 k_inst</span>
          <input id="edit-inst" name="instMultiple" type="number" step="0.5" min="2" max="25" value="${f.instMultiple}" />
        </label>
      </form>

      <div class="metrics-grid">
        <div class="metric-card">
          <span class="metric-label">最小配合裕度 Δt_min</span>
          <strong class="mono metric-val" id="editor-margin">${ev.minMarginMs} ms</strong>
        </div>
        <div class="metric-card">
          <span class="metric-label">首端最大故障动作时间</span>
          <strong class="mono metric-val" id="editor-trip">${ev.maxFaultTripMs === null ? '不动作' : `${ev.maxFaultTripMs} ms`}</strong>
        </div>
        <div class="metric-card">
          <span class="metric-label">末端灵敏度系数</span>
          <strong class="mono metric-val" id="editor-sens">${ev.sensitivity}</strong>
        </div>
        <div class="metric-card">
          <span class="metric-label">躲过负荷倍数</span>
          <strong class="mono metric-val" id="editor-load">${ev.overloadRatio}×</strong>
        </div>
      </div>

      <div class="issues-box" id="editor-issues">
        ${
          ev.issues.length === 0
            ? '<div class="issue-ok">全部基础保护整定项校核合格</div>'
            : ev.issues.map((msg) => `<div class="issue-item">• ${msg}</div>`).join('')
        }
      </div>

      <div class="editor-actions">
        <button id="btn-open-curve" type="button" class="btn btn-primary">查看配合曲线</button>
        <a id="btn-open-dossier" href="/dossier?station=${encodeURIComponent(store.stationId)}" class="btn btn-secondary">整站签发预览</a>
        <button id="btn-reset-feeder" type="button" class="btn btn-ghost">还原当前馈线</button>
      </div>
    `;

    const bindInput = (sel, field) => {
      const el = editorPanel.querySelector(sel);
      if (!el) return;
      el.addEventListener('change', () => {
        store.updateFeeder(f.id, { [field]: el.value });
      });
    };
    bindInput('#edit-pickup', 'pickupA');
    bindInput('#edit-tms', 'tms');
    bindInput('#edit-curve', 'curveFamily');
    bindInput('#edit-inst', 'instMultiple');

    editorPanel.querySelector('#btn-open-curve').addEventListener('click', () => {
      navigate(`/feeder/${encodeURIComponent(f.id)}/curve?station=${encodeURIComponent(store.stationId)}`);
    });
    editorPanel.querySelector('#btn-open-dossier').addEventListener('click', (e) => {
      e.preventDefault();
      navigate(`/dossier?station=${encodeURIComponent(store.stationId)}`);
    });
    editorPanel.querySelector('#btn-reset-feeder').addEventListener('click', () => {
      store.resetFeeder(f.id);
    });
  }

  // Patch the derived readouts in place so the focused field keeps focus.
  function updateEditorReadouts(f, ev) {
    const badge = editorPanel.querySelector('#editor-status-badge');
    if (badge) {
      badge.className = `badge badge-lg badge-${ev.status.toLowerCase()}`;
      badge.textContent = STATUS_LABEL[ev.status];
    }
    const setText = (id, val) => {
      const el = editorPanel.querySelector(id);
      if (el) el.textContent = val;
    };
    setText('#editor-margin', `${ev.minMarginMs} ms`);
    setText('#editor-trip', ev.maxFaultTripMs === null ? '不动作' : `${ev.maxFaultTripMs} ms`);
    setText('#editor-sens', String(ev.sensitivity));
    setText('#editor-load', `${ev.overloadRatio}×`);
    const issues = editorPanel.querySelector('#editor-issues');
    if (issues) {
      issues.innerHTML =
        ev.issues.length === 0
          ? '<div class="issue-ok">全部基础保护整定项校核合格</div>'
          : ev.issues.map((msg) => `<div class="issue-item">• ${msg}</div>`).join('');
    }
    // Sync field values that were not the source of the edit (e.g. 还原).
    const syncField = (id, value) => {
      const el = editorPanel.querySelector(id);
      if (el && document.activeElement !== el && el.value !== String(value)) {
        el.value = String(value);
      }
    };
    syncField('#edit-pickup', f.pickupA);
    syncField('#edit-tms', f.tms);
    syncField('#edit-curve', f.curveFamily);
    syncField('#edit-inst', f.instMultiple);
  }

  tbody.addEventListener('click', (evt) => {
    const tr = evt.target.closest('tr[data-feeder-id]');
    if (!tr) return;
    const fid = tr.dataset.feederId;
    const previousId = store.activeFeederId;
    store.activeFeederId = fid;
    window.history.replaceState(null, '', `/feeder/${encodeURIComponent(fid)}?station=${encodeURIComponent(store.stationId)}`);
    updateActiveRows(previousId, fid);
    renderEditor();
  });

  filterInput.addEventListener('input', () => {
    searchQuery = filterInput.value;
    renderTable(true);
  });

  renderSummary();
  renderTable();
  renderEditor();

  const unsub = store.subscribe((_s, detail) => {
    if (detail.type !== 'feeder-updated') return;
    const f = store.getFeeder(detail.feederId);
    if (!f) return;
    renderSummary();
    updateRow(f);
    if (f.id === store.activeFeederId) {
      updateEditorReadouts(f, detail.evaluation || store.evalMap.get(f.id));
    }
  });

  let disposed = false;
  return () => {
    disposed = true;
    unsub();
  };
}
