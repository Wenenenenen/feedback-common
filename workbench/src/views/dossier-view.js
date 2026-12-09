import { buildStationDossierReport } from '../domain/index.js';

const STATUS_LABEL = {
  PASS: '合格',
  WARN: '裕度偏紧',
  FAIL: '越限',
};

export function renderDossierView(container, store, navigate) {
  const report = buildStationDossierReport(
    store.station,
    store.baselineFeeders,
    store.evalMap,
    store.getArchiveEntries()
  );

  container.innerHTML = `
    <div class="subview-bar">
      <button id="btn-dossier-back" type="button" class="btn btn-secondary">← 返回定值台账</button>
      <div class="subview-title">
        <strong>${report.stationName} 整站定值签发与合规预览</strong>
      </div>
      <div class="dossier-actions">
        <button id="btn-export-dossier" type="button" class="btn btn-primary">导出修订签发包 (JSON)</button>
      </div>
    </div>
    <div id="dossier-template-banner"></div>
    <section class="panel dossier-summary-panel">
      <div class="curve-readout-grid">
        <div class="metric-card">
          <span class="metric-label">馈线总数</span>
          <strong class="mono metric-val" id="dossier-total">${report.counts.total}</strong>
        </div>
        <div class="metric-card">
          <span class="metric-label">合格</span>
          <strong class="mono metric-val" id="dossier-pass">${report.counts.pass}</strong>
        </div>
        <div class="metric-card">
          <span class="metric-label">裕度偏紧</span>
          <strong class="mono metric-val" id="dossier-warn">${report.counts.warn}</strong>
        </div>
        <div class="metric-card">
          <span class="metric-label">越限</span>
          <strong class="mono metric-val" id="dossier-fail">${report.counts.fail}</strong>
        </div>
        <div class="metric-card">
          <span class="metric-label">本次修订项</span>
          <strong class="mono metric-val" id="dossier-diff-count">${report.diffCount}</strong>
        </div>
        <div class="metric-card">
          <span class="metric-label">核查规范条款</span>
          <strong class="mono metric-val" id="dossier-clause-total">${report.clauseTotal}</strong>
        </div>
      </div>
    </section>

    <section class="panel">
      <h2 class="section-heading">本次修订差异清单</h2>
      <div id="dossier-diff-body">
        ${
          report.diffs.length === 0
            ? '<p class="empty-note">当前会话尚未修改任何馈线定值。</p>'
            : `<table class="data-table">
                <thead>
                  <tr><th>馈线</th><th>名称</th><th>修订明细</th><th>当前裕度 Δt</th><th>当前状态</th></tr>
                </thead>
                <tbody>
                  ${report.diffs
                    .map(
                      (d) => `
                      <tr data-diff-feeder="${d.feederId}">
                        <td class="mono">${d.feederId}</td>
                        <td>${d.feederName}</td>
                        <td class="mono">${d.changes.join('；')}</td>
                        <td class="mono">${d.minMarginMs} ms</td>
                        <td><span class="badge badge-${d.status.toLowerCase()}">${STATUS_LABEL[d.status]}</span></td>
                      </tr>
                    `
                    )
                    .join('')}
                </tbody>
              </table>`
        }
      </div>
    </section>

    <section class="panel">
      <div class="panel-header">
        <h2 class="section-heading">规程条款合规核查明细 (共 ${report.clauseTotal} 条)</h2>
        <select id="clause-filter">
          <option value="all">全部条款</option>
          <option value="affected">仅显示存在违规项</option>
        </select>
      </div>
      <div class="clause-table-wrap">
        <table class="data-table">
          <thead>
            <tr><th>条款编号</th><th>分类</th><th>说明</th><th>折算系数</th><th>受影响馈线</th></tr>
          </thead>
          <tbody id="dossier-clause-tbody"></tbody>
        </table>
      </div>
    </section>

    <section class="panel">
      <h2 class="section-heading">历史定值归档摘要 (共 ${report.archiveCount} 条记录)</h2>
      <div class="archive-list">
        ${report.archiveRecent
          .map(
            (a) =>
              `<div class="archive-row mono">${a.date} · ${a.revision} · ${a.feederId} · I_set=${a.pickupA}A · TMS=${a.tms} · ${a.note}</div>`
          )
          .join('')}
      </div>
    </section>
    <pre id="export-preview" class="export-preview" hidden></pre>
  `;

  const clauseTbody = container.querySelector('#dossier-clause-tbody');
  const clauseFilter = container.querySelector('#clause-filter');

  function renderClauses() {
    const mode = clauseFilter.value;
    const rows = report.clauseFindings.filter((c) => mode === 'all' || c.affectedCount > 0);
    clauseTbody.innerHTML = rows
      .slice(0, 60)
      .map(
        (c) => `
        <tr>
          <td class="mono">${c.code}</td>
          <td>${c.category}</td>
          <td>${c.title}</td>
          <td class="mono">${c.deratedIndex}</td>
          <td class="mono">${c.affectedCount === 0 ? '无' : `${c.affectedCount} 条 (${c.affectedSample.join(', ')})`}</td>
        </tr>
      `
      )
      .join('');
  }

  clauseFilter.addEventListener('change', renderClauses);
  renderClauses();

  container.querySelector('#btn-dossier-back').addEventListener('click', () => {
    navigate(`/feeder/${encodeURIComponent(store.activeFeederId)}?station=${encodeURIComponent(store.stationId)}`);
  });

  container.querySelector('#btn-export-dossier').addEventListener('click', () => {
    const exportPayload = {
      stationId: report.stationId,
      stationName: report.stationName,
      exportedAt: new Date().toISOString(),
      summary: report.counts,
      diffs: report.diffs,
      clauseCount: report.clauseTotal,
      feeders: store.station.feeders.map((f) => ({
        id: f.id,
        pickupA: f.pickupA,
        tms: f.tms,
        curveFamily: f.curveFamily,
        instMultiple: f.instMultiple,
        minMarginMs: store.evalMap.get(f.id)?.minMarginMs,
        status: store.evalMap.get(f.id)?.status,
      })),
    };
    const jsonText = JSON.stringify(exportPayload, null, 2);
    const preview = container.querySelector('#export-preview');
    preview.hidden = false;
    preview.textContent = jsonText;

    const blob = new Blob([jsonText], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${report.stationId}-signoff-dossier.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  let disposed = false;
  requestAnimationFrame(() => {
    fetch(`/data/dossier-templates.json?_t=${Date.now()}`)
      .then((r) => r.json())
      .then((tpl) => {
        if (disposed) return;
        const banner = container.querySelector('#dossier-template-banner');
        const roleCards = (tpl.signoffRoles || [])
          .map(
            (role, idx) => `
              <div class="bus-card">
                <div class="bus-name">步骤 ${idx + 1} · ${role}</div>
                <div class="mono bus-meta">待签发 · 附表 ${(tpl.sections || []).length} 项</div>
              </div>
            `
          )
          .join('');
        banner.innerHTML = `
          <div class="advisory-ribbon">
            <div class="advisory-head">
              <span class="mono advisory-code">签发模板 ${tpl.version}</span>
              <span class="advisory-note">会签流程：${(tpl.signoffRoles || []).join(' → ')}（含 ${(tpl.sections || []).length} 份附表校验模板）</span>
            </div>
            <div class="advisory-shift">签发归档标准：GB 50062-2008 · DL/T 584-2017 · IEC 60255-151</div>
            <div class="bus-grid">${roleCards}</div>
            <div class="bus-schematic-strip">
              <svg width="100%" height="48" viewBox="0 0 960 48" role="img" aria-label="签发会签进度">
                <line x1="60" y1="24" x2="900" y2="24" stroke="#cbd5e1" stroke-width="3"/>
                <circle cx="120" cy="24" r="9" fill="#2563eb"/><text x="120" y="44" text-anchor="middle" fill="#334155" font-size="11">整定提交</text>
                <circle cx="360" cy="24" r="9" fill="#94a3b8"/><text x="360" y="44" text-anchor="middle" fill="#334155" font-size="11">班组复核</text>
                <circle cx="600" cy="24" r="9" fill="#94a3b8"/><text x="600" y="44" text-anchor="middle" fill="#334155" font-size="11">调控审核</text>
                <circle cx="840" cy="24" r="9" fill="#94a3b8"/><text x="840" y="44" text-anchor="middle" fill="#334155" font-size="11">总工批准</text>
              </svg>
            </div>
          </div>
        `;
      })
      .catch(() => {});
  });

  return () => {
    disposed = true;
  };
}
