import {
  getCoreDeviceCatalog,
  lookupCatalogDevice,
  interpolateDeviceTimeSec,
  buildPlotSeries,
  calcTripTimeSec,
  renderCoordinationSvg,
} from '../domain/index.js';

export function renderCurveView(container, store, feederId, navigate) {
  const f = store.getFeeder(feederId) || store.getFeeder(store.activeFeederId) || store.station.feeders[0];
  if (!f) {
    container.innerHTML = '<div class="panel">未找到对应馈线</div>';
    return () => {};
  }
  store.activeFeederId = f.id;
  const inc = store.getIncomer(f.upstreamId);
  const series = buildPlotSeries(f, inc);
  let cursorFaultA = f.maxFaultA;
  let selectedDeviceId = f.refDeviceId || getCoreDeviceCatalog()[0].id;
  let allDevices = [...getCoreDeviceCatalog()];

  container.innerHTML = `
    <div class="subview-bar">
      <button id="btn-back-ledger" type="button" class="btn btn-secondary">← 返回定值台账</button>
      <div class="subview-title">
        <span class="mono tag-id">${f.id}</span>
        <strong>${f.name} 保护配合曲线核对</strong>
      </div>
      <div class="mono subview-params" id="curve-param-summary">
        I_set=${series.feederSnapshot.pickupA}A · TMS=${series.feederSnapshot.tms} · ${series.feederSnapshot.curveFamily} · 速断=${series.feederSnapshot.instMultiple}×
      </div>
    </div>
    <div id="curve-chart-mount"></div>
    <section class="panel curve-controls-panel">
      <div class="curve-readout-grid">
        <div class="metric-card">
          <span class="metric-label">最小配合裕度 Δt_min</span>
          <strong class="mono metric-val" id="curve-min-margin">${series.evalResult.minMarginMs} ms</strong>
        </div>
        <div class="metric-card">
          <span class="metric-label">游标故障电流 I_f</span>
          <strong class="mono metric-val" id="curve-cursor-current">${cursorFaultA} A</strong>
        </div>
        <div class="metric-card">
          <span class="metric-label">本馈线动作时间</span>
          <strong class="mono metric-val" id="curve-feeder-time">--</strong>
        </div>
        <div class="metric-card">
          <span class="metric-label">上级进线动作时间</span>
          <strong class="mono metric-val" id="curve-incomer-time">--</strong>
        </div>
        <div class="metric-card">
          <span class="metric-label">游标处裕度 Δt</span>
          <strong class="mono metric-val" id="curve-cursor-margin">--</strong>
        </div>
        <div class="metric-card">
          <span class="metric-label">对照设备动作时间</span>
          <strong class="mono metric-val" id="curve-ref-time">--</strong>
        </div>
      </div>

      <div class="curve-toolbar">
        <label class="field">
          <span>检验故障电流 I_f (A)</span>
          <input id="fault-cursor-input" type="number" min="200" max="20000" step="100" value="${cursorFaultA}" />
        </label>
        <label class="field">
          <span>筛选对照保护设备 (<span id="device-catalog-count">${allDevices.length}</span> 台)</span>
          <input id="device-search" type="search" placeholder="输入型号或编号如 FUSE-341..." />
        </label>
        <label class="field">
          <span>叠加对照设备曲线</span>
          <select id="device-select"></select>
        </label>
      </div>

      <div class="step-table-wrap">
        <h3 class="section-heading">故障电流阶梯校核表</h3>
        <table class="data-table">
          <thead>
            <tr>
              <th>校验故障电流 I_f</th>
              <th>本馈线动作时间</th>
              <th>上级进线动作时间</th>
              <th>级差裕度 Δt</th>
              <th>对照设备动作时间</th>
            </tr>
          </thead>
          <tbody id="curve-step-tbody"></tbody>
        </table>
      </div>
    </section>
  `;

  const chartMount = container.querySelector('#curve-chart-mount');
  const deviceSelect = container.querySelector('#device-select');
  const deviceSearch = container.querySelector('#device-search');
  const countEl = container.querySelector('#device-catalog-count');
  const faultInput = container.querySelector('#fault-cursor-input');
  const stepTbody = container.querySelector('#curve-step-tbody');

  function populateDeviceSelect(filterText = '') {
    const q = filterText.trim().toLowerCase();
    const list = allDevices.filter((d) => !q || d.id.toLowerCase().includes(q) || d.name.toLowerCase().includes(q));
    deviceSelect.innerHTML = list
      .slice(0, 120)
      .map((d) => `<option value="${d.id}" ${d.id === selectedDeviceId ? 'selected' : ''}>${d.id} · ${d.name}</option>`)
      .join('');
    if (list.length > 0 && !list.some((d) => d.id === selectedDeviceId)) {
      selectedDeviceId = list[0].id;
    }
    countEl.textContent = String(allDevices.length);
  }

  function renderStepRows(refDev) {
    const snap = series.feederSnapshot;
    const steps = [0.6, 0.8, 1.0, 1.25, 1.5, 2.0, 2.5].map((m) => Math.round(f.minFaultA * m));
    stepTbody.innerHTML = steps
      .map((cur) => {
        const tf = calcTripTimeSec(snap, cur);
        const tu = inc ? calcTripTimeSec(inc, cur) : Infinity;
        const tref = interpolateDeviceTimeSec(refDev, cur);
        const dt = Number.isFinite(tf) && Number.isFinite(tu) ? `${Math.round((tu - tf) * 1000)} ms` : '--';
        return `
          <tr>
            <td class="mono">${cur} A</td>
            <td class="mono">${Number.isFinite(tf) ? `${Math.round(tf * 1000)} ms` : '不动作'}</td>
            <td class="mono">${Number.isFinite(tu) ? `${Math.round(tu * 1000)} ms` : '不动作'}</td>
            <td class="mono">${dt}</td>
            <td class="mono">${Number.isFinite(tref) ? `${Math.round(tref * 1000)} ms` : '不动作'}</td>
          </tr>
        `;
      })
      .join('');
  }

  function updateReadoutsAndPlot() {
    const refDev = lookupCatalogDevice(selectedDeviceId, allDevices);
    const snap = series.feederSnapshot;
    const tf = calcTripTimeSec(snap, cursorFaultA);
    const tu = inc ? calcTripTimeSec(inc, cursorFaultA) : Infinity;
    const tref = interpolateDeviceTimeSec(refDev, cursorFaultA);

    container.querySelector('#curve-cursor-current').textContent = `${cursorFaultA} A`;
    container.querySelector('#curve-feeder-time').textContent = Number.isFinite(tf) ? `${Math.round(tf * 1000)} ms` : '不动作';
    container.querySelector('#curve-incomer-time').textContent = Number.isFinite(tu) ? `${Math.round(tu * 1000)} ms` : '不动作';
    const curMargin = Number.isFinite(tf) && Number.isFinite(tu) ? `${Math.round((tu - tf) * 1000)} ms` : '--';
    container.querySelector('#curve-cursor-margin').textContent = curMargin;
    container.querySelector('#curve-ref-time').textContent = Number.isFinite(tref) ? `${Math.round(tref * 1000)} ms` : '不动作';

    renderStepRows(refDev);

    chartMount.innerHTML = `
      <section class="panel chart-panel">
        <div class="legend-row">
          <span class="legend-chip"><i class="dot dot-blue"></i>本馈线 (${f.id})</span>
          <span class="legend-chip"><i class="dot dot-amber"></i>上级进线 (${inc ? inc.id : '无'})</span>
          <span class="legend-chip"><i class="dot dot-green"></i>对照设备 (${refDev.id})</span>
        </div>
        ${renderCoordinationSvg(series, f, refDev, cursorFaultA)}
      </section>
    `;
  }

  container.querySelector('#btn-back-ledger').addEventListener('click', () => {
    navigate(`/feeder/${encodeURIComponent(f.id)}?station=${encodeURIComponent(store.stationId)}`);
  });

  faultInput.addEventListener('input', () => {
    const v = Number(faultInput.value);
    if (v >= 100 && v <= 20000) {
      cursorFaultA = v;
      updateReadoutsAndPlot();
    }
  });

  deviceSearch.addEventListener('input', () => {
    populateDeviceSelect(deviceSearch.value);
    updateReadoutsAndPlot();
  });

  deviceSelect.addEventListener('change', () => {
    selectedDeviceId = deviceSelect.value;
    updateReadoutsAndPlot();
  });

  populateDeviceSelect();
  renderStepRows(lookupCatalogDevice(selectedDeviceId, allDevices));

  let disposed = false;
  requestAnimationFrame(() => {
    fetch(`/data/curve-extended-fuses.json?_t=${Date.now()}`)
      .then((r) => r.json())
      .then((payload) => {
        if (disposed) return;
        const extra = Array.isArray(payload.devices) ? payload.devices : [];
        allDevices = [...getCoreDeviceCatalog(), ...extra];
        populateDeviceSelect(deviceSearch.value);
        updateReadoutsAndPlot();
      })
      .catch(() => {
        if (!disposed) updateReadoutsAndPlot();
      });
  });

  return () => {
    disposed = true;
  };
}
