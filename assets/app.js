/*
 * checkpoint-trap-auditor / app.js
 * 纯原生 JS 前端：导入/校验 → engine.solve → 五个视图渲染与交互 → 导出。
 * 所有重算都是全量 O(结果引用) 级别；满额数据下实测亚秒级（见 tools/bench.js）。
 */
(function () {
  'use strict';
  const E = window.CheckpointEngine;
  if (!E) { document.body.innerHTML = '<p style="padding:40px">engine.js 加载失败。</p>'; return; }

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

  function esc(v) {
    return String(v === null || v === undefined ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  let toastTimer = null;
  function toast(msg, kind) {
    const t = $('#toast');
    t.textContent = msg;
    t.className = 'toast show' + (kind ? ' ' + kind : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.className = 'toast'; }, 3200);
  }

  function download(filename, content, mime) {
    const blob = new Blob([content], { type: (mime || 'application/json') + ';charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  const App = {
    doc: null,
    fileName: '',
    model: null,
    sol: null,
    query: { stateId: null, t: 1 },
    tab: 'strategy',
    issues: [],
    draftText: '',
    computing: false,
    recomputeTimer: null,
    walk: null,
    walkAuto: false,
    play: null,
    playFilter: '',
    matrix: { indices: [], maxD: 1, raf: 0 },
    editor: { filter: '', page: 0, pageSize: 25 },
    dataShellDoc: null,   // 数据面板外壳当前对应的 doc 引用（同一 doc 的编辑只更新动态部分）
    jsonDirty: false,     // 用户是否在 JSON 编辑器里有未应用的手动修改
    jsonLoaded: false,    // JSON 编辑器当前是否已载入（大文本按需载入，避免可见 textarea 布局百万行）
    renderTimings: {},
  };
  const JSON_AUTOLOAD_LIMIT = 200000; // 美化后小于 ~200KB 才自动填入 JSON 编辑器
  window.__AUDITOR__ = { App, E, switchTab, handleText, loadRawObject, recompute };

  const currentQuery = () => E.queryReport(App.model, App.sol, App.query.stateId, App.query.t);

  /* ================= 数据加载 / 校验 / 保留上次结果 ================= */

  function updateDataPill(issues, computing) {
    const pill = $('#dataPill');
    const label = $('#dataPillLabel');
    pill.classList.remove('ok', 'err');
    if (computing) {
      pill.classList.add('ok');
      label.textContent = '计算中…（全量重算）';
      return;
    }
    if (!App.model) { label.textContent = '尚未加载数据'; return; }
    const errs = (issues || []).filter((i) => i.level === 'error').length;
    const warns = (issues || []).filter((i) => i.level === 'warning').length;
    pill.classList.add(errs ? 'err' : 'ok');
    label.textContent = `${App.fileName} · ${App.model.counts.states} 状态/${App.model.counts.actions} 操作/${App.model.counts.enabledResults} 启用结果${warns ? ` · ${warns} 警告` : ''}`;
    label.title = App.fileName;
  }

  function showIssues(issues, draftText) {
    App.issues = issues || [];
    App.draftText = draftText || '';
    const banner = $('#issueBanner');
    const list = $('#issueList');
    list.innerHTML = App.issues.map((it, idx) => {
      const loc = it.loc || {};
      const locText = loc.path ? `<span class="path">${esc(loc.path)}${loc.line ? ` · 第 ${loc.line} 行第 ${loc.col || 1} 列` : ''}</span>` : '';
      return `<div class="issue-item">
        <div class="msg">${esc(it.message)}${locText}</div>
        <button class="btn sm loc-btn" data-locate-issue="${idx}">定位</button>
      </div>`;
    }).join('');
    banner.classList.add('show');
    updateDataPill(App.issues, false);
    toast('数据校验失败：已保留上一次有效结果', 'bad');
  }

  function hideIssueBanner() {
    $('#issueBanner').classList.remove('show');
    App.issues = [];
  }

  function loadRawObject(raw, fileName) {
    const { model, issues } = E.normalize(raw);
    if (!model) {
      showIssues(issues, JSON.stringify(raw, null, 2));
      return false;
    }
    App.doc = raw;
    App.fileName = fileName || '未命名数据';
    App.model = model;
    const t0 = performance.now();
    App.sol = E.solve(model);
    const solveMs = (performance.now() - t0).toFixed(0);

    // 查询起点：尽量保持当前选择，否则用数据自带 query，再否则第一个状态/0 券
    if (App.query.stateId !== null && model.stateById.has(App.query.stateId)) {
      App.query.t = Math.max(0, Math.min(7, App.query.t | 0));
    } else if (model.query) {
      App.query = { stateId: model.query.stateId, t: model.query.tickets };
    } else {
      App.query = { stateId: model.states[0].id, t: 0 };
    }
    App.play = null;
    App.walk = null;
    App.playFilter = '';
    hideIssueBanner();
    renderAll();
    updateDataPill(issues, false);
    $('#engineMeta').textContent =
      ` 首次求解 ${solveMs} ms（引擎内 ${App.sol.stats.elapsedMs} ms）· 遍历 ${App.sol.stats.incidenceVisits} 条结果引用 · 位置 ${App.sol.stats.positions}（胜 ${App.sol.stats.winningPositions}/负 ${App.sol.stats.losingPositions}）`;
    const warns = issues.filter((i) => i.level === 'warning').length;
    toast(`已加载 ${App.fileName}：${model.counts.states} 状态 / ${model.counts.actions} 操作 / ${model.counts.enabledResults} 启用结果${warns ? ` / ${warns} 条警告` : ''}`, 'good');
    return true;
  }

  function handleText(text, fileName) {
    const parsed = E.parseJsonText(text);
    if (parsed.error) {
      const e = parsed.error;
      showIssues([{
        level: 'error', code: E.CODE.JSON_PARSE,
        message: `JSON 语法错误：${e.message}（第 ${e.line} 行，第 ${e.col} 列）`,
        loc: { path: '$', line: e.line, col: e.col, offset: e.offset },
      }], text);
      return;
    }
    loadRawObject(parsed.raw, fileName);
  }

  async function initialLoad() {
    try {
      const resp = await fetch('samples/checkpoint-traps.json', { cache: 'no-store' });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const text = await resp.text();
      const parsed = E.parseJsonText(text);
      if (parsed.error) throw new Error('样例 JSON 解析失败：' + parsed.error.message);
      loadRawObject(parsed.raw, 'samples/checkpoint-traps.json');
    } catch (err) {
      const fallback = window.CHECKPOINT_TRAPS_SAMPLE;
      if (fallback) {
        loadRawObject(fallback, '内嵌样例（未取到 samples/checkpoint-traps.json；file:// 打开时属正常）');
      } else {
        $('#verdictCard').innerHTML = `<div class="empty-note"><span class="big">⚠️</span>无法加载 samples/checkpoint-traps.json：${esc(err.message)}<br/>请用「导入 JSON」选择数据文件，或通过本地静态服务器打开本页面。</div>`;
      }
    }
  }

  /* 结构化编辑后的防抖全量重算（满额下也仅数百毫秒） */
  function scheduleRecompute() {
    clearTimeout(App.recomputeTimer);
    updateDataPill(null, true);
    App.recomputeTimer = setTimeout(recompute, 90);
  }

  async function recompute() {
    await nextFrame();
    const rt = {};
    try {
      let a = performance.now();
      const { model, issues } = E.normalize(App.doc);
      rt.normalizeMs = Math.round(performance.now() - a);
      if (!model) {
        showIssues(issues, $('#jsonEditor') ? $('#jsonEditor').value : JSON.stringify(App.doc, null, 2));
        return;
      }
      App.model = model;
      a = performance.now();
      App.sol = E.solve(model);
      rt.solveMs = Math.round(performance.now() - a);
      if (!model.stateById.has(App.query.stateId)) {
        App.query = model.query ? { stateId: model.query.stateId, t: model.query.tickets } : { stateId: model.states[0].id, t: 0 };
      }
      App.play = null;
      App.walk = null;
      hideIssueBanner();
      a = performance.now();
      renderAll();
      rt.renderAllMs = App.renderTotalMs;
      App.recomputeTimings = rt;
      updateDataPill(issues, false);
      $('#engineMeta').textContent = ` 最近一次改动后重算完成（引擎 ${App.sol.stats.elapsedMs} ms；规范化 ${rt.normalizeMs} ms；渲染 ${rt.renderAllMs} ms）`;
      toast('已按当前改动重新求解', 'good');
    } catch (e) {
      console.error(e);
      updateDataPill(null, false);
      toast('重算异常：' + e.message, 'bad');
    }
  }

  /* ================= 渲染：查询栏 / 判定 ================= */

  function renderQuerySelect() {
    const sel = $('#queryState');
    sel.innerHTML = App.model.states
      .map((s) => `<option value="${s.id}"${s.id === App.query.stateId ? ' selected' : ''}>#${s.id} ${esc(s.name)}</option>`)
      .join('');
    $('#queryTickets').value = String(App.query.t);
    renderPips();
  }

  function renderPips() {
    $('#queryPips').innerHTML = Array.from({ length: 8 }, (_, i) =>
      `<span class="pip${i < App.query.t ? ' on' : ''}"></span>`).join('');
  }

  function badgeForOutcome(c) {
    switch (c.kind) {
      case 'goal': return '<span class="badge good">🏁 抵达目标</span>';
      case 'fail-tickets': return '<span class="badge bad">🎫 券不足·直接失败</span>';
      case 'fail-state': return '<span class="badge bad">💀 进入失败状态</span>';
      case 'stall': return '<span class="badge bad">🌀 拖入无保证位置</span>';
      case 'move': return `<span class="badge accent">后续还需 ${c.childDist} 步</span>`;
      default: return '<span class="badge">未知</span>';
    }
  }

  function routeStepHtml(s, idx, total) {
    const cls = s.outcomeKind === 'goal' ? 'terminal-good'
      : (s.outcomeKind === 'fail-tickets' || s.outcomeKind === 'fail-state') ? 'terminal-bad' : '';
    return `<div class="route-step ${cls}">
      <span class="rs-top">第 ${s.step} 步 · 操作 #${s.actionId} · 结果[${s.resultIndex}]</span>
      <span class="rs-state">#${s.toStateId} ${esc(s.toStateName || '')}</span>
      <span class="rs-meta">券 ${s.fromTickets} → ${s.toTickets === null || s.toTickets === undefined ? '—' : s.toTickets}${s.childSteps === null || s.childSteps === undefined ? '' : ` · 余距 ${s.childSteps}`}</span>
    </div>`;
  }

  function renderVerdict() {
    const root = $('#verdictCard');
    const q = currentQuery();
    if (!q) { root.innerHTML = '<div class="empty-note">查询状态无效。</div>'; return; }
    const head = `<div class="v-icon">${q.verdict === 'win' ? '✅' : q.verdict === 'goal' ? '🏁' : q.verdict === 'fail-terminal' ? '💀' : '🪤'}</div>`;
    if (q.verdict === 'goal') {
      root.innerHTML = `<div class="verdict goal">${head}<div class="v-body">
        <h2>已在目标「${esc(q.stateName)}」（#${q.stateId}）· 0 步胜利</h2>
        <p>目标位置零步胜利，不执行其出边；券数 ${q.tickets} 不影响结局。</p>
        <div class="v-actions"><button class="btn sm good" data-goto-tab="strategy">查看策略视图</button></div>
      </div></div>`;
      return;
    }
    if (q.verdict === 'fail-terminal') {
      root.innerHTML = `<div class="verdict failterm">${head}<div class="v-body">
        <h2>查询位置本身是终止失败状态「${esc(q.stateName)}」（#${q.stateId}）</h2>
        <p>failure 列表中的状态进入即失败，其出边不会执行；可在「数据与编辑」中调整 failure / 目标。</p>
        <div class="v-actions"><button class="btn sm" data-goto-tab="data">去调整目标/失败状态</button></div>
      </div></div>`;
      return;
    }
    if (q.verdict === 'win') {
      const route = (q.worstPath || []).map(routeStepHtml).join('');
      root.innerHTML = `<div class="verdict win">${head}<div class="v-body">
        <h2>可保证抵达 · 最坏 <span class="big-steps">${q.steps}</span> 步</h2>
        <p>无论对抗方选择哪个启用结果，都存在策略在 ${q.steps} 步内抵达目标（按最坏分支计）。</p>
        <span class="policy-chip">🎯 本位置选操作 #${q.actionId}（同值按操作编号最小）</span>
        <div class="v-actions">
          <button class="btn sm good" data-goto-tab="strategy">查看保证策略与全分支</button>
          <button class="btn sm" data-goto-tab="play">去玩家演练验证</button>
        </div>
        ${route ? `<div class="route" style="margin-top:12px">${route}</div>` : ''}
      </div></div>`;
      return;
    }
    // lose
    const opCount = (q.counterexamples || []).length;
    const hasFailWitness = (q.counterexamples || []).some((c) => c.witness && c.witness.kind !== 'stall');
    root.innerHTML = `<div class="verdict lose">${head}<div class="v-body">
      <h2>无法保证抵达（软锁风险）</h2>
      <p>状态 #${q.stateId}「${esc(q.stateName)}」持 ${q.tickets} 券时，${opCount === 0 ? '没有可选操作（死路/操作已撤空）' : `每个可选操作都存在一个对抗结果，能直接失败${hasFailWitness ? '或' : ''}把局面拖入无保证的循环/死路`}。日志里走得通不代表玩家一定能回营地。</p>
      <div class="v-actions">
        <button class="btn sm danger" data-goto-tab="counter">查看每个操作的反例并沿走</button>
        <button class="btn sm" data-goto-tab="play">在玩家演练中亲手试</button>
      </div>
    </div></div>`;
  }

  /* ================= 视图：保证策略 ================= */

  function branchRowHtml(b) {
    let badge;
    if (b.kind === 'goal') badge = '<span class="badge good">抵达目标</span>';
    else if (b.kind === 'stall') badge = '<span class="badge bad">无保证位置</span>';
    else if (b.kind === 'fail-tickets' || b.kind === 'fail-state') badge = '<span class="badge bad">失败结局</span>';
    else badge = `<span class="badge accent">余距 ${b.childSteps}</span>`;
    const cost = (b.fromTickets !== null && b.toTickets !== null && b.toTickets !== undefined)
      ? b.fromTickets - b.toTickets : null;
    return `<div class="result-row policy-branch">
      <span class="result-idx">[${b.resultIndex}]</span>
      <span class="result-desc">
        <span class="rd-main">→ #${b.toStateId} ${esc(b.toStateName || '')}</span>
        <span class="rd-sub">操作 #${b.actionId} 的结果 · 耗券 ${cost === null ? '?' : cost} · 落地余券 ${b.toTickets === null || b.toTickets === undefined ? '?' : b.toTickets}</span>
      </span>
      ${badge}
      <span></span>
    </div>`;
  }

  function renderStrategy() {
    const root = $('#strategyPanel');
    if (!App.model) { root.innerHTML = ''; return; }
    const q = currentQuery();
    if (q.verdict === 'goal' || q.verdict === 'fail-terminal') {
      root.innerHTML = `<div class="card"><div class="empty-note"><span class="big">${q.verdict === 'goal' ? '🏁' : '💀'}</span>
        当前查询位置是${q.verdict === 'goal' ? '目标本身（0 步胜利，无需策略）' : '终止失败状态'}。<br/>
        请在上方查询栏选择一个普通状态与券数，或切换到「全图矩阵」点击单元格。</div></div>`;
      return;
    }
    if (q.verdict === 'lose') {
      root.innerHTML = `<div class="card"><div class="empty-note"><span class="big">🪤</span>
        查询起点 #${q.stateId}（${esc(q.stateName)}）@ ${q.tickets} 券<b>没有保证通关策略</b>：
        不存在一个操作能让所有启用结果都通向胜利。<br/>
        请前往「🪤 反例推演」查看每个可选操作的对抗结果，并可沿反例行走、观察循环。
        <div style="margin-top:14px"><button class="btn primary sm" data-goto-tab="counter">打开反例推演</button></div>
      </div></div>`;
      return;
    }
    const reach = q.strategyReach || { nodes: [], branches: [], truncated: false };
    const nodes = reach.nodes.filter((n) => !n.goal).slice(0, 120);
    const nodeCards = nodes.map((n) => {
      const brs = reach.branches.filter((b) => b.fromStateId === n.stateId && b.fromTickets === n.t && b.actionId === n.actionId);
      return `<div class="op-card">
        <div class="op-head">
          <span class="op-title">位置 #${n.stateId} ${esc(n.stateName)} · ${n.t} 券</span>
          <span class="badge good">最坏还需 ${n.steps} 步</span>
          <span class="spacer"></span>
          <span class="policy-chip" style="margin:0">选操作 #${n.actionId}</span>
        </div>
        <div class="op-body">${brs.map(branchRowHtml).join('') || '<div class="small muted">（无分支记录）</div>'}</div>
      </div>`;
    }).join('');
    root.innerHTML = `
      <div class="card">
        <h3>✅ 保证策略 · 查询起点 #${q.stateId} ${esc(q.stateName)} @ ${q.tickets} 券</h3>
        <p class="hint">策略在每个位置选择「最坏分支步数最小」的操作；步数相同则取操作编号更小者。下面的最坏路线由对抗方每步挑选子距离最大的结果，长度恰为 ${q.steps}。</p>
        <div class="flex" style="margin-bottom:6px">
          <span class="policy-chip">第一步：操作 #${q.actionId}</span>
          <span class="badge good">最少保证 ${q.steps} 步</span>
          <span class="badge">覆盖 ${reach.branches.length} 条结果分支${reach.truncated ? '（展示已截断，完整内容见 CSV/报告导出）' : ''}</span>
        </div>
        <h4 style="margin:16px 0 10px;font-size:14px">最坏路线（对抗视角）</h4>
        <div class="route">${(q.worstPath || []).map(routeStepHtml).join('')}</div>
      </div>
      <div class="card">
        <h3>策略闭包：每个决策位置的全部启用结果</h3>
        <p class="hint">所选操作的每个启用结果都必须通向距离严格更小的位置（${q.steps} → 0 逐层递减），所以策略图按距离分层、不含环；这正是“保证”的含义。</p>
        <div class="op-list">${nodeCards || '<div class="empty-note">策略闭包为空。</div>'}</div>
        ${reach.nodes.filter((n) => !n.goal).length > 120 ? `<p class="small muted" style="margin-top:10px">仅展示前 120 个决策位置；完整策略见「导出 → 策略表 CSV / 审计报告 JSON」。</p>` : ''}
      </div>`;
  }

  /* ================= 视图：反例推演 + 行走 ================= */

  function initWalkForQuery() {
    const q = currentQuery();
    const si = App.model.stateById.get(q.stateId);
    App.walk = {
      key: `${q.stateId}@${q.tickets}`,
      startSi: si, startT: q.tickets,
      path: [{ si, t: q.tickets, isStart: true }],
      status: 'walking', // walking | failed | cycle | limit | dead
      loopStart: -1, failReason: '',
    };
    App.walkAuto = false;
  }

  function walkCurrent() {
    const w = App.walk;
    return w.path[w.path.length - 1];
  }

  function walkStep(ai) {
    const w = App.walk;
    if (!w || w.status !== 'walking') return;
    const cur = walkCurrent();
    const res = E.walkWitnessStep(App.model, App.sol, cur.si, cur.t, ai);
    const act = App.model.actions[ai];
    if (!res || res.status === 'no-witness') { w.status = 'dead'; return; }
    if (res.status === 'failed') {
      w.path.push({
        si: cur.si, t: cur.t, terminal: true,
        actionId: act ? act.id : ai, resultIndex: res.witness.resultIndex, kind: res.kind,
        reason: res.terminal.reason,
      });
      w.status = 'failed';
      w.failReason = res.terminal.reason || '该结果直接导致失败';
      App.walkAuto = false;
      renderWalk();
      return;
    }
    const nx = res.next;
    const existing = w.path.findIndex((p) => !p.terminal && p.si === nx.si && p.t === nx.t);
    w.path.push({
      si: nx.si, t: nx.t,
      actionId: act ? act.id : ai, resultIndex: res.witness.resultIndex, kind: res.kind,
    });
    if (existing >= 0) { w.status = 'cycle'; w.loopStart = existing; App.walkAuto = false; }
    else if (w.path.length > 400) { w.status = 'limit'; App.walkAuto = false; }
    renderWalk();
  }

  async function walkAutoRun() {
    const w = App.walk;
    if (!w || w.status !== 'walking') return;
    App.walkAuto = true;
    renderWalkControls();
    while (App.walkAuto && App.walk && App.walk.status === 'walking') {
      const cur = walkCurrent();
      const certs = E.counterexamplesForPosition(App.model, App.sol, cur.si, cur.t);
      const pick = certs.find((c) => c.witness && c.witness.kind === 'stall') || certs.find((c) => c.witness);
      if (!pick) { App.walk.status = 'dead'; break; }
      walkStep(pick.actionIndex);
      await sleep(240);
    }
    App.walkAuto = false;
    renderWalkControls();
  }

  function outcomeText(c) {
    if (c.kind === 'fail-tickets') return `需要 ${c.needed} 券、当前 ${c.tickets} 券 → 直接失败`;
    if (c.kind === 'fail-state') return `进入失败状态 #${c.toStateId} ${esc(c.toName || '')}`;
    if (c.kind === 'goal') return `抵达目标 #${c.toStateId} ${esc(c.toName || '')}`;
    if (c.kind === 'stall') return `进入 #${c.toStateId} ${esc(c.toName || '')}（余券 ${c.tickets}）→ 无保证`;
    return `进入 #${c.toStateId} ${esc(c.toName || '')}（余券 ${c.tickets}），其后最坏 ${c.childDist} 步`;
  }

  function certificateCardHtml(c, capNote) {
    const w = c.witness;
    const rows = c.results.map((r) => {
      const isW = w && w.resultIndex === r.resultIndex;
      return `<div class="result-row ${isW ? 'witness' : ''}">
        <span class="result-idx">[${r.resultIndex}]</span>
        <span class="result-desc"><span class="rd-main">${outcomeText(r)}</span></span>
        ${badgeForOutcome(r)}
        <span></span>
      </div>`;
    }).join('');
    return `<div class="op-card ${w && w.kind !== 'stall' ? 'witness-pick' : ''}">
      <div class="op-head">
        <span class="op-title">操作 #${c.actionId}</span>
        <span class="op-src">位于状态 #${c.sourceStateId} · ${c.enabledResultCount} 个启用结果</span>
        <span class="spacer"></span>
        ${w ? `<span class="badge ${w.kind === 'stall' ? 'warn' : 'bad'}">反例结果 [${w.resultIndex}] · ${w.kind === 'stall' ? '拖住' : '致命'}</span>` : '<span class="badge">无启用结果</span>'}
      </div>
      <div class="op-body">${rows}</div>
    </div>`;
  }

  function renderCounter() {
    const root = $('#counterPanel');
    if (!App.model) { root.innerHTML = ''; return; }
    const q = currentQuery();
    if (!App.walk || App.walk.key !== `${q.stateId}@${q.tickets}`) initWalkForQuery();

    if (q.verdict !== 'lose') {
      root.innerHTML = `<div class="card"><div class="empty-note"><span class="big">${q.verdict === 'win' ? '✅' : q.verdict === 'goal' ? '🏁' : '💀'}</span>
        查询起点 #${q.stateId}@${q.tickets} 当前${q.verdict === 'win' ? `可保证 ${q.steps} 步通关，没有需要追查的反例` : q.verdict === 'goal' ? '就是目标' : '是终止失败状态'}。<br/>
        把查询换成一个「无法保证」的状态与券数后，这里会列出每个可选操作的对抗结果，并支持沿反例行走。
        <div style="margin-top:14px"><button class="btn primary sm" data-goto-tab="strategy">查看保证策略</button></div>
      </div></div>`;
      return;
    }

    const certs = q.counterexamples || [];
    const shown = certs.slice(0, 120);
    root.innerHTML = `
      <div class="card">
        <h3>🪤 查询起点的反例证书 · #${q.stateId} ${esc(q.stateName)} @ ${q.tickets} 券</h3>
        <p class="hint">判定为无保证，意味着玩家在该位置的<b>每个</b>可选操作，对抗方都至少有一个启用结果可以直接令其失败、或把局面拖入另一个无保证位置。下面为每个操作给出一个见证结果（优先致命结果，否则取拖入无保证位置的结果）；这正是“日志能走通 ≠ 能回营地”的具体坏路。</p>
        <div class="op-list">
          ${shown.length ? shown.map((c) => certificateCardHtml(c)).join('') : '<div class="empty-note">该状态没有任何可选操作：无操作或所有操作的结果都被停用（撤空）。这本身就是死路软锁。</div>'}
        </div>
        ${certs.length > 120 ? `<p class="small muted" style="margin-top:10px">证书仅展示前 120 个操作；全部 ${certs.length} 个见「导出 → 当前查询反例 JSON / 全量反例表」。</p>` : ''}
      </div>
      <div class="card">
        <h3>🧭 沿反例走一遍</h3>
        <p class="hint">行走中每一步由你选择操作，系统自动采用该操作的见证结果（对抗方视角）。走到重复位置会明确检出循环——环里没有目标，重复访问不等于通关。</p>
        <div class="flex" style="margin-bottom:14px">
          <button class="btn sm" id="walkReset" data-testid="walk-reset">↺ 重置到查询起点</button>
          <button class="btn sm primary" id="walkAuto" data-testid="walk-auto">▶ 自动沿反例走</button>
          <button class="btn sm danger hidden" id="walkStop">■ 停止自动</button>
          <span id="walkStatus" class="small"></span>
        </div>
        <div class="trail" id="walkTrail"></div>
        <h4 style="margin:18px 0 10px;font-size:14px">当前位置的操作（点击即按见证结果推进）</h4>
        <div class="op-list" id="walkOps"></div>
      </div>`;
    renderWalk();
  }

  function walkTrailHtml() {
    const w = App.walk;
    if (!w) return '';
    return w.path.map((p, i) => {
      if (i === 0) {
        const s = App.model.states[p.si];
        return `<div class="trail-item"><span class="t-no">起点</span><div class="t-body"><b>#${s.id} ${esc(s.name)}</b> · 持券 ${p.t}（查询起点）</div></div>`;
      }
      const s = App.model.states[p.si];
      const loopCls = w.status === 'cycle' && i >= w.loopStart ? ' cycle' : '';
      const cls = p.terminal ? ' failed' : loopCls;
      const kindLabel = p.kind === 'fail-tickets' ? '券不足失败' : p.kind === 'fail-state' ? '失败状态' : p.kind === 'stall' ? '拖入无保证位置' : '推进';
      const locPhrase = p.terminal
        ? `发生于 <b>#${s.id} ${esc(s.name)}</b>（持券 ${p.t}，未再移动）`
        : `→ <b>#${s.id} ${esc(s.name)}</b> · 余券 ${p.t}`;
      return `<div class="trail-item${cls}">
        <span class="t-no">${p.terminal ? '终局' : '第' + i + '步'}</span>
        <div class="t-body">
          选 <b>操作 #${p.actionId}</b>，对抗结果 <b>[${p.resultIndex}]</b>（${kindLabel}）${locPhrase}
          ${p.reason ? `<br/><span style="color:var(--bad)">✖ ${esc(p.reason)}</span>` : ''}
          ${w.status === 'cycle' && i === w.path.length - 1 ? `<br/><span style="color:var(--warn)">🌀 检出循环：已回到之前走过的位置 #${s.id}@${p.t}；该循环内不存在抵达目标的路径。</span>` : ''}
        </div>
      </div>`;
    }).join('');
  }

  function renderWalkControls() {
    const autoBtn = $('#walkAuto'), stopBtn = $('#walkStop'), status = $('#walkStatus');
    if (!autoBtn) return;
    autoBtn.classList.toggle('hidden', App.walkAuto);
    stopBtn.classList.toggle('hidden', !App.walkAuto);
    if (status) {
      const w = App.walk;
      status.innerHTML = w.status === 'failed' ? '<span class="badge bad">已失败</span>'
        : w.status === 'cycle' ? '<span class="badge warn">已进入循环</span>'
        : w.status === 'limit' ? '<span class="badge warn">步数上限</span>'
        : w.status === 'dead' ? '<span class="badge bad">无可用反例操作</span>'
        : App.walkAuto ? '<span class="badge accent"><span class="spin"></span> 自动推演中…</span>'
        : '<span class="badge">行走中</span>';
    }
  }

  function renderWalk() {
    const trail = $('#walkTrail');
    const ops = $('#walkOps');
    if (!trail || !App.walk) return;
    trail.innerHTML = walkTrailHtml();
    trail.scrollTop = trail.scrollHeight;
    renderWalkControls();
    const w = App.walk;
    const cur = walkCurrent();
    if (w.status !== 'walking') {
      ops.innerHTML = `<div class="empty-note">${w.status === 'failed' ? '反例以玩家失败结束。可重置后换一个操作分支再走。'
        : w.status === 'cycle' ? '反例落入循环，继续走只会重复；这正是软锁的形态。可重置或换操作。'
        : w.status === 'dead' ? '当前位置没有可选操作（死路）。' : '已达推演步数上限。'}</div>`;
      return;
    }
    const certs = E.counterexamplesForPosition(App.model, App.sol, cur.si, cur.t);
    const filtered = certs.filter((c) => !App.playFilter || true);
    const shown = filtered.slice(0, 60);
    ops.innerHTML = shown.map((c) => {
      const wit = c.witness;
      return `<div class="op-card">
        <div class="op-head">
          <span class="op-title">操作 #${c.actionId}</span>
          <span class="badge ${wit && wit.kind === 'stall' ? 'warn' : 'bad'}">见证结果 [${wit ? wit.resultIndex : '—'}]</span>
          <span class="spacer"></span>
          <button class="btn sm danger" data-walk-ai="${c.actionIndex}" data-testid="walk-step">沿此反例走 →</button>
        </div>
        <div class="op-body">${wit ? `<div class="result-row ${wit.kind === 'stall' ? '' : 'witness'}"><span class="result-idx">[${wit.resultIndex}]</span>
          <span class="result-desc"><span class="rd-main">${outcomeText(wit.outcome)}</span></span>${badgeForOutcome(wit.outcome)}<span></span></div>` : '<div class="small muted">该操作无启用结果（撤空）</div>'}</div>
      </div>`;
    }).join('') || '<div class="empty-note">当前状态没有可选操作（无操作或结果全部停用）。</div>';
  }

  /* ================= 视图：玩家演练 ================= */

  function ensurePlay() {
    if (!App.play) {
      const q = currentQuery();
      App.play = { si: App.model.stateById.get(q.stateId), t: q.tickets, trail: [], status: 'playing', selectedAi: null, failReason: '' };
    }
  }

  function adversePick(ai) {
    const p = App.play;
    const act = App.model.actions[ai];
    let bestRi = null, bestScore = -1, bestC = null;
    for (const r of act.results) {
      if (!r.enabled) continue;
      const c = E.classifyResult(App.model, App.sol, p.si, p.t, ai, r.index);
      let score;
      if (c.kind === 'fail-tickets' || c.kind === 'fail-state') score = 1e9;
      else if (c.kind === 'stall') score = 1e8;
      else if (c.kind === 'goal') score = 0;
      else score = c.childDist || 0;
      if (score > bestScore) { bestScore = score; bestRi = r.index; bestC = c; }
    }
    return { ri: bestRi, c: bestC };
  }

  function applyPlayResult(ai, ri) {
    const p = App.play;
    if (!p || p.status !== 'playing') return;
    const c = E.classifyResult(App.model, App.sol, p.si, p.t, ai, ri);
    const act = App.model.actions[ai];
    p.trail.push({
      step: p.trail.length + 1, actionId: act.id, resultIndex: ri, kind: c.kind,
      from: { si: p.si, t: p.t },
      to: { si: c.toSi, t: c.tickets, stateId: c.toStateId, name: c.toName },
      message: c.message,
    });
    if (c.kind === 'fail-tickets' || c.kind === 'fail-state') {
      p.status = 'failed'; p.failReason = c.message;
    } else if (c.kind === 'goal') {
      p.status = 'won'; p.si = c.toSi; p.t = c.tickets;
    } else if (c.kind === 'move' || c.kind === 'stall') {
      p.si = c.toSi; p.t = c.tickets;
    }
    p.selectedAi = null;
    renderPlay();
  }

  function renderPlayActions() {
    const list = $('#playActionList');
    const p = App.play;
    if (!list || !p) return;
    const ais = App.sol.actionsByState[p.si].slice();
    const f = App.playFilter.trim().toLowerCase();
    const filtered = f ? ais.filter((ai) => String(App.model.actions[ai].id).includes(f)) : ais;
    const shown = filtered.slice(0, 200);
    list.innerHTML = shown.map((ai) => {
      const a = App.model.actions[ai];
      const en = a.results.filter((r) => r.enabled).length;
      const empty = en === 0;
      return `<button class="op-card op-selectable ${p.selectedAi === ai ? 'selected' : ''}" data-play-ai="${ai}" ${empty ? 'disabled' : ''} data-testid="play-action">
        <span class="op-head">
          <span class="op-title">操作 #${a.id}</span>
          <span class="badge ${empty ? 'bad' : 'accent'}">${en} 启用结果</span>
          ${empty ? '<span class="badge bad">撤空·不可选</span>' : ''}
          <span class="spacer"></span>
          <span class="op-src">源状态 #${a.stateId} ${esc(App.model.states[a.stateSi]?.name || '')}</span>
        </span>
      </button>`;
    }).join('') || '<div class="empty-note">该状态没有操作（死路）。</div>';
    const cnt = $('#playActionCount');
    if (cnt) cnt.textContent = String(ais.length);
    const more = $('#playActionMore');
    if (more) more.textContent = filtered.length > 200 ? `仅显示前 200 个匹配操作，请用筛选缩小范围（匹配 ${filtered.length} 个）。` : '';
  }

  function renderPlay() {
    const root = $('#playPanel');
    if (!App.model) { root.innerHTML = ''; return; }
    ensurePlay();
    const p = App.play;
    const st = App.model.states[p.si];

    const statusBanner = p.status === 'won'
      ? `<div class="play-status won">🏁 抵达目标「${esc(st.name)}」，演练胜利！共用 ${p.trail.length} 步。</div>`
      : p.status === 'failed'
        ? `<div class="play-status failed">💀 ${esc(p.failReason || '玩家失败')}</div>` : '';

    const selected = p.selectedAi !== null ? App.model.actions[p.selectedAi] : null;
    let outcomeHtml = '<div class="empty-note">选择左侧一个可选操作后，这里会列出它的<b>全部启用结果</b>——没有概率，任一个都可能发生。你可以点选具体结果，或用「随机 / 最坏审计」按钮。</div>';
    if (selected) {
      const enabled = selected.results.filter((r) => r.enabled);
      outcomeHtml = `
        <div class="flex" style="margin-bottom:12px">
          <span class="policy-chip">已选操作 #${selected.id}</span>
          <span class="badge">${enabled.length} 个启用结果</span>
          <span style="flex:1"></span>
          <button class="btn sm" id="playRandom" data-testid="play-random">🎲 随机一个结果</button>
          <button class="btn sm danger" id="playWorst" data-testid="play-worst">🔍 最坏结果（审计）</button>
        </div>
        <div class="outcome-grid">
          ${enabled.map((r) => {
            const c = E.classifyResult(App.model, App.sol, p.si, p.t, p.selectedAi, r.index);
            return `<button class="outcome-btn" data-play-result="${r.index}">
              <span class="ob-title"><span>结果[${r.index}] → #${c.toStateId ?? r.toId} ${esc(c.toName || App.model.states[r.toSi]?.name || '?')}</span>${badgeForOutcome(c)}</span>
              <span class="ob-sub">耗券 ${r.cost} · ${esc(c.message || '')}</span>
            </button>`;
          }).join('')}
        </div>`;
    }

    const trailHtml = p.trail.length ? `<div class="trail">${p.trail.map((t) => {
      const cls = t.kind === 'goal' ? 'won' : (t.kind === 'fail-tickets' || t.kind === 'fail-state') ? 'failed' : '';
      return `<div class="trail-item ${cls}"><span class="t-no">第 ${t.step} 步</span><div class="t-body">
        操作 <b>#${t.actionId}</b> → 结果[${t.resultIndex}]：${esc(t.message)}
        <br/><span class="muted small">${t.from ? `#${App.model.states[t.from.si].id}@${t.from.t}券` : ''} → ${t.to && t.to.stateId !== null && t.to.stateId !== undefined ? `#${t.to.stateId} ${esc(t.to.name || '')}@${t.to.tickets}券` : '终局'}</span>
      </div></div>`;
    }).join('')}</div>` : '<p class="small muted">还没有行动。每次选择操作并接受一个结果后，路线会记录在这里。</p>';

    root.innerHTML = `
      <div class="play-stage">
        <div>
          <div class="position-card" data-testid="play-position">
            <div class="small muted">玩家当前位置（玩家可见）</div>
            <div class="pc-state">#${st.id} ${esc(st.name)}</div>
            <div class="pc-id">状态索引 ${p.si} · 数据中状态编号 ${st.id}</div>
            <div class="ticket-pips-large">${Array.from({ length: 8 }, (_, i) => `<span class="pip${i < p.t ? ' on' : ''}"></span>`).join('')}</div>
            <div class="ticket-label">回程券：<b>${p.t} / 7</b> 张${p.t === 0 ? '（任何耗券结果都会直接失败）' : ''}</div>
            ${statusBanner}
            <div class="flex" style="margin-top:14px">
              <button class="btn sm" id="playReset" data-testid="play-reset">↺ 重置到查询起点</button>
            </div>
          </div>
          <div class="card" style="margin-top:16px">
            <h3>行动记录</h3>
            ${trailHtml}
          </div>
        </div>
        <div>
          <div class="card">
            <h3>可选操作 <span class="badge mono" id="playActionCount">0</span></h3>
            <p class="hint">结果全部停用的操作是「撤空操作」，不可选；其余操作点击后展开全部启用结果。</p>
            <div class="editor-toolbar">
              <input type="search" id="playFilter" class="select" placeholder="按操作编号筛选…" value="${esc(App.playFilter)}" style="flex:1;min-width:160px" data-testid="play-filter"/>
            </div>
            <div class="op-list" id="playActionList"></div>
            <p class="small muted" id="playActionMore" style="margin-top:8px"></p>
          </div>
          <div class="card">
            <h3>结果发生</h3>
            ${outcomeHtml}
          </div>
        </div>
      </div>`;
    renderPlayActions();
  }

  /* ================= 视图：全图虚拟矩阵 ================= */

  function heat(d) {
    const maxD = App.matrix.maxD || 1;
    const r = Math.max(0, Math.min(1, d / maxD));
    const hue = Math.round(158 * (1 - r));
    const light = 50 - r * 8;
    return { bg: `hsl(${hue}, 72%, ${light}%)`, fg: light > 56 ? '#101828' : '#ffffff' };
  }

  function renderMatrix() {
    if (!App.model) return;
    const f = ($('#matrixSearch').value || '').trim().toLowerCase();
    const indices = [];
    let maxD = 1;
    for (let si = 0; si < App.model.states.length; si++) {
      const s = App.model.states[si];
      if (!f || String(s.id).includes(f) || s.name.toLowerCase().includes(f)) indices.push(si);
      for (let t = 0; t < 8; t++) {
        const d = App.sol.dist[si * 8 + t];
        if (d !== E.INF && d > maxD) maxD = d;
      }
    }
    App.matrix.indices = indices;
    App.matrix.maxD = maxD;
    $('#matrixCount').textContent = `${indices.length} / ${App.model.states.length} 状态 · 券 0–7`;
    $('#matrixFilterInfo').textContent = f ? `筛选“${f}”：${indices.length} 行` : '';
    $('#matrixPerf').textContent = `矩阵距离最大值 ${maxD} 步`;
    const ROW_H = 34;
    $('#matrixSpacer').style.height = (indices.length * ROW_H) + 'px';
    $('#matrixScroll').scrollTop = 0;
    renderMatrixWindow();
  }

  function matrixRowHtml(si, top) {
    const s = App.model.states[si];
    const cells = [];
    for (let t = 0; t < 8; t++) {
      const p = si * 8 + t;
      const d = App.sol.dist[p];
      let cls = 'm-cell'; let text = '·'; let style = ''; let title = `#${s.id} ${s.name} · ${t} 券`;
      if (App.model.goalSet.has(si)) { cls += ' c-goal'; text = '0'; title += ' · 目标（0 步）'; }
      else if (App.model.failureSet.has(si)) { cls += ' c-fail'; text = 'FAIL'; title += ' · 终止失败状态'; }
      else if (d === E.INF) { cls += ' c-lose'; text = '—'; title += ' · 无法保证抵达（LOSE）'; }
      else {
        cls += ' c-win'; text = String(d);
        const hc = heat(d); style = `background:${hc.bg};color:${hc.fg}`;
        title += ` · 最坏最少 ${d} 步`;
      }
      cells.push(`<button class="${cls}" style="${style}" data-matrix-si="${si}" data-matrix-t="${t}" title="${esc(title)}" data-testid="matrix-cell">${text}</button>`);
    }
    return `<div class="matrix-row" style="top:${top}px">
      <span class="m-label"><span class="ml-id">#${s.id}</span><span class="ml-name">${esc(s.name)}</span></span>
      ${cells.join('')}
    </div>`;
  }

  function renderMatrixWindow() {
    const scroll = $('#matrixScroll');
    const rows = $('#matrixRows');
    if (!scroll || !rows || !App.model) return;
    const ROW_H = 34, OVER = 8;
    const top = scroll.scrollTop;
    const viewH = scroll.clientHeight || 560;
    const start = Math.max(0, Math.floor(top / ROW_H) - OVER);
    const end = Math.min(App.matrix.indices.length, Math.ceil((top + viewH) / ROW_H) + OVER);
    let html = '';
    for (let i = start; i < end; i++) html += matrixRowHtml(App.matrix.indices[i], i * ROW_H);
    rows.innerHTML = html;
  }

  /* ================= 视图：数据与编辑 ================= */

  function statBox(v, l) { return `<div class="stat-box"><div class="sv">${v}</div><div class="sl">${l}</div></div>`; }

  function stateOptionsHtml(selectedId) {
    return App.model.states.map((s) =>
      `<option value="${s.id}"${s.id === selectedId ? ' selected' : ''}>#${s.id} ${esc(s.name)}</option>`).join('');
  }

  function chipHtml(kind, id) {
    const m = App.model;
    const s = m.states[m.stateById.get(id)];
    const label = s ? s.name : '?';
    const btn = kind === 'goal'
      ? `<button data-remove-goal="${id}" title="移除目标">×</button>`
      : `<button data-remove-failure="${id}" title="移除失败状态">×</button>`;
    return `<span class="chip">${kind === 'goal' ? '目标' : '失败'} #${id} ${esc(label)}${btn}</span>`;
  }

  function setStat(id, value) { const el = $('#' + id); if (el) el.textContent = value; }

  // 数据面板外壳（三个各含最多 3 万项的下拉 + 大 JSON 编辑器）每个数据集只构建一次；
  // 编辑触发的重算只更新统计/ chips / 选中值 / 结果列表，避免反复解析数十 MB 文本。
  function renderData() {
    const root = $('#dataPanel');
    if (!App.model) { root.innerHTML = ''; return; }
    if (App.dataShellDoc === App.doc && $('#targetSelect')) {
      App.dataRenderPath = 'dynamic';
      updateDataDynamic();
      return;
    }
    App.dataRenderPath = 'shell';
    App.dataShellDoc = App.doc;
    root.innerHTML = `
      <div class="card">
        <h3>数据集概览（约定上限 30,000 状态 / 80,000 操作 / 240,000 结果，券 0–7）</h3>
        <div class="stat-grid" style="margin-top:12px">
          <div class="stat-box"><div class="sv" id="stat-states"></div><div class="sl">状态 states</div></div>
          <div class="stat-box"><div class="sv" id="stat-actions"></div><div class="sl">操作 actions</div></div>
          <div class="stat-box"><div class="sv" id="stat-results"></div><div class="sl">结果 results</div></div>
          <div class="stat-box"><div class="sv" id="stat-enabled"></div><div class="sl">启用结果</div></div>
          <div class="stat-box"><div class="sv" id="stat-disabled"></div><div class="sl">停用结果</div></div>
          <div class="stat-box"><div class="sv" id="stat-empty"></div><div class="sl">撤空操作（结果全停用）</div></div>
          <div class="stat-box"><div class="sv" id="stat-ms"></div><div class="sl">引擎求解耗时</div></div>
        </div>
      </div>

      <div class="grid-2">
        <div class="card">
          <h3>🎯 目标与终止失败</h3>
          <p class="hint">改主目标会立即全量重算。抵达 goals 中任一状态即胜利（零步、不执行其出边）；failure 状态进入即终止失败，二者不可重叠。</p>
          <label class="small muted" for="targetSelect">主目标（单目标快捷切换）</label>
          <select id="targetSelect" class="select" style="width:100%;margin:6px 0 14px" data-testid="target-select">${stateOptionsHtml(App.doc.goals[0])}</select>

          <div class="small muted" style="margin-bottom:6px">额外目标（抵达任一也胜利）</div>
          <div class="chip-row" id="goalChips" style="margin-bottom:10px"></div>
          <div class="state-chip-add" style="margin-bottom:18px">
            <select id="addGoalSelect" class="select" style="flex:1;min-width:160px">${stateOptionsHtml(null)}</select>
            <button class="btn sm" id="addGoalBtn">＋ 添加目标</button>
          </div>

          <div class="small muted" style="margin-bottom:6px">终止失败状态 failure</div>
          <div class="chip-row" id="failureChips" style="margin-bottom:10px"></div>
          <div class="state-chip-add">
            <select id="addFailureSelect" class="select" style="flex:1;min-width:160px">${stateOptionsHtml(null)}</select>
            <button class="btn sm danger" id="addFailureBtn">＋ 添加失败状态</button>
          </div>
        </div>

        <div class="card">
          <h3>🔌 结果启用开关</h3>
          <p class="hint">勾选/取消立即重算。停用结果等于把它移出“所有可能发生”的对抗集合（what-if 实验）；<b>券不足的坏结果在原始数据中是启用的，审计不会自动删除它</b>。</p>
          <div class="editor-toolbar">
            <input type="search" id="actionSearch" class="select" placeholder="按操作编号 / 源状态名筛选…" value="${esc(App.editor.filter)}" style="flex:1;min-width:200px" data-testid="action-search" />
            <span class="badge mono" id="editorPageInfo"></span>
          </div>
          <div class="op-list" id="resultEditorList"></div>
          <div class="pager">
            <button class="btn sm" id="editorPrev">← 上一页</button>
            <span class="small muted" id="editorPageLabel"></span>
            <button class="btn sm" id="editorNext">下一页 →</button>
          </div>
        </div>
      </div>

      <div class="card">
        <h3>📝 原始 JSON 编辑 / 坏引用定位</h3>
        <p class="hint">直接修改文本后点「应用 JSON 修改」：先解析、再逐条校验（坏目标引用会定位到 操作编号 + 结果下标 + JSON 路径）。<b>校验失败时不会替换当前数据，页面继续显示上一次有效结果</b>，错误可点「定位」跳到对应 JSON 区间。</p>
        <div class="flex" style="margin-bottom:10px">
          <button class="btn primary sm" id="applyJsonBtn" data-testid="apply-json">应用 JSON 修改</button>
          <button class="btn sm" id="loadJsonBtn" data-testid="load-json">载入/刷新 JSON 文本</button>
          <button class="btn sm" id="formatJsonBtn">格式化 JSON</button>
          <button class="btn sm" id="reloadSampleBtn">重新加载 samples/checkpoint-traps.json</button>
          <span class="small muted" id="jsonDirtyHint"></span>
        </div>
        <textarea id="jsonEditor" class="json-editor" spellcheck="false" data-testid="json-editor" placeholder="点击「载入/刷新 JSON 文本」查看当前数据；也可直接粘贴 JSON 后点「应用 JSON 修改」。"></textarea>
      </div>`;
    // 小数据自动填入；满额大数据按需载入（可见 textarea 布局百万行会显著拖慢）
    const ta = $('#jsonEditor');
    App.jsonDirty = false;
    App.jsonLoaded = false;
    const pretty = JSON.stringify(App.doc, null, 2);
    if (pretty.length <= JSON_AUTOLOAD_LIMIT && ta) {
      ta.value = pretty;
      App.jsonLoaded = true;
    } else if (ta) {
      ta.placeholder = `当前数据美化后约 ${(pretty.length / 1048576).toFixed(1)} MB，已跳过自动填充；点「载入/刷新 JSON 文本」按需查看。`;
    }
    updateDataDynamic();
  }

  function updateDataDynamic() {
    if (!App.model) return;
    const dt = {};
    let t = performance.now();
    const c = App.model.counts;
    setStat('stat-states', c.states.toLocaleString());
    setStat('stat-actions', c.actions.toLocaleString());
    setStat('stat-results', c.results.toLocaleString());
    setStat('stat-enabled', c.enabledResults.toLocaleString());
    setStat('stat-disabled', c.disabledResults.toLocaleString());
    setStat('stat-empty', c.emptyActions.toLocaleString());
    const ms = App.sol.stats.elapsedMs;
    setStat('stat-ms', ms < 0.5 ? '<1 ms' : ms + ' ms');
    dt.stats = Math.round(performance.now() - t); t = performance.now();

    const goalChips = $('#goalChips');
    if (goalChips) goalChips.innerHTML = App.doc.goals.map((id) => chipHtml('goal', id)).join('');
    const failureChips = $('#failureChips');
    if (failureChips) {
      failureChips.innerHTML = (App.doc.failure || []).map((id) => chipHtml('failure', id)).join('')
        || '<span class="small muted">无</span>';
    }
    const ts = $('#targetSelect');
    if (ts) ts.value = String(App.doc.goals[0]);
    dt.chips = Math.round(performance.now() - t); t = performance.now();

    // JSON 编辑器是手动视图：结构化重算不回写大文本框（满额时可见 textarea
    // 布局百万行会卡顿）；仅在提示区说明快照是否过期。
    const hint = $('#jsonDirtyHint');
    if (App.jsonDirty) {
      if (hint) hint.textContent = '● JSON 有未应用的修改（应用后生效）';
    } else if (App.jsonLoaded) {
      if (hint) hint.textContent = 'JSON 为上次载入的快照，结构化改动后请点「载入/刷新 JSON 文本」';
    } else if (hint) {
      hint.textContent = '';
    }
    dt.jsonSync = Math.round(performance.now() - t); t = performance.now();
    renderResultEditorList();
    dt.resultList = Math.round(performance.now() - t);
    App.dynamicTimings = dt;
  }

  function actionEditorCard(ai) {
    const a = App.model.actions[ai];
    const st = App.model.states[a.stateSi];
    const en = a.results.filter((r) => r.enabled).length;
    return `<div class="op-card">
      <div class="op-head">
        <span class="op-title">操作 #${a.id}</span>
        <span class="op-src">源状态 #${a.stateId} ${esc(st ? st.name : '（引用坏）')}</span>
        <span class="badge ${en ? 'accent' : 'warn'}">${en}/${a.results.length} 启用</span>
        ${en === 0 ? '<span class="badge bad">撤空 · 不可选</span>' : ''}
      </div>
      <div class="op-body">
        ${a.results.map((r) => `<div class="result-row">
          <span class="result-idx">[${r.index}]</span>
          <span class="result-desc">
            <span class="rd-main">→ 状态 #${r.toId === null ? '?' : r.toId} ${esc(r.toSi >= 0 ? App.model.states[r.toSi].name : '（坏引用）')}</span>
            <span class="rd-sub">耗券 ${r.cost}${r.cost > 7 ? ' · 超过 7 券上限，恒券不足' : ''} · 结果按操作内下标定位</span>
          </span>
          <span class="badge ${r.enabled ? 'good' : ''}" style="${r.enabled ? '' : 'background:var(--panel-3);color:var(--text-faint)'}">${r.enabled ? '启用' : '停用'}</span>
          <label class="enable"><input type="checkbox" data-result-toggle data-ai="${ai}" data-ri="${r.index}" ${r.enabled ? 'checked' : ''} data-testid="result-enabled" aria-label="切换操作#${a.id}结果[${r.index}]启用"/>开关</label>
        </div>`).join('') || '<div class="small muted">该操作 results 为空（撤空操作）。</div>'}
      </div>
    </div>`;
  }

  function renderResultEditorList() {
    const list = $('#resultEditorList');
    if (!list || !App.model) return;
    const f = App.editor.filter.trim().toLowerCase();
    let ais = App.model.actions.map((_, i) => i);
    if (f) {
      ais = ais.filter((ai) => {
        const a = App.model.actions[ai];
        const sn = a.stateSi >= 0 ? App.model.states[a.stateSi].name.toLowerCase() : '';
        return String(a.id).includes(f) || sn.includes(f) || String(a.stateId).includes(f);
      });
    }
    const ps = App.editor.pageSize;
    const pages = Math.max(1, Math.ceil(ais.length / ps));
    App.editor.page = Math.max(0, Math.min(App.editor.page, pages - 1));
    const slice = ais.slice(App.editor.page * ps, (App.editor.page + 1) * ps);
    const info = $('#editorPageInfo'); if (info) info.textContent = `${ais.length} 个操作`;
    const label = $('#editorPageLabel'); if (label) label.textContent = `第 ${App.editor.page + 1} / ${pages} 页（每页 ${ps}）`;
    const prev = $('#editorPrev'), next = $('#editorNext');
    if (prev) prev.disabled = App.editor.page === 0;
    if (next) next.disabled = App.editor.page >= pages - 1;
    list.innerHTML = slice.map(actionEditorCard).join('') || '<div class="empty-note">没有匹配的操作。</div>';
  }

  function renderAll() {
    if (!App.model) return;
    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    App.renderTimings = {};
    const mark = (name, fn) => {
      const a = performance.now();
      try { fn(); } finally { App.renderTimings[name] = Math.round(performance.now() - a); }
    };
    mark('querySelect', renderQuerySelect);
    mark('verdict', renderVerdict);
    mark('strategy', renderStrategy);
    mark('counter', renderCounter);
    mark('play', renderPlay);
    mark('matrix', renderMatrix);
    mark('data', renderData);
    App.renderTotalMs = Math.round(performance.now() - t0);
  }

  function switchTab(name) {
    App.tab = name;
    $$('.tab-btn').forEach((b) => {
      const on = b.dataset.tab === name;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    $$('.panel').forEach((p) => p.classList.toggle('active', p.id === 'panel-' + name));
    if (name === 'matrix') requestAnimationFrame(renderMatrixWindow);
    if (name === 'counter') renderWalk();
    if (name === 'play') renderPlay();
  }

  /* ================= 导出 ================= */

  function doExport(kind) {
    if (!App.model) { toast('数据尚未加载', 'bad'); return; }
    const q = currentQuery();
    const stamp = `state${q.stateId}-t${q.tickets}`;
    try {
      if (kind === 'strategy-csv') {
        download(`strategy-${stamp}.csv`, E.strategyCsv(App.model, App.sol), 'text/csv');
        toast('已导出策略表 CSV（全量 状态×券数）', 'good');
      } else if (kind === 'steps-csv') {
        download(`steps-matrix-${stamp}.csv`, E.stepsMatrixCsv(App.model, App.sol), 'text/csv');
        toast('已导出步数矩阵 CSV', 'good');
      } else if (kind === 'ce-query') {
        download(`counterexamples-${stamp}.json`, JSON.stringify({
          format: 'checkpoint-trap-audit/counterexamples-query/v1',
          query: q,
        }, null, 2));
        toast('已导出当前查询反例证书 JSON', 'good');
      } else if (kind === 'ce-all') {
        const rows = E.counterexamplesAll(App.model, App.sol);
        download('counterexamples-all.json', JSON.stringify({
          format: 'checkpoint-trap-audit/counterexamples-all/v1',
          schema: ['stateId', 'tickets', 'actionId', 'resultIndex', 'kind', 'toStateId', 'toTickets'],
          count: rows.length, rows,
        }));
        toast(`已导出全量反例表（${rows.length} 条见证）`, 'good');
      } else if (kind === 'report') {
        const report = E.buildReport(App.model, App.sol, App.query.stateId, App.query.t);
        download(`audit-report-${stamp}.json`, JSON.stringify(report, null, 2));
        toast('已导出审计报告 JSON（含策略全表与当前反例）', 'good');
      }
    } catch (e) {
      console.error(e);
      toast('导出失败：' + e.message, 'bad');
    }
    $('#exportMenu').classList.remove('open');
    $('#exportBtn').setAttribute('aria-expanded', 'false');
  }

  /* ================= 事件绑定 ================= */

  function bindEvents() {
    // 主题
    const root = document.documentElement;
    let theme = 'dark';
    try { theme = localStorage.getItem('cta-theme') || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'); } catch (e) {}
    root.dataset.theme = theme;
    $('#themeToggle').textContent = theme === 'light' ? '☀️' : '🌙';
    $('#themeToggle').addEventListener('click', () => {
      theme = root.dataset.theme === 'light' ? 'dark' : 'light';
      root.dataset.theme = theme;
      $('#themeToggle').textContent = theme === 'light' ? '☀️' : '🌙';
      try { localStorage.setItem('cta-theme', theme); } catch (e) {}
    });

    // 导入
    $('#importBtn').addEventListener('click', () => $('#fileInput').click());
    $('#fileInput').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) file.text().then((t) => handleText(t, file.name)).catch((err) => toast('读取文件失败：' + err.message, 'bad'));
      e.target.value = '';
    });

    // 拖拽导入
    const overlay = $('#dropOverlay');
    let dragDepth = 0;
    window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; overlay.classList.add('show'); });
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('dragleave', (e) => { e.preventDefault(); dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) overlay.classList.remove('show'); });
    window.addEventListener('drop', (e) => {
      e.preventDefault(); dragDepth = 0; overlay.classList.remove('show');
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) file.text().then((t) => handleText(t, file.name)).catch((err) => toast('读取文件失败：' + err.message, 'bad'));
    });

    // 导出菜单
    const menu = $('#exportMenu');
    $('#exportBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      const open = menu.classList.toggle('open');
      $('#exportBtn').setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    menu.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-export]');
      if (btn) doExport(btn.dataset.export);
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.menu-wrap')) { menu.classList.remove('open'); $('#exportBtn').setAttribute('aria-expanded', 'false'); }
    });

    // Tabs
    $$('.tab-btn').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));

    // 查询控件
    $('#queryState').addEventListener('change', (e) => {
      App.query.stateId = Number(e.target.value);
      App.walk = null;
      App.play = null;
      renderVerdict(); renderStrategy(); renderCounter();
    });
    $('#queryTickets').addEventListener('change', (e) => {
      App.query.t = Number(e.target.value);
      renderPips();
      App.walk = null;
      App.play = null;
      renderVerdict(); renderStrategy(); renderCounter();
    });

    // 判定卡片内的跳转
    $('#verdictCard').addEventListener('click', (e) => {
      const b = e.target.closest('[data-goto-tab]');
      if (b) switchTab(b.dataset.gotoTab);
    });

    // 问题横幅
    $('#issueList').addEventListener('click', (e) => {
      const b = e.target.closest('[data-locate-issue]');
      if (!b) return;
      const it = App.issues[Number(b.dataset.locateIssue)];
      locateIssue(it);
    });
    $('#issueLocateAll').addEventListener('click', () => App.issues[0] && locateIssue(App.issues[0]));
    $('#issueClose').addEventListener('click', () => $('#issueBanner').classList.remove('show'));

    // 反例面板（事件委托）
    $('#counterPanel').addEventListener('click', (e) => {
      const stepBtn = e.target.closest('[data-walk-ai]');
      if (stepBtn) { walkStep(Number(stepBtn.dataset.walkAi)); return; }
      if (e.target.closest('#walkReset')) { App.walk = null; renderCounter(); return; }
      if (e.target.closest('#walkAuto')) { walkAutoRun(); return; }
      if (e.target.closest('#walkStop')) { App.walkAuto = false; return; }
      const goto = e.target.closest('[data-goto-tab]');
      if (goto) switchTab(goto.dataset.gotoTab);
    });

    // 玩家演练面板（事件委托）
    $('#playPanel').addEventListener('click', (e) => {
      const aiBtn = e.target.closest('[data-play-ai]');
      if (aiBtn && !aiBtn.disabled) { App.play.selectedAi = Number(aiBtn.dataset.playAi); renderPlay(); return; }
      const resBtn = e.target.closest('[data-play-result]');
      if (resBtn && App.play && App.play.selectedAi !== null) { applyPlayResult(App.play.selectedAi, Number(resBtn.dataset.playResult)); return; }
      if (e.target.closest('#playRandom') && App.play && App.play.selectedAi !== null) {
        const ai = App.play.selectedAi;
        const enabled = App.model.actions[ai].results.filter((r) => r.enabled);
        const r = enabled[Math.floor(Math.random() * enabled.length)];
        applyPlayResult(ai, r.index); return;
      }
      if (e.target.closest('#playWorst') && App.play && App.play.selectedAi !== null) {
        const pick = adversePick(App.play.selectedAi);
        if (pick.ri !== null) applyPlayResult(App.play.selectedAi, pick.ri);
        return;
      }
      if (e.target.closest('#playReset')) {
        const q = currentQuery();
        App.play = { si: App.model.stateById.get(q.stateId), t: q.tickets, trail: [], status: 'playing', selectedAi: null, failReason: '' };
        renderPlay(); return;
      }
    });
    $('#playPanel').addEventListener('input', (e) => {
      if (e.target.id === 'playFilter') { App.playFilter = e.target.value; renderPlayActions(); }
    });

    // 矩阵
    $('#matrixSearch').addEventListener('input', () => renderMatrix());
    $('#matrixScroll').addEventListener('scroll', () => {
      if (App.matrix.raf) return;
      App.matrix.raf = requestAnimationFrame(() => { App.matrix.raf = 0; renderMatrixWindow(); });
    });
    $('#matrixRows').addEventListener('click', (e) => {
      const cell = e.target.closest('[data-matrix-si]');
      if (!cell) return;
      const si = Number(cell.dataset.matrixSi);
      const t = Number(cell.dataset.matrixT);
      const stateId = App.model.states[si].id;
      App.query = { stateId, t };
      App.walk = null;
      App.play = null;
      renderQuerySelect(); renderVerdict(); renderStrategy(); renderCounter();
      switchTab('strategy');
      toast(`已查询 #${stateId} ${App.model.states[si].name} · ${t} 券`);
    });

    // 数据面板（事件委托：开关、目标、分页、JSON）
    $('#dataPanel').addEventListener('change', (e) => {
      const tog = e.target.closest('[data-result-toggle]');
      if (tog) {
        const ai = Number(tog.dataset.ai), ri = Number(tog.dataset.ri);
        App.doc.actions[ai].results[ri][2] = tog.checked;
        scheduleRecompute();
        return;
      }
      if (e.target.id === 'targetSelect') {
        const id = Number(e.target.value);
        App.doc.goals = [id];
        if (Array.isArray(App.doc.failure)) App.doc.failure = App.doc.failure.filter((f) => f !== id);
        scheduleRecompute();
      }
    });
    $('#dataPanel').addEventListener('click', (e) => {
      const removeGoal = e.target.closest('[data-remove-goal]');
      if (removeGoal) {
        const id = Number(removeGoal.dataset.removeGoal);
        if (App.doc.goals.length <= 1) { toast('至少保留一个目标状态', 'bad'); return; }
        App.doc.goals = App.doc.goals.filter((g) => g !== id);
        scheduleRecompute(); return;
      }
      const removeFailure = e.target.closest('[data-remove-failure]');
      if (removeFailure) {
        const id = Number(removeFailure.dataset.removeFailure);
        App.doc.failure = (App.doc.failure || []).filter((f) => f !== id);
        scheduleRecompute(); return;
      }
      if (e.target.closest('#addGoalBtn')) {
        const sel = $('#addGoalSelect'); const id = Number(sel.value);
        if (App.doc.goals.includes(id)) { toast('该状态已是目标'); return; }
        App.doc.goals.push(id);
        if (Array.isArray(App.doc.failure)) App.doc.failure = App.doc.failure.filter((f) => f !== id);
        scheduleRecompute(); return;
      }
      if (e.target.closest('#addFailureBtn')) {
        const sel = $('#addFailureSelect'); const id = Number(sel.value);
        if ((App.doc.failure || []).includes(id)) { toast('该状态已在 failure 列表'); return; }
        if (App.doc.goals.includes(id)) { toast('该状态是目标，不能同时作为失败状态；请先用主目标切换', 'bad'); return; }
        App.doc.failure = (App.doc.failure || []).concat(id);
        scheduleRecompute(); return;
      }
      if (e.target.closest('#editorPrev')) { App.editor.page--; renderResultEditorList(); return; }
      if (e.target.closest('#editorNext')) { App.editor.page++; renderResultEditorList(); return; }
      if (e.target.closest('#loadJsonBtn')) {
        const ta = $('#jsonEditor');
        const btn = $('#loadJsonBtn');
        if (!ta || !btn) return;
        const oldLabel = btn.textContent;
        btn.disabled = true; btn.textContent = '载入中…';
        setTimeout(() => {
          try {
            const pretty = JSON.stringify(App.doc, null, 2);
            ta.value = pretty;
            App.jsonLoaded = true; App.jsonDirty = false;
            const hint = $('#jsonDirtyHint');
            if (hint) hint.textContent = `已载入当前数据（美化后 ${(pretty.length / 1048576).toFixed(1)} MB）；修改后请点「应用 JSON 修改」`;
            toast(`已载入 JSON 文本（${(pretty.length / 1048576).toFixed(1)} MB）`);
          } catch (err) {
            toast('载入 JSON 失败：' + err.message, 'bad');
          } finally {
            btn.disabled = false; btn.textContent = oldLabel;
          }
        }, 30);
        return;
      }
      if (e.target.closest('#applyJsonBtn')) {
        const text = $('#jsonEditor').value;
        App.jsonDirty = true; // 成功应用后 renderData 外壳重建会复位
        handleText(text, 'JSON 编辑器手动应用');
        return;
      }
      if (e.target.closest('#formatJsonBtn')) {
        const ta = $('#jsonEditor');
        const parsed = E.parseJsonText(ta.value);
        if (parsed.error) { toast('JSON 语法错误，无法格式化：' + parsed.error.message, 'bad'); return; }
        ta.value = JSON.stringify(parsed.raw, null, 2);
        App.jsonDirty = true;
        const hint = $('#jsonDirtyHint'); if (hint) hint.textContent = '● JSON 有未应用的修改（应用后生效）';
        toast('已格式化（尚未应用）');
        return;
      }
      if (e.target.closest('#reloadSampleBtn')) { initialLoad(); return; }
    });
    $('#dataPanel').addEventListener('input', (e) => {
      if (e.target.id === 'actionSearch') { App.editor.filter = e.target.value; App.editor.page = 0; renderResultEditorList(); }
      if (e.target.id === 'jsonEditor') { App.jsonDirty = true; const hint = $('#jsonDirtyHint'); if (hint) hint.textContent = '● JSON 有未应用的修改（应用后生效）'; }
    });
  }

  function locateIssue(it) {
    switchTab('data');
    const ta = $('#jsonEditor');
    if (!ta) return;
    if (App.draftText) ta.value = App.draftText;
    App.jsonDirty = true;
    const hint = $('#jsonDirtyHint'); if (hint) hint.textContent = '● JSON 有未应用的修改（应用后生效）';
    ta.classList.add('locate-flash');
    setTimeout(() => ta.classList.remove('locate-flash'), 1800);
    const text = ta.value;
    let start = -1, end = -1;
    const loc = it.loc || {};
    if (typeof loc.offset === 'number' && loc.offset >= 0) { start = loc.offset; end = Math.min(text.length, loc.offset + 1); }
    else if (loc.path) {
      const r = E.locateJsonPath(text, loc.path);
      if (r) { start = r.start; end = r.end; }
    }
    if (start >= 0) {
      ta.focus();
      ta.setSelectionRange(start, end);
      const line = text.slice(0, start).split('\n').length;
      ta.scrollTop = Math.max(0, (line - 3) * 21);
    } else {
      ta.focus();
      ta.scrollTop = 0;
    }
  }

  /* ================= 启动 ================= */
  bindEvents();
  initialLoad();
})();
