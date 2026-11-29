'use strict';
/*
 * 连段取消核对 · 页面控制
 * 依赖 combo-engine.js（window.ComboEngine）。所有重放/解释都由引擎完成，页面只做呈现。
 */
(function () {
  const E = window.ComboEngine;
  if (!E) { document.body.innerHTML = '<p style="padding:20px;color:#e5534b">combo-engine.js 未加载。</p>'; return; }

  const $ = (s) => document.querySelector(s);

  // 与 samples/combo-cancel.json 完全一致的内置样例（file:// 下也能直接演示）
  const SAMPLE = {
    rules: '输入数组第一项是第1拍，null为无键，数组外为无键。初始招式从局部帧0开始，初态无缓存、未命中、无停顿。命中从本次入招起记，换招清该招命中标志，不清累计命中数。无取消则局部帧加一，到长度回待机；仅命中帧才启动停顿。键序按keys数组。',
    keys: [1, 2], bufferLife: 3, idle: 0, start: 0,
    moves: [
      { id: 0, length: 1, hitFrame: null, freeze: 0, windows: [{ key: 1, from: 0, to: 0, hitOnly: false, target: 1 }] },
      { id: 1, length: 4, hitFrame: 1, freeze: 2, windows: [{ key: 2, from: 1, to: 2, hitOnly: true, target: 2 }] },
      { id: 2, length: 3, hitFrame: 0, freeze: 0, windows: [] },
    ],
    inputs: [1, null, 2, null, null, null],
    goal: { move: 2, minHits: 2 },
  };

  // ---------------- 应用状态 ----------------
  const state = {
    scenario: null,          // 原始场景对象
    model: null,             // 编译后的场景
    inputs: [],              // 当前输入（键值或 null），与逐拍表第一项对应第 1 拍
    trace: [],               // 重放结果
    selectedBeat: null,      // 右栏未取消原因所选拍（从 1 起）
    result: null,            // 最近一次搜索结果
    resultStatus: null,      // 'found' | 'none' | 'limit' | 'error'
    search: null,            // 正在运行的搜索 { it, timer/raf, cancelled }
    isSample: true,
  };

  // ---------------- 小工具 ----------------
  function esc(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }
  function keyLabel(v) { return v === null || v === undefined ? '无键' : String(v); }
  function clone(x) { return JSON.parse(JSON.stringify(x)); }

  // ---------------- 重放 ----------------
  function replay() {
    state.trace = E.simulate(state.model, state.inputs);
  }

  // ---------------- 场景渲染 ----------------
  function renderScene() {
    const s = state.scenario, m = state.model;
    $('#sampleBadge').textContent = state.isSample ? '样例' : '导入';
    const keyNames = s.keys.map((k, i) => '键' + (i + 1) + '=' + k).join(' · ');
    $('#sceneInfo').innerHTML =
      kv('招式', s.moves.length + ' 个（id ' + s.moves.map((x) => x.id).join(', ') + '）') +
      kv('键', keyNames) +
      kv('缓存寿命', s.bufferLife + ' 拍（含冻结拍）') +
      kv('初始 / 待机', '招式 ' + s.start + ' · 招式 ' + s.idle) +
      kv('输入', state.inputs.length + ' 拍') +
      kv('目标', '招式 ' + s.goal.move + ' · 累计命中 ≥ ' + s.goal.minHits);
    renderMoves();
    renderGoalControls();
    $('#keysHint').innerHTML = '键位：' + s.keys.map((k, i) =>
      '<kbd>' + (i + 1) + '</kbd>→' + k).join('　') + '　<kbd>0</kbd>→无键';
  }
  function kv(k, v) { return '<div class="k">' + esc(k) + '</div><div class="v">' + esc(v) + '</div>'; }

  function renderMoves() {
    const s = state.scenario;
    const goalMove = Number($('#goalMove').value);
    const html = s.moves.map((mv) => {
      const tags = [];
      if (mv.id === s.start) tags.push('初始');
      if (mv.id === s.idle) tags.push('待机');
      if (mv.id === s.goal.move) tags.push('目标');
      const wins = (mv.windows || []).map((w) => {
        const ho = w.hitOnly ? ' <span class="c-cancel">命中限定</span>' : '';
        return '<div class="win">键 <b>' + w.key + '</b> 帧 ' + w.from + '–' + w.to +
          ' → 招式 ' + w.target + ho + '</div>';
      }).join('');
      return '<div class="move' + (mv.id === goalMove ? ' goal' : '') + '">' +
        '<div class="mhead"><span class="mid">招式 ' + mv.id + '</span>' +
        '<span class="mtag">长 ' + mv.length + ' 帧 · 命中帧 ' +
        (mv.hitFrame === null || mv.hitFrame === undefined ? '—' : mv.hitFrame) +
        ' · 停顿 ' + (mv.freeze || 0) + '</span>' +
        '<span class="pref">' + tags.join(' / ') + '</span></div>' +
        (wins || '<div class="win">（无取消窗）</div>') + '</div>';
    }).join('');
    $('#moveList').innerHTML = html;
  }

  function renderGoalControls() {
    const s = state.scenario;
    const sel = $('#goalMove');
    sel.innerHTML = s.moves.map((m) => '<option value="' + m.id + '">' + m.id + '</option>').join('');
    sel.value = String(s.goal.move);
    const gh = $('#goalHits');
    gh.min = 1;
    gh.value = s.goal.minHits;
  }

  // ---------------- 逐拍表 ----------------
  function renderTrace() {
    const s = state.scenario;
    const m = state.model;
    const tbody = $('#traceBody');
    const beats = state.inputs.length;
    $('#traceBadge').textContent = beats + ' 拍';

    const parts = [];
    // 第 0 拍：初态
    const st0 = state.trace[0].state;
    parts.push(rowHtml(0, st0, null, state.trace[0].goalMet));
    for (let b = 1; b <= beats; b++) {
      const t = state.trace[b];
      parts.push(rowHtml(b, t.state, t.info, t.goalMet));
    }
    tbody.innerHTML = parts.join('');

    // 选择状态高亮
    if (state.selectedBeat !== null) {
      const tr = tbody.querySelector('tr[data-beat="' + state.selectedBeat + '"]');
      if (tr) tr.style.outline = '2px solid var(--accent)';
    }
  }

  function rowHtml(beat, st, info, goalMet) {
    const s = state.scenario;
    const classes = [];
    if (info && info.frozen) classes.push('frozen');
    if (info && info.cancelled) classes.push('cancelled');
    if (goalMet) classes.push('goalrow');
    if (beat === state.selectedBeat) classes.push('sel');

    // 输入
    let inputCell, statusCell, hitCell, hitTotal;
    if (beat === 0) {
      inputCell = '<span class="c-dim">—</span>';
    } else {
      const val = state.inputs[beat - 1];
      inputCell = inputSelect(beat, val);
    }

    // 缓存
    let bufCell;
    if (st.bufKey === null) bufCell = '<span class="c-dim">—</span>';
    else {
      const maxAge = Math.max(1, s.bufferLife);
      let bars = '';
      for (let a = 0; a < maxAge; a++) bars += '<i class="' + (a < st.bufAge ? 'on' : '') + '"></i>';
      // 缓存键显示为键序号 + 值
      const idx = s.keys.indexOf(st.bufKey);
      bufCell = '<span class="c-cancel">' + esc(st.bufKey) + '</span>' +
        '<span class="c-dim"> / ' + (idx >= 0 ? '键' + (idx + 1) : '?') + '</span>' +
        ' <span class="agebar" title="年龄 ' + st.bufAge + '/' + s.bufferLife + '">' + bars + '</span>';
    }

    // 招式·帧
    const moveCell = '<span class="c-ok">招式 ' + st.move + '</span><span class="c-dim"> · 帧 ' + st.frame + '</span>';

    // 命中
    if (beat === 0) { hitCell = '<span class="c-dim">—</span>'; hitTotal = '<span class="c-dim">0</span>'; }
    else if (info && info.hit) {
      hitCell = '<span class="tag hit">命中帧 ' + info.hitFrame + '</span>';
      hitTotal = '<span class="c-hit">' + st.hits + '</span>';
    } else {
      hitCell = '<span class="c-dim">—</span>';
      hitTotal = String(st.hits);
    }

    // 本拍结果
    statusCell = info ? statusCellHtml(info, st) : '<span class="c-dim">初态</span>';

    return '<tr data-beat="' + beat + '" class="' + classes.join(' ') + '">' +
      '<td class="beat">' + beat + '</td>' +
      '<td>' + inputCell + '</td>' +
      '<td>' + bufCell + '</td>' +
      '<td>' + moveCell + '</td>' +
      '<td>' + hitCell + '</td>' +
      '<td>' + hitTotal + '</td>' +
      '<td>' + statusCell + '</td>' +
      '</tr>';
  }

  function inputSelect(beat, val) {
    const s = state.scenario;
    const opts = ['<option value="null"' + (val === null ? ' selected' : '') + '>无键</option>'];
    s.keys.forEach((k) => {
      opts.push('<option value="' + k + '"' + (val === k ? ' selected' : '') + '>键 ' + k + '</option>');
    });
    return '<select class="select-in" data-beat="' + beat + '">' + opts.join('') + '</select>';
  }

  function statusCellHtml(info, st) {
    const tags = [];
    if (info.frozen) {
      tags.push('<span class="tag frozen">冻结</span>');
      if (info.keyExpired) tags.push('<span class="c-bad">缓存到期</span>');
      return tags.join(' ');
    }
    if (info.hit) tags.push('<span class="tag hit">命中</span>');
    if (info.freezeStarted) tags.push('<span class="c-dim">停顿 ' + info.freezeStarted + ' 拍起</span>');
    if (info.cancelled) {
      tags.push('<span class="tag cancel">取消 → 招式 ' + info.cancelTo + '</span>');
      return tags.join(' ');
    }
    // 未取消：给出简短原因（命中但未换招时也说明）
    const r = reasonShort(info);
    if (r) tags.push('<span class="c-dim">' + r + '</span>');
    if (info.ended) tags.push('<span class="c-dim">走完 → 待机</span>');
    if (!tags.length) tags.push('<span class="c-dim">—</span>');
    return tags.join(' ');
  }

  function reasonShort(info) {
    if (info.frozen) return '冻结中';
    switch (info.reason) {
      case 'no-window': return '本招无取消窗';
      case 'no-buffer': return '无缓存';
      case 'expired': return '缓存到期';
      case 'window-miss': return '无窗匹配';
      default: return '';
    }
  }

  // ---------------- 未取消原因（右栏） ----------------
  function renderReason() {
    const box = $('#reasonBox');
    const badge = $('#reasonBadge');
    const beat = state.selectedBeat;
    if (beat === null || !state.trace[beat]) {
      badge.textContent = '—';
      box.className = 'hint';
      box.textContent = '点中某一拍查看该拍不换招的原因。';
      return;
    }
    const info = state.trace[beat].info;
    const st = state.trace[beat].state;
    const stPrev = state.trace[beat - 1].state;
    const s = state.scenario;
    if (!info) { badge.textContent = '—'; box.textContent = '初态没有输入。'; box.className = 'hint'; return; }
    badge.textContent = '第 ' + beat + ' 拍';

    if (info.cancelled) {
      box.className = 'status ok';
      box.innerHTML = '<b class="c-cancel">已取消</b>：键 ' + esc(info.window.key) +
        ' 在招式 ' + info.moveBefore + ' 帧 ' + info.frameBefore + ' 命中窗口 ' +
        '[' + info.window.from + ', ' + info.window.to + ']' +
        (info.window.hitOnly ? '（命中限定）' : '') +
        '，换到招式 ' + info.cancelTo + '。缓存已消耗。';
      return;
    }
    box.className = 'status';

    const lines = [];
    if (info.frozen) {
      lines.push('<b>冻结中</b>：本拍只消耗停顿（剩余 ' + st.freeze + ' 拍），不结算帧、不查取消窗。');
      if (info.keyExpired) lines.push('<span class="c-bad">同时在冻结中缓存到期。</span>');
      box.innerHTML = lines.join('<br>');
      return;
    }

    const mv = s.moves.find((x) => x.id === info.moveBefore);
    lines.push('本拍招式 ' + info.moveBefore + ' 帧 ' + info.frameBefore + '：');

    if ((!mv.windows || mv.windows.length === 0)) {
      lines.push('该招式没有取消窗，无法换招。');
    } else if (!info.windowChecks.length) {
      if (info.bufferAfter.key === null && info.keyExpired) lines.push('缓存已到期，无缓存可查。');
      else if (info.bufferAfter.key === null) lines.push('无缓存可查（本拍没有可用输入）。');
      else lines.push('该招式没有取消窗。');
    } else {
      const items = info.windowChecks.map((c) => {
        const why = [];
        if (!c.keyMatch) why.push('缓存键 ' + (info.bufferAfter.key === null ? '已空' : info.bufferAfter.key) + ' ≠ 窗键 ' + c.key);
        if (!c.inRange) why.push('帧 ' + info.frameBefore + ' 不在 [' + c.from + ',' + c.to + ']');
        if (!c.hitOk) why.push('命中限定窗，但本招尚未命中');
        const res = c.matched
          ? '<span class="c-cancel">符合</span>'
          : '<span class="c-bad">不符</span>（' + why.join('；') + '）';
        return '<li>窗 #' + c.index + '：键 ' + c.key + ' 帧 [' + c.from + ',' + c.to + ']' +
          (c.hitOnly ? ' 命中限定' : '') + ' → 招式 ' + c.target + '：' + res + '</li>';
      }).join('');
      lines.push('<ul class="errorlist" style="color:inherit">' + items + '</ul>');
      if (info.windowChecks.every((c) => !c.matched)) {
        if (info.reason === 'window-miss') lines.push('<span class="c-warn">没有任何窗口与本拍缓存/帧/命中状态相符。</span>');
      }
    }
    if (info.ended) lines.push('<span class="c-dim">招式走完，回待机。</span>');
    box.innerHTML = lines.join('<br>');
  }

  // ---------------- 输入编辑 ----------------
  function setInput(beat, val) {
    // beat 从 1 起
    while (state.inputs.length < beat) state.inputs.push(null);
    state.inputs[beat - 1] = val;
    state.isSample = false;
    refreshAll();
  }

  function refreshAll() {
    replay();
    renderTrace();
    renderReason();
    // 目标 / 输入变化后旧的搜索结果可能失效
    clearResultIfStale();
  }

  function clearResultIfStale() {
    if (!state.result) return;
    const applyBtn = $('#btnApplyResult');
    if (state.result.status !== 'found') { applyBtn.disabled = true; return; }
    // 比较真实搜索结果（前 beat 拍），而不是补足到 240 拍的导出串。
    const p = state.result.payload;
    const cur = state.inputs;
    let same = cur.length === p.beat;
    if (same) for (let i = 0; i < p.beat; i++) if (cur[i] !== p.inputs[i]) { same = false; break; }
    applyBtn.disabled = !same;
  }

  // ---------------- 搜索 ----------------
  function currentGoal() {
    return {
      move: Number($('#goalMove').value),
      minHits: Math.max(1, Math.floor(Number($('#goalHits').value) || 1)),
    };
  }

  function startSearch() {
    if (state.search) return;
    const maxBeat = Math.max(1, Math.min(240, Math.floor(Number($('#maxBeat').value) || 240)));
    const goal = currentGoal();
    // 以当前场景为底，套用目标
    const cfg = clone(state.scenario);
    cfg.goal = goal;
    const v = E.validate(cfg);
    if (!v.ok) {
      setResult({ status: 'error', errors: v.errors });
      return;
    }
    const model = E.compile(cfg);
    const it = E.searchGen(model, maxBeat, { maxExpansions: 6000000, maxMs: 12000 });

    state.search = { it, cancelled: false, cfg, model, maxBeat, startedAt: performance.now() };
    $('#btnSearch').disabled = true;
    $('#btnCancelSearch').disabled = false;
    $('#progress').hidden = false;
    setResult({ status: 'running' });

    // 分批推进生成器：每次最多 8ms，然后让出主线程，避免卡死页面。
    const pump = () => {
      const job = state.search;
      if (!job) return;
      if (job.cancelled) { finishSearch({ status: 'cancelled' }); return; }
      const sliceStart = performance.now();
      let done = false, payload = null;
      try {
        while (performance.now() - sliceStart < 8) {
          const nx = job.it.next();
          if (nx.done) { done = true; break; }
          const v = nx.value;
          if (v.type === 'progress') {
            updateProgress(v, maxBeat);
          } else {
            payload = v;
            done = true;
            break;
          }
        }
      } catch (e) {
        finishSearch({ status: e instanceof E.SearchLimitError ? 'limit' : 'error', error: e });
        return;
      }
      if (done) {
        if (payload && payload.type === 'found') finishSearch({ status: 'found', payload, cfg, model, maxBeat });
        else if (payload && payload.type === 'none') finishSearch({ status: 'none', payload, cfg, model, maxBeat });
        else finishSearch({ status: 'cancelled' });
        return;
      }
      job.raf = requestAnimationFrame(pump);
    };
    state.search.raf = requestAnimationFrame(pump);
  }

  function updateProgress(v, maxBeat) {
    const pct = Math.min(100, Math.round((v.beat / maxBeat) * 100));
    $('#progress').hidden = false;
    $('#progress').querySelector('i').style.width = pct + '%';
    $('#resultBox').innerHTML = '<div class="hint">搜索中：第 ' + v.beat + ' / ' + maxBeat +
      ' 拍 · 状态 ' + v.states + ' · 转移 ' + v.explored + ' · ' + v.ms + 'ms</div>';
  }

  function finishSearch(res) {
    const job = state.search;
    if (job && job.raf) cancelAnimationFrame(job.raf);
    state.search = null;
    $('#btnSearch').disabled = false;
    $('#btnCancelSearch').disabled = true;
    $('#progress').hidden = true;
    setResult(res);
  }

  function setResult(res) {
    const box = $('#resultBox');
    const applyBtn = $('#btnApplyResult');
    applyBtn.disabled = true;

    if (res.status === 'running') {
      box.innerHTML = '<div class="hint">搜索中…</div>';
      return;
    }
    if (res.status === 'cancelled') {
      state.result = null; state.resultStatus = 'cancelled';
      box.innerHTML = '<div class="verdict none">已取消搜索</div><div class="hint">未得出「无解」结论；可重新开始。</div>';
      return;
    }
    if (res.status === 'error') {
      state.result = null; state.resultStatus = 'error';
      box.innerHTML = '<div class="verdict limit">场景有误，无法搜索</div><ul class="errorlist">' +
        (res.errors || [res.error.message]).map((x) => '<li>' + esc(x) + '</li>').join('') + '</ul>';
      return;
    }
    if (res.status === 'limit') {
      state.result = null; state.resultStatus = 'limit';
      box.innerHTML = '<div class="verdict limit">搜索未在预算内完成</div>' +
        '<div class="hint">' + esc(res.error.message) + '</div>' +
        '<div class="hint">这不等同于「无解」。可以减小目标下限或缩小场景后重试。</div>';
      return;
    }

    if (res.status === 'found') {
      const p = res.payload;
      const exp = E.buildExport(res.cfg, p, res.maxBeat);
      state.result = { status: 'found', payload: p, export: exp, cfg: res.cfg, maxBeat: res.maxBeat };
      state.resultStatus = 'found';
      const seqHtml = renderSeq(p.inputs, p.beat);
      box.innerHTML =
        '<div class="verdict found">找到：第 ' + p.beat + ' 拍首次达标</div>' +
        '<div class="kv">' +
        kv2('拍数', p.beat) + kv2('按键次数', p.presses) +
        kv2('末态', '招式 ' + p.goalState.move + ' · 累计命中 ' + p.goalState.hits) +
        kv2('搜索量', p.statesExplored + ' 次转移 · ' + (p.searchMs || 0) + 'ms') +
        '</div>' +
        '<div class="seq">' + seqHtml + '</div>';
      applyBtn.disabled = false;
      return;
    }
    if (res.status === 'none') {
      const p = res.payload;
      const exp = E.buildExport(res.cfg, p, res.maxBeat);
      state.result = { status: 'none', payload: p, export: exp, cfg: res.cfg, maxBeat: res.maxBeat };
      state.resultStatus = 'none';
      box.innerHTML =
        '<div class="verdict none">在 ' + res.maxBeat + ' 拍内无解</div>' +
        '<div class="hint">穷尽了所有拍内输入，均未在拍末达到「招式 ' + res.cfg.goal.move +
        '、累计命中 ≥ ' + res.cfg.goal.minHits + '」。可导出该结论。</div>' +
        '<div class="kv" style="margin-top:6px">' + kv2('搜索量', p.statesExplored + ' 次转移 · ' + (p.searchMs || 0) + 'ms') + '</div>';
      return;
    }
  }

  function kv2(k, v) { return '<div class="k">' + esc(k) + '</div><div class="v">' + esc(v) + '</div>'; }

  function renderSeq(inputs, beat) {
    const out = [];
    for (let i = 0; i < beat; i++) {
      const v = inputs[i];
      out.push('<span class="n">' + (i + 1) + '</span> ' +
        (v === null ? '<span class="n">—</span>' : '<span class="k">' + esc(v) + '</span>'));
    }
    return out.join('　');
  }

  function applyResult() {
    if (!state.result || state.result.status !== 'found') return;
    const p = state.result.payload;
    state.inputs = p.inputs.slice();
    state.isSample = false;
    replay();
    renderTrace();
    renderReason();
    $('#btnApplyResult').disabled = true;
    // 同步目标到场景
    state.scenario.goal = clone(state.result.cfg.goal);
    renderScene();
  }

  // ---------------- 导入 / 导出 ----------------
  function loadScenario(cfg, isSample) {
    const v = E.validate(cfg);
    $('#importErrors').hidden = true;
    if (!v.ok) {
      $('#importErrors').hidden = false;
      $('#importErrors').innerHTML = v.errors.map((e) => '<li>' + esc(e) + '</li>').join('');
      $('#importStatus').className = 'status err';
      $('#importStatus').textContent = '导入失败：' + v.errors.length + ' 处错误（保留当前场景）。';
      return false;
    }
    state.scenario = clone(cfg);
    state.model = E.compile(cfg);
    state.inputs = (cfg.inputs || []).slice();
    state.isSample = !!isSample;
    state.selectedBeat = null;
    state.result = null; state.resultStatus = null;
    $('#importStatus').className = 'status ok';
    $('#importStatus').textContent = isSample ? '已载入内置样例。' : '已导入场景。';
    $('#maxBeat').value = 240;
    $('#progress').hidden = true;
    $('#resultBox').innerHTML = '<div class="hint">点「开始搜索」找 240 拍内最早达标的输入。</div>';
    $('#btnApplyResult').disabled = true;
    renderScene();
    replay();
    renderTrace();
    renderReason();
    return true;
  }

  function exportInputs() {
    const out = {
      schema: 'combo-cancel-atlas-inputs/1',
      goal: state.scenario.goal,
      keys: state.scenario.keys,
      inputs: state.inputs,
    };
    const text = JSON.stringify(out, null, 2);
    $('#taOut').value = text;
    download('combo-inputs.json', text);
  }

  function exportResult() {
    if (!state.result) {
      setOut('还没有搜索结果。先点「开始搜索」。');
      return;
    }
    const text = JSON.stringify(state.result.export, null, 2);
    $('#taOut').value = text;
    download(state.result.status === 'found' ? 'combo-result.json' : 'combo-nosolution.json', text);
  }

  function setOut(t) { $('#taOut').value = t; }

  function copyText(text, okMsg) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        () => setOut(text + '\n\n（已复制）'),
        () => setOut(text)
      );
    } else setOut(text);
  }

  function download(name, text) {
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ---------------- 事件绑定 ----------------
  function bind() {
    // 逐拍表：select 变更
    $('#traceBody').addEventListener('change', (e) => {
      const sel = e.target.closest('select.select-in');
      if (!sel) return;
      const beat = Number(sel.dataset.beat);
      const raw = sel.value;
      setInput(beat, raw === 'null' ? null : Number(raw));
    });
    // 点行选中
    $('#traceBody').addEventListener('click', (e) => {
      if (e.target.closest('select')) return;
      const tr = e.target.closest('tr[data-beat]');
      if (!tr) return;
      const beat = Number(tr.dataset.beat);
      state.selectedBeat = beat === 0 ? null : beat;
      renderTrace();
      renderReason();
    });
    // 逐拍表键盘：选中某格后 1..6/0 改键
    document.addEventListener('keydown', (e) => {
      if (e.target.matches('input, textarea, select')) return;
      if (state.selectedBeat === null) return;
      const keys = state.scenario.keys;
      let val = null, handled = false;
      if (e.key === '0') { val = null; handled = true; }
      else if (/^[1-6]$/.test(e.key)) {
        const idx = Number(e.key) - 1;
        if (idx < keys.length) { val = keys[idx]; handled = true; }
      }
      if (handled) {
        e.preventDefault();
        setInput(state.selectedBeat, val);
        // 保持行选中，但不聚焦 select —— 否则连续按数字会被 select 截获。
        // 若当前焦点在 select 上，移回 body，让后续按键继续走本处理器。
        if (document.activeElement && document.activeElement.matches('select.select-in')) {
          document.activeElement.blur();
        }
      }
    });

    $('#btnAddBeat').addEventListener('click', () => {
      if (state.inputs.length >= E.LIMITS.maxBeats) { setOut('最多 ' + E.LIMITS.maxBeats + ' 拍。'); return; }
      state.inputs.push(null);
      state.isSample = false;
      refreshAll();
    });
    $('#btnDelBeat').addEventListener('click', () => {
      if (!state.inputs.length) return;
      state.inputs.pop();
      state.isSample = false;
      if (state.selectedBeat !== null && state.selectedBeat > state.inputs.length) state.selectedBeat = null;
      refreshAll();
    });

    $('#goalMove').addEventListener('change', () => { renderMoves(); });
    $('#goalHits').addEventListener('change', () => { $('#btnApplyResult').disabled = true; });

    $('#btnSearch').addEventListener('click', () => { if (!state.search) startSearch(); });
    $('#btnCancelSearch').addEventListener('click', () => {
      if (state.search) state.search.cancelled = true;
    });
    $('#btnApplyResult').addEventListener('click', applyResult);

    $('#fileImport').addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      const reader = new FileReader();
      reader.onload = () => {
        let cfg;
        try { cfg = JSON.parse(reader.result); }
        catch (err) {
          $('#importErrors').hidden = false;
          $('#importErrors').innerHTML = '<li>不是合法 JSON：' + esc(err.message) + '</li>';
          $('#importStatus').className = 'status err';
          $('#importStatus').textContent = '导入失败（保留当前场景）。';
          return;
        }
        // 允许导入本工具导出的「输入」文件：合并当前场景 + 文件里的 inputs/goal
        if (cfg && cfg.schema === 'combo-cancel-atlas-inputs/1' && Array.isArray(cfg.inputs)) {
          const merged = clone(state.scenario);
          merged.inputs = cfg.inputs;
          if (cfg.goal) merged.goal = cfg.goal;
          loadScenario(merged, false);
          return;
        }
        loadScenario(cfg, false);
      };
      reader.readAsText(f);
      e.target.value = '';
    });

    $('#btnSample').addEventListener('click', () => loadScenario(SAMPLE, true));
    $('#btnExportInputs').addEventListener('click', exportInputs);
    $('#btnExportResult').addEventListener('click', exportResult);
    $('#btnCopyInputs').addEventListener('click', () => {
      copyText(JSON.stringify({ schema: 'combo-cancel-atlas-inputs/1', goal: state.scenario.goal, keys: state.scenario.keys, inputs: state.inputs }, null, 2));
    });
    $('#btnCopyResult').addEventListener('click', () => {
      if (!state.result) { setOut('还没有搜索结果。'); return; }
      copyText(JSON.stringify(state.result.export, null, 2));
    });
  }

  // ---------------- 启动 ----------------
  function boot() {
    bind();
    // http 下尝试读取样例文件；失败则用内置样例
    if (location.protocol === 'http:' || location.protocol === 'https:') {
      fetch('samples/combo-cancel.json')
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status))))
        .then((cfg) => loadScenario(cfg, true))
        .catch(() => loadScenario(SAMPLE, true));
    } else {
      loadScenario(SAMPLE, true);
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  // 供端到端测试断言
  window.__comboApp = { state, setInput, loadScenario, startSearch, SAMPLE };
})();
