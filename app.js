/* Turn gauge bench — UI logic. Expects global TurnGauge and window.TG_SAMPLE_CASE. */
(function () {
  'use strict';

  const { TurnGaugeEngine, Frac } = window.TurnGauge;

  const CH_COLORS = ['--c1', '--c2', '--c3', '--c4', '--c5', '--c6', '--c7', '--c8'];
  const KIND_LABEL = {
    normal: '普通回合',
    frozen_skip: '冻结跳过',
    interrupt: '手动插队',
    followup: '追加攻击',
  };

  let state = null;
  const ui = { tab: 'manual', actor: null, after: 0, name: 'manual_ult',
    followActor: null, followName: 'manual_chain', draft: [], followDraft: [],
    builder: { type: 'advance', target: null, bp: '2500', buffid: 'spd_a', kind: 'speed_pct',
      val: '1000', turns: '2', actor: null } };

  // ---------------------------------------------------------------- helpers

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function parseFrac(str) {
    const i = String(str).indexOf('/');
    if (i < 0) return [BigInt(str), 1n];
    return [BigInt(str.slice(0, i)), BigInt(str.slice(i + 1))];
  }

  function fracOrNull(str) {
    try {
      const [n, d] = parseFrac(str);
      return new Frac(n, d);
    } catch (e) {
      return null;
    }
  }

  function fmtTime(str) {
    const f = fracOrNull(str);
    if (!f) return String(str);
    return f.d === 1n ? String(f.n) : f.toDecimal(6);
  }

  /** Compact display of an exact value: keep p/q when short, else decimal. */
  function fmtExact(str, maxLen) {
    maxLen = maxLen || 18;
    const s = String(str);
    if (s.length <= maxLen) return s;
    const f = fracOrNull(s);
    if (!f) return s.slice(0, maxLen - 1) + '…';
    const dec = f.d === 1n ? String(f.n) : f.toDecimal(6);
    return '≈' + dec;
  }

  function progressPercent(dExact, trackLength) {
    const [n, d] = parseFrac(dExact);
    const t = BigInt(trackLength);
    const num = t * d - n;
    if (num <= 0n) return 0;
    const den = d * t;
    if (num >= den) return 100;
    return Number((num * 10000n) / den) / 100;
  }

  function elapsedMs(t0) {
    return Math.round((performance.now() - t0) * 10) / 10;
  }

  function nowStamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
      ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  // ---------------------------------------------------------------- state

  function freshState(data, opts) {
    opts = opts || {};
    const engine = new TurnGaugeEngine(data, opts);
    return {
      data: data,
      engine: engine,
      trackLength: Number(engine.trackLength),
      history: [],
      sessionInterrupts: [],
      prediction: [],
      predPos: 0,
      verification: { checked: 0, matched: 0, mismatches: [] },
      selectedStep: 0,
      lastRunMs: null,
      lastRunSteps: 0,
      crossCheck: null,
      snapReplay: null,
    };
  }

  function applyCase(data, opts) {
    const engine = new TurnGaugeEngine(data, opts);
    const firstId = data.characters && data.characters[0] ? data.characters[0].id : null;
    state = freshState(data, opts);
    ui.actor = firstId;
    ui.followActor = firstId;
    ui.builder.target = firstId;
    ui.builder.actor = firstId;
    ui.after = 0;
    ui.draft = [];
    ui.followDraft = [];
    document.getElementById('case-input').value = JSON.stringify(data, null, 2);
    renderAll();
    const warn = engine.warnings.length ? ' 注意：' + engine.warnings.join(' ') : '';
    setIoMsg('已载入 ' + (data.characters || []).length + ' 名角色、' +
      (data.script_actions || []).length + ' 条脚本、' + (data.interrupts || []).length +
      ' 个样例插队；推演上限 ' + engine.maxSteps + ' 步。' + warn,
      engine.warnings.length ? 'bad' : 'ok');
  }

  /** Replay the case from step 0 up to targetStep, re-applying manual interrupts. */
  function rebuildTo(targetStep, opts) {
    opts = opts || {};
    const engine = new TurnGaugeEngine(state.data);
    const session = (opts.sessionInterrupts || state.sessionInterrupts).slice();
    for (const it of session) {
      engine.scheduleInterrupt(it.after_step, it.actor_id, it.skill);
    }
    const history = [];
    for (let i = 0; i < targetStep; i++) {
      const rec = engine.runStep();
      if (!rec) break;
      history.push(rec);
    }
    const verification = opts.keepVerification
      ? state.verification
      : { checked: 0, matched: 0, mismatches: [] };
    state = {
      data: state.data,
      engine: engine,
      trackLength: state.trackLength,
      history: history,
      sessionInterrupts: session,
      prediction: [],
      predPos: 0,
      verification: verification,
      selectedStep: history.length ? history[history.length - 1].step : 0,
      lastRunMs: null,
      lastRunSteps: 0,
      crossCheck: null,
      snapReplay: null,
    };
    renderAll();
  }

  // ---------------------------------------------------------------- prediction

  function ensurePrediction() {
    if (state.engine.isFinished) return;
    if (state.prediction.length > 0 && state.predPos < state.prediction.length) return;
    const clone = state.engine.clone();
    const out = [];
    for (let i = 0; i < 20; i++) {
      const rec = clone.runStep({ withSnapshot: true });
      if (!rec) break;
      out.push(rec);
    }
    state.prediction = out;
    state.predPos = 0;
    state.crossCheck = null;
  }

  function predictionWindow() {
    ensurePrediction();
    return state.prediction.slice(state.predPos, state.predPos + 20);
  }

  // ---------------------------------------------------------------- stepping

  function recordVerification(expected, actual) {
    const v = state.verification;
    v.checked += 1;
    const fields = ['step', 'kind', 'actor_id', 'dt_exact', 'time_exact'];
    let differs = null;
    for (const f of fields) {
      if (expected[f] !== actual[f]) { differs = { field: f, expected: expected[f], actual: actual[f] }; break; }
    }
    if (!differs && !snapshotsEqual(expected.snapshot, actual.snapshot)) {
      differs = { field: 'snapshot', expected: '预测快照', actual: '实跑快照' };
    }
    actual._verified = !differs;
    if (differs) {
      v.mismatches.push({
        step: actual.step, actor_id: actual.actor_id, kind: actual.kind,
        field: differs.field, expected: differs.expected, actual: differs.actual,
      });
    } else {
      v.matched += 1;
    }
  }

  function doStep() {
    if (state.engine.isFinished) return false;
    ensurePrediction();
    const expected = state.predPos < state.prediction.length ? state.prediction[state.predPos] : null;
    const rec = state.engine.runStep({ withSnapshot: true });
    if (!rec) return false;
    if (expected) { recordVerification(expected, rec); state.predPos += 1; }
    else rec._verified = null;
    // Only the queues are kept per step; the full per-character snapshot is
    // transient (compared, then dropped) so a 5000-step history stays small.
    if (rec.snapshot) {
      rec.zero_queue = rec.snapshot.zero_queue;
      rec.followup_queue = rec.snapshot.followup_queue;
      rec.snapshot = null;
    }
    state.history.push(rec);
    state.selectedStep = rec.step;
    return true;
  }

  /** Exact structural equality of two state snapshots (no stringification). */
  function snapshotsEqual(a, b) {
    if (!a || !b) return true;
    if (a.characters.length !== b.characters.length) return false;
    for (let i = 0; i < a.characters.length; i++) {
      const x = a.characters[i], y = b.characters[i];
      if (x.id !== y.id || x.d_exact !== y.d_exact || x.speed !== y.speed || x.av_exact !== y.av_exact) return false;
      if (x.buffs.length !== y.buffs.length) return false;
      for (let j = 0; j < x.buffs.length; j++) {
        const p = x.buffs[j], q = y.buffs[j];
        if (p.buff_id !== q.buff_id || p.kind !== q.kind || p.value !== q.value || p.turns !== q.turns) return false;
      }
    }
    if (a.zero_queue.length !== b.zero_queue.length) return false;
    for (let i = 0; i < a.zero_queue.length; i++) if (a.zero_queue[i] !== b.zero_queue[i]) return false;
    if (a.followup_queue.length !== b.followup_queue.length) return false;
    for (let i = 0; i < a.followup_queue.length; i++) if (a.followup_queue[i] !== b.followup_queue[i]) return false;
    return true;
  }

  /**
   * Independent cross-check: flush the prediction cache, then run the model
   * itself against the live engine for up to 20 steps and compare closely.
   */
  function crossCheck20() {
    state.prediction = [];
    state.predPos = 0;
    ensurePrediction();
    const pred = state.prediction.slice(0, 20);
    if (!pred.length) {
      setIoMsg('推演已结束，没有可核对的后续步骤。', 'bad');
      return;
    }
    const t0 = performance.now();
    const clone = state.engine.clone();
    const live = [];
    for (let i = 0; i < 20; i++) {
      const r = clone.runStep({ withSnapshot: true });
      if (!r) break;
      live.push(r);
    }
    const mismatches = [];
    let matched = 0;
    const n = Math.min(pred.length, live.length);
    for (let i = 0; i < n; i++) {
      const a = pred[i], b = live[i];
      const same = a.kind === b.kind && a.actor_id === b.actor_id &&
        a.dt_exact === b.dt_exact && a.time_exact === b.time_exact &&
        snapshotsEqual(a.snapshot, b.snapshot);
      if (same) matched += 1;
      else mismatches.push({ step: b.step, predicted_actor: a.actor_id, actual_actor: b.actor_id,
        predicted_time: a.time_exact, actual_time: b.time_exact });
    }
    const ms = elapsedMs(t0);
    state.crossCheck = { at: state.engine.currentStep, checked: n, matched, mismatches, ms };
    renderAll();
    if (mismatches.length === 0) {
      setIoMsg('预测核对通过：' + n + ' 步顺位与精确时间 100% 一致（' + ms + ' ms）。', 'ok');
    } else {
      setIoMsg('预测与实跑出现 ' + mismatches.length + ' 处不一致，见下方核对结果。', 'bad');
    }
  }

  function stepAndRender() {
    if (doStep()) renderAll();
  }

  function goToStep(target) {
    target = Math.max(0, Math.min(target, state.engine.maxSteps));
    const cur = state.engine.currentStep;
    if (target <= cur) {
      rebuildTo(target, { sessionInterrupts: state.sessionInterrupts.slice() });
      return;
    }
    while (state.engine.currentStep < target) {
      if (!doStep()) break;
    }
    renderAll();
  }

  function runAll() {
    ensurePrediction(); // start the comparison from the current, seen prediction
    const t0 = performance.now();
    const startStep = state.engine.currentStep;
    while (!state.engine.isFinished) {
      if (!doStep()) break;
    }
    state.lastRunMs = elapsedMs(t0);
    state.lastRunSteps = state.engine.currentStep - startStep;
    renderAll();
  }

  // ---------------------------------------------------------------- render: status

  function renderStatusbar() {
    const e = state.engine;
    const snap = e.snapshot();
    let best = null;
    for (const c of snap.characters) {
      if (c.d_exact === '0/1') continue;
      const av = fracOrNull(c.av_exact);
      if (av && (best === null || av.cmp(best) < 0)) best = av;
    }
    const nextAv = e.isFinished ? '—' : (best ? fmtTime(best.toString()) : '0');

    const chips = (ids) => ids.length
      ? ids.map((id) => '<span class="queue-chip">' + esc(id) + '</span>').join('')
      : '<span class="queue-chip none">空</span>';

    document.getElementById('statusbar').innerHTML =
      '<div class="stat"><span class="k">步 / 上限</span><span class="v">' + e.currentStep + ' <small>/ ' + e.maxSteps + '</small></span></div>' +
      '<div class="stat"><span class="k">世界时间 T</span><span class="v">' + esc(fmtTime(e.T.toString())) + '</span></div>' +
      '<div class="stat"><span class="k">全局普通回合</span><span class="v">' + e.ordinaryTurnCount + ' <small>次</small></span></div>' +
      '<div class="stat"><span class="k">下一到达 AV</span><span class="v">' + esc(nextAv) + ' <small>步</small></span></div>' +
      '<div class="stat wide"><span class="k">零点队列（就绪序）</span><span class="v queue">' + chips(snap.zero_queue) + '</span></div>' +
      '<div class="stat wide"><span class="k">追加攻击队列（FIFO）</span><span class="v queue">' + chips(snap.followup_queue) + '</span></div>';
  }

  // ---------------------------------------------------------------- render: tracks

  function buffChips(buffs) {
    if (!buffs || !buffs.length) return '';
    return '<div class="buffs">' + buffs.map((b) => {
      if (b.kind === 'freeze') {
        return '<span class="buff freeze" title="' + esc(b.buff_id) + ' · 冻结">冻结 · ' + b.turns + '</span>';
      }
      if (b.kind === 'speed_pct') {
        const cls = b.value < 0 ? 'buff warn' : 'buff speed';
        return '<span class="' + cls + '" title="' + esc(b.buff_id) + '">速度 ' + (b.value >= 0 ? '+' : '') + (b.value / 100) + '% · ' + b.turns + '</span>';
      }
      return '<span class="buff speed" title="' + esc(b.buff_id) + '">速度 ' + (b.value >= 0 ? '+' : '') + b.value + ' · ' + b.turns + '</span>';
    }).join('') + '</div>';
  }

  function renderTracks() {
    const snap = state.engine.snapshot();
    const zeroSet = new Set(snap.zero_queue);
    const nextId = snap.zero_queue[0] || null;
    const rows = state.data.characters.map((cfg, i) => {
      const c = snap.characters.find((x) => x.id === cfg.id);
      if (!c) return '';
      const color = CH_COLORS[i % CH_COLORS.length];
      const pct = progressPercent(c.d_exact, state.trackLength);
      const av = fracOrNull(c.av_exact);
      const avExact = fmtExact(av ? av.toString() : c.av_exact, 16);
      const isNext = c.id === nextId;
      return '<div class="track' + (isNext ? ' is-next' : '') + '" style="--char:var(' + color + ')">' +
        '<div class="who">' +
          '<span class="id">' + esc(c.id) + '</span>' +
          '<span class="meta">基础 ' + esc(String(cfg.base_speed)) + ' · 当前 ' + c.speed + '</span>' +
          buffChips(c.buffs) +
        '</div>' +
        '<div class="rail" title="剩余路程 d = ' + esc(fmtExact(c.d_exact, 40)) + '">' +
          '<div class="fill" style="width:' + pct + '%"></div>' +
          '<div class="tick"></div>' +
          (zeroSet.has(c.id) ? '<div class="zero-flag">ZERO</div>' : '') +
        '</div>' +
        '<div class="av">' + esc(fmtTime(c.av_exact)) +
          '<span class="d">AV ' + esc(avExact) + '</span></div>' +
      '</div>';
    }).join('');
    document.getElementById('tracks').innerHTML = rows;
  }

  // ---------------------------------------------------------------- render: forecast

  function kindBadge(kind) {
    return '<span class="kind ' + esc(kind) + '">' + esc(KIND_LABEL[kind] || kind) + '</span>';
  }

  function renderForecast() {
    const remaining = predictionWindow();
    const e = state.engine;
    const v = state.verification;
    const bad = v.mismatches.length;
    const dotCls = v.checked === 0 ? '' : bad ? 'bad' : 'ok';
    const text = v.checked === 0
      ? '尚未核对。单步或全量推演时，本表会与实际执行逐步比对。'
      : '已核对 <strong>' + v.checked + '</strong> 步：一致 <strong>' + v.matched + '</strong> 步' +
        (bad ? '，不一致 <strong>' + bad + '</strong> 处' : '，0 处不一致');
    let extra = '';
    if (bad) {
      const m = v.mismatches[0];
      extra = '<span class="dot bad"></span><span>首次不一致：第 ' + m.step + ' 步 ' + esc(m.actor_id) +
        '（' + esc(m.field) + '）</span>';
    }
    document.getElementById('verify-strip').innerHTML =
      '<span class="dot ' + dotCls + '"></span><span>' + text + '</span>' +
      (extra ? '<span class="spacer"></span>' + extra : '') +
      '<span class="spacer"></span>' +
      '<span class="mono" style="color:var(--ink-faint)">窗口 ' + remaining.length + ' / 20</span>' +
      '<button class="chip-btn" id="btn-repredict">重算预测</button>' +
      '<button class="chip-btn" id="btn-crosscheck">核对未来 20 步</button>';

    const cc = state.crossCheck;
    let ccLine = '';
    if (cc && cc.at !== e.currentStep) {
      // The checked window started at another step; stepping invalidates it.
      state.crossCheck = null;
    } else if (cc) {
      ccLine = '<div class="crosscheck ' + (cc.mismatches.length ? 'bad' : 'ok') + '">' +
        '<span class="dot ' + (cc.mismatches.length ? 'bad' : 'ok') + '"></span>' +
        '第 ' + cc.at + ' 步起核对 ' + cc.checked + ' 步：一致 ' + cc.matched + ' 步' +
        (cc.mismatches.length ? '，不一致 ' + cc.mismatches.length + ' 处：' +
          cc.mismatches.map((m) => '#' + m.step + ' 预测 ' + esc(m.predicted_actor) + ' 实跑 ' + esc(m.actual_actor)).join('；')
          : '，预测与实跑完全一致') +
        ' <span class="mono" style="color:var(--ink-faint)">' + cc.ms + ' ms</span></div>';
    }

    const wrap = document.getElementById('forecast');
    if (!remaining.length) {
      wrap.innerHTML = ccLine + '<div class="empty">' +
        (e.isFinished ? '推演已结束（' + e.currentStep + ' / ' + e.maxSteps + ' 步）。' : '没有可预测的后续步骤。') +
        '</div>';
      return;
    }
    const rows = remaining.map((r) => {
      const t = fracDisplay(r.time_exact, 3);
      return '<tr>' +
        '<td class="step">' + r.step + '</td>' +
        '<td>' + kindBadge(r.kind) + '</td>' +
        '<td class="actor">' + esc(r.actor_id) +
          (r.skill_name ? '<br><span style="color:var(--ink-faint);font-size:10px">' + esc(r.skill_name) + '</span>' : '') + '</td>' +
        '<td class="t" title="' + esc(r.time_exact) + '">' + esc(t) + '</td>' +
        '<td class="t" title="' + esc(r.dt_exact) + '">' + (r.dt_exact === '0/1' ? '0' : esc(fracDisplay(r.dt_exact, 3))) + '</td>' +
        '</tr>';
    }).join('');
    wrap.innerHTML = ccLine + '<div class="table-wrap"><table class="forecast">' +
      '<thead><tr><th>#</th><th>类型</th><th>行动者</th><th>时刻 T</th><th>间隔 dt</th></tr></thead>' +
      '<tbody>' + rows + '</tbody></table></div>';
  }

  function fracDisplay(str, places) {
    const f = fracOrNull(str);
    if (!f) return String(str);
    return f.d === 1n ? String(f.n) : f.toDecimal(places);
  }

  // ---------------------------------------------------------------- render: trace

  function eventLine(ev) {
    switch (ev.event) {
      case 'time_advance':
        return '推进时间 ' + (ev.dt_exact === '0/1' ? '0' : fmtTime(ev.dt_exact)) +
          (ev.zero_queue && ev.zero_queue.length ? '；同刻到位按编号入队：' + ev.zero_queue.join(', ') : '');
      case 'zero_enqueue': return ev.target + ' 进入零点队队尾 → [' + ev.zero_queue.join(', ') + ']';
      case 'zero_dequeue': return ev.target + ' 被推离零点，立刻移出零点队';
      case 'advance': return (ev.by || '') + ' 对 ' + ev.target + ' 拉条 ' + (ev.bp / 100) + '%：' +
        fmtTime(ev.from_exact) + ' → ' + fmtTime(ev.to_exact) + (ev.clamped ? '（归零钳制）' : '') + (ev.staged ? '（回合末结算）' : '');
      case 'delay': return (ev.by || '') + ' 对 ' + ev.target + ' 推条 ' + (ev.bp / 100) + '%：' +
        fmtTime(ev.from_exact) + ' → ' + fmtTime(ev.to_exact) + (ev.staged ? '（回合末结算）' : '');
      case 'buff_add': return '施加状态 ' + ev.target + ' ← ' + ev.buff_id + '(' + ev.kind + ' ' + ev.value + ', ' + ev.turns + '回合)' + (ev.fresh ? '（本回合新加）' : '');
      case 'buff_remove': return '移除状态 ' + ev.target + ' ← ' + (ev.buff_id || ev.kind);
      case 'buff_tick': return '回合末结算 ' + ev.actor + ' 的状态：到期 ' + (ev.expired.length ? ev.expired.map((x) => x.buff_id).join(', ') : '无');
      case 'frozen_release': return '解除冻结，按半程重入跑道：d = ' + fmtTime(ev.reentry_d_exact);
      case 'turn_reset': return '重置剩余路程 d = ' + fmtTime(ev.d_exact);
      case 'interrupt_fired': return '手动插队生效：' + ev.actor + ' 发动 ' + ev.skill;
      case 'followup_fired': return '追加攻击出队：' + ev.actor + ' 发动 ' + ev.skill;
      case 'followup_queued': return '追加攻击入队（队尾）：' + ev.actor + ' / ' + ev.skill;
      default: return JSON.stringify(ev);
    }
  }

  function renderTrace() {
    const list = document.getElementById('trace-list');
    if (!state.history.length) {
      list.innerHTML = '<div class="empty">还没有执行任何步骤。按「单步」开始，或直接「全量推演」。</div>';
    } else {
      list.innerHTML = state.history.map((r) => {
        const mark = r._verified === true ? '<span class="mark ok" title="与预测一致">✓</span>'
          : r._verified === false ? '<span class="mark bad" title="与预测不一致">✗</span>'
          : '<span class="mark" style="color:var(--ink-faint)" title="未核对">·</span>';
        return '<button class="trace-row' + (r.step === state.selectedStep ? ' selected' : '') + '" data-step="' + r.step + '">' +
          '<span class="n">' + r.step + '</span>' +
          '<span>' + kindBadge(r.kind) + '</span>' +
          '<span class="a">' + esc(r.actor_id) + (r.skill_name ? ' <span style="color:var(--ink-faint)">· ' + esc(r.skill_name) + '</span>' : '') + '</span>' +
          '<span class="t">' + esc(fmtTime(r.time_exact)) + '</span>' +
          mark +
          '</button>';
      }).join('');
    }
    renderStepDetail();
  }

  function renderStepDetail() {
    const box = document.getElementById('step-detail');
    const rec = state.history.find((r) => r.step === state.selectedStep);
    if (!rec) { box.innerHTML = ''; return; }
    box.innerHTML =
      '<div class="detail-head"><strong class="mono">#' + rec.step + '</strong> ' + kindBadge(rec.kind) +
      ' <span class="mono">' + esc(rec.actor_id) + '</span>' +
      (rec.skill_name ? ' <span class="mono" style="color:var(--ink-faint)">' + esc(rec.skill_name) + '</span>' : '') +
      '<span class="detail-time">T ' + esc(fmtTime(rec.time_exact)) + ' · dt ' + (rec.dt_exact === '0/1' ? '0' : esc(fmtTime(rec.dt_exact))) + '</span></div>' +
      (rec.events && rec.events.length
        ? '<ol class="event-list">' + rec.events.map((ev) => '<li>' + esc(eventLine(ev)) + '</li>').join('') + '</ol>'
        : '<div class="detail-empty">该步没有产生效果事件。</div>') +
      '<div class="detail-foot">步后零点队 [' + esc((rec.zero_queue || []).join(', ')) +
      '] · 追加队 [' + esc((rec.followup_queue || []).join(', ')) + ']</div>';
  }

  // ---------------------------------------------------------------- render: replay

  function renderReplaybar() {
    const e = state.engine;
    document.getElementById('replaybar').innerHTML =
      '<span class="rp-state">第 ' + e.currentStep + ' / ' + e.maxSteps + ' 步</span>' +
      '<button class="btn" data-act="first"' + (e.currentStep === 0 ? ' disabled' : '') + '>首步</button>' +
      '<button class="btn" data-act="back"' + (e.currentStep === 0 ? ' disabled' : '') + '>◀ 上一步</button>' +
      '<button class="btn btn-primary" data-act="step"' + (e.isFinished ? ' disabled' : '') + '>▶ 单步</button>' +
      '<input type="range" id="scrub" min="0" max="' + e.maxSteps + '" step="1" value="' + e.currentStep + '" aria-label="定位到第几步">' +
      '<button class="btn" data-act="run"' + (e.isFinished ? ' disabled' : '') + '>全量推演</button>' +
      (state.lastRunMs !== null
        ? '<span class="rp-state" title="含逐步预测核对">' + state.lastRunSteps + ' 步 · ' + state.lastRunMs + ' ms</span>'
        : '');
    const scrub = document.getElementById('scrub');
    if (scrub) {
      let timer = null;
      scrub.addEventListener('input', () => {
        clearTimeout(timer);
        const v = Number(scrub.value);
        // Rebuilding the full history per input event is expensive; debounce
        // slightly so dragging stays responsive.
        timer = setTimeout(() => goToStep(v), 90);
      });
    }
  }

  // ---------------------------------------------------------------- composer

  function effectDescription(eff) {
    if (eff.type === 'advance') return '拉 ' + eff.target + ' ' + (eff.bp / 100) + '%';
    if (eff.type === 'delay') return '推 ' + eff.target + ' ' + (eff.bp / 100) + '%';
    if (eff.type === 'add_buff') return '加 ' + eff.target + ' ' + eff.buff_id + ' ' + eff.kind + ' ' + eff.value + '/' + eff.turns;
    if (eff.type === 'remove_buff') return '移除 ' + eff.target + ' ' + (eff.buff_id || eff.kind);
    if (eff.type === 'trigger_followup') return '追加 ' + eff.actor + ' / ' + (eff.skill && eff.skill.name);
    return JSON.stringify(eff);
  }

  function optSel(value, label, current) {
    return '<option value="' + esc(value) + '"' + (value === current ? ' selected' : '') + '>' + esc(label) + '</option>';
  }

  function optionList(ids, selected) {
    return ids.map((id) => '<option value="' + esc(id) + '"' + (id === selected ? ' selected' : '') + '>' + esc(id) + '</option>').join('');
  }

  function effectChips(draft, which) {
    if (!draft.length) {
      return '<span class="draft-empty">还没有效果。空技能也可以插入，用作纯占位。</span>';
    }
    return draft.map((eff, i) =>
      '<span class="effect-chip"><span>' + esc(effectDescription(eff)) + '</span>' +
      '<button data-remove-effect="' + which + '" data-index="' + i + '" aria-label="移除">×</button></span>').join('');
  }

  function renderComposer() {
    const chars = state.data.characters.map((c) => c.id);
    const manual = ui.tab === 'manual';
    let head;
    if (manual) {
      head = '<div class="composer-grid">' +
        '<div class="field"><label for="int-actor">插队发动者</label><select id="int-actor">' + optionList(chars, ui.actor) + '</select></div>' +
        '<div class="field"><label for="int-after">在第几步后</label><input id="int-after" type="number" min="' + state.engine.currentStep + '" max="' + state.engine.maxSteps + '" step="1" value="' + Math.max(ui.after, state.engine.currentStep) + '"></div>' +
        '<div class="field"><label for="int-name">技能名</label><input id="int-name" type="text" value="' + esc(ui.name) + '"></div>' +
        '</div>';
    } else {
      head = '<div class="composer-grid">' +
        '<div class="field"><label for="fu-actor">追加攻击执行者</label><select id="fu-actor">' + optionList(chars, ui.followActor) + '</select></div>' +
        '<div class="field"><label for="fu-trigger">触发者</label><select id="fu-trigger">' + optionList(chars, ui.actor) + '</select></div>' +
        '<div class="field"><label for="fu-name">技能名</label><input id="fu-name" type="text" value="' + esc(ui.followName) + '"></div>' +
        '</div>';
    }
    const draft = manual ? ui.draft : ui.followDraft;
    const which = manual ? 'manual' : 'followup';
    const builder = '<div class="builder" data-builder="' + which + '">' +
      '<div class="effect-row">' +
        '<div class="field"><label>效果</label><select class="eff-type">' +
          optSel('advance', '拉条 advance', ui.builder.type) +
          optSel('delay', '推条 delay', ui.builder.type) +
          optSel('add_buff', '加状态 add_buff', ui.builder.type) +
          optSel('remove_buff', '删状态 remove_buff', ui.builder.type) +
          optSel('trigger_followup', '追加 trigger_followup', ui.builder.type) +
        '</select></div>' +
        '<div class="field eff-target-wrap"><label>对象</label><select class="eff-target">' + optionList(chars, ui.builder.target) + '</select></div>' +
        '<div class="field eff-bp-wrap"><label>BP（万分之）</label><input class="eff-bp" type="number" min="1" step="100" value="' + esc(ui.builder.bp) + '"></div>' +
        '<div class="field eff-buff-wrap" hidden><label>buff_id</label><input class="eff-buffid" type="text" value="' + esc(ui.builder.buffid) + '"></div>' +
        '<div class="field eff-kind-wrap" hidden><label>状态类型</label><select class="eff-kind">' +
          optSel('speed_pct', 'speed_pct', ui.builder.kind) +
          optSel('speed_flat', 'speed_flat', ui.builder.kind) +
          optSel('freeze', 'freeze', ui.builder.kind) +
        '</select></div>' +
        '<div class="field eff-val-wrap" hidden><label>数值</label><input class="eff-val" type="number" step="100" value="' + esc(ui.builder.val) + '"></div>' +
        '<div class="field eff-turns-wrap" hidden><label>回合</label><input class="eff-turns" type="number" min="1" step="1" value="' + esc(ui.builder.turns) + '"></div>' +
        '<div class="field eff-fu-wrap" hidden><label>执行者</label><select class="eff-actor">' + optionList(chars, ui.builder.actor) + '</select></div>' +
        '<div class="field"><label>&nbsp;</label><button class="btn" data-add-effect="' + which + '">加入</button></div>' +
      '</div>' +
    '</div>';

    document.getElementById('composer-body').innerHTML =
      '<div class="tab-row">' +
        '<button class="btn' + (manual ? ' btn-primary' : '') + '" data-tab="manual">手动插队</button>' +
        '<button class="btn' + (!manual ? ' btn-primary' : '') + '" data-tab="followup">插入追加攻击</button>' +
      '</div>' +
      head + builder +
      '<div class="effects-pending">' + effectChips(draft, which) + '</div>' +
      '<div class="composer-actions">' +
        '<button class="btn btn-primary" data-insert="' + which + '">' +
          (manual ? '在第 N 步后插入插队' : '在当前步后插入追加攻击') + '</button>' +
        '<button class="btn btn-ghost" data-clear="' + which + '">清空效果</button>' +
        '<span class="io-msg" id="composer-msg"></span>' +
      '</div>' +
      '<div class="sched-list" id="sched-list"></div>';
    updateBuilderVisibility();
    renderScheduled();
  }

  function renderBuilderValues() {
    const row = document.querySelector('.builder .effect-row');
    if (!row) return;
    row.querySelector('.eff-bp').value = ui.builder.bp;
    row.querySelector('.eff-buffid').value = ui.builder.buffid;
    row.querySelector('.eff-val').value = ui.builder.val;
    row.querySelector('.eff-turns').value = ui.builder.turns;
  }

  function updateBuilderVisibility() {
    const row = document.querySelector('.builder .effect-row');
    if (!row) return;
    const type = row.querySelector('.eff-type').value;
    row.querySelector('.eff-target-wrap').hidden = type === 'trigger_followup';
    row.querySelector('.eff-bp-wrap').hidden = !(type === 'advance' || type === 'delay');
    row.querySelector('.eff-buff-wrap').hidden = !(type === 'add_buff' || type === 'remove_buff');
    row.querySelector('.eff-kind-wrap').hidden = !(type === 'add_buff' || type === 'remove_buff');
    row.querySelector('.eff-val-wrap').hidden = type !== 'add_buff';
    row.querySelector('.eff-turns-wrap').hidden = type !== 'add_buff';
    row.querySelector('.eff-fu-wrap').hidden = type !== 'trigger_followup';
  }

  function readBuilder() {
    const row = document.querySelector('.builder .effect-row');
    const type = row.querySelector('.eff-type').value;
    const target = row.querySelector('.eff-target').value;
    if (type === 'advance' || type === 'delay') {
      const bp = Number(row.querySelector('.eff-bp').value);
      if (!Number.isInteger(bp) || bp <= 0) throw new Error('BP 必须是正整数');
      return { type: type, target: target, bp: bp };
    }
    if (type === 'add_buff') {
      const buffId = row.querySelector('.eff-buffid').value.trim();
      const kind = row.querySelector('.eff-kind').value;
      const value = Number(row.querySelector('.eff-val').value);
      const turns = Number(row.querySelector('.eff-turns').value);
      if (!buffId) throw new Error('状态需要 buff_id');
      if (!Number.isInteger(value)) throw new Error('状态数值必须是整数');
      if (!Number.isInteger(turns) || turns <= 0) throw new Error('状态回合数必须是正整数');
      return { type: 'add_buff', target: target, buff_id: buffId, kind: kind, value: value, turns: turns };
    }
    if (type === 'remove_buff') {
      const buffId = row.querySelector('.eff-buffid').value.trim();
      const kind = row.querySelector('.eff-kind').value;
      const eff = { type: 'remove_buff', target: target };
      if (buffId) eff.buff_id = buffId;
      if (kind) eff.kind = kind;
      return eff;
    }
    if (type === 'trigger_followup') {
      return { type: 'trigger_followup', actor: row.querySelector('.eff-actor').value, skill: { name: 'manual_followup', effects: [] } };
    }
    throw new Error('未知效果类型');
  }

  function renderScheduled() {
    const box = document.getElementById('sched-list');
    if (!box) return;
    const items = state.engine.scheduledInterrupts();
    if (!items.length) { box.innerHTML = ''; return; }
    const manualSkills = new Set(state.sessionInterrupts.map((s) => s.skill));
    box.innerHTML = '<div class="sched-head">待触发的插队</div>' + items.map((it) => {
      const isManual = manualSkills.has(it.skill);
      const desc = (it.skill.effects || []).map(effectDescription).join('；') || '（空效果）';
      return '<div class="sched-item">' +
        '<span class="mono">第 ' + it.after_step + ' 步后</span>' +
        '<span class="mono">' + esc(it.actor_id) + '</span>' +
        '<span class="grow">' + esc(it.skill.name || '') + ' · ' + esc(desc) + '</span>' +
        '<span class="mono" style="color:var(--ink-faint)">' + (isManual ? '手动' : '样例') + '</span>' +
        (isManual ? '<button class="chip-btn" data-cancel="' + esc(String(it.after_step) + '|' + it.actor_id + '|' + (it.skill.name || '')) + '">取消</button>' : '') +
        '</div>';
    }).join('');
  }

  // ---------------------------------------------------------------- render: all

  function renderAll() {
    renderStatusbar();
    renderTracks();
    renderForecast();
    renderTrace();
    renderReplaybar();
    renderComposer();
  }

  // ---------------------------------------------------------------- composer actions

  function composerMsg(msg, cls) {
    const el = document.getElementById('composer-msg');
    if (!el) return;
    el.textContent = msg;
    el.className = 'io-msg' + (cls ? ' ' + cls : '');
  }

  function insertManual() {
    try {
      if (state.engine.isFinished) throw new Error('推演已到上限；请先回到较早的步再插入。');
      const afterEl = document.getElementById('int-after');
      const after = Number(afterEl.value);
      if (!Number.isInteger(after) || after < state.engine.currentStep) {
        throw new Error('「在第几步后」不能早于当前第 ' + state.engine.currentStep + ' 步');
      }
      if (after > state.engine.maxSteps) throw new Error('不能超过推演上限 ' + state.engine.maxSteps);
      if (ui.draft.length === 0 && !ui.name.trim()) throw new Error('请填写技能名或至少一个效果');
      const skill = { name: ui.name.trim() || 'manual_ult', effects: ui.draft.slice() };
      state.engine.scheduleInterrupt(after, ui.actor, skill);
      state.sessionInterrupts.push({ after_step: after, actor_id: ui.actor, skill: skill, uid: 'm' + Date.now() + '_' + ui.actor });
      state.snapReplay = null;
      ui.after = after;
      // Everything up to `after` steps that already ran only needs the new
      // interrupt visible in the prediction from now on.
      state.prediction = [];
      state.predPos = 0;
      ensurePrediction();
      renderAll();
      composerMsg('已插入：第 ' + after + ' 步后由 ' + ui.actor + ' 发动「' + skill.name + '」。', 'ok');
    } catch (err) {
      composerMsg(err.message, 'bad');
    }
  }

  function insertFollowup() {
    try {
      if (state.engine.isFinished) throw new Error('推演已到上限；请先回到较早的步再插入。');
      const name = (ui.followName || '').trim() || 'manual_chain';
      const followSkill = { name: name, effects: ui.followDraft.slice() };
      const triggerSkill = {
        name: 'queue_' + name,
        effects: [{ type: 'trigger_followup', actor: ui.followActor, skill: followSkill }],
      };
      const after = state.engine.currentStep;
      state.engine.scheduleInterrupt(after, ui.actor, triggerSkill);
      state.sessionInterrupts.push({ after_step: after, actor_id: ui.actor, skill: triggerSkill, uid: 'f' + Date.now() + '_' + ui.actor });
      state.snapReplay = null;
      state.prediction = [];
      state.predPos = 0;
      ensurePrediction();
      renderAll();
      composerMsg('已插入：第 ' + after + ' 步后 ' + ui.actor + ' 触发 ' + ui.followActor +
        ' 的追加攻击「' + name + '」（FIFO）。', 'ok');
    } catch (err) {
      composerMsg(err.message, 'bad');
    }
  }

  function cancelManual(key) {
    const [afterStr, actor, name] = key.split('|');
    const idx = state.sessionInterrupts.findIndex((s) =>
      String(s.after_step) === afterStr && s.actor_id === actor && (s.skill.name || '') === name);
    if (idx < 0) return;
    state.sessionInterrupts.splice(idx, 1);
    const at = state.engine.currentStep;
    rebuildTo(at, { sessionInterrupts: state.sessionInterrupts.slice(), keepVerification: true });
    composerMsg('已取消该插队并回退重演到第 ' + at + ' 步。', 'ok');
    renderComposer();
  }

  function bindComposer() {
    const body = document.getElementById('composer-body');
    body.addEventListener('input', (ev) => {
      const t = ev.target;
      if (t.id === 'int-actor') ui.actor = t.value;
      else if (t.id === 'int-after') ui.after = Number(t.value);
      else if (t.id === 'int-name') ui.name = t.value;
      else if (t.id === 'fu-actor') ui.followActor = t.value;
      else if (t.id === 'fu-trigger') ui.actor = t.value;
      else if (t.id === 'fu-name') ui.followName = t.value;
      else if (t.classList.contains('eff-bp')) ui.builder.bp = t.value;
      else if (t.classList.contains('eff-buffid')) ui.builder.buffid = t.value;
      else if (t.classList.contains('eff-val')) ui.builder.val = t.value;
      else if (t.classList.contains('eff-turns')) ui.builder.turns = t.value;
    });
    body.addEventListener('change', (ev) => {
      const t = ev.target;
      if (t.classList.contains('eff-type')) { ui.builder.type = t.value; updateBuilderVisibility(); renderBuilderValues(); }
      else if (t.classList.contains('eff-target')) ui.builder.target = t.value;
      else if (t.classList.contains('eff-kind')) ui.builder.kind = t.value;
      else if (t.classList.contains('eff-actor')) ui.builder.actor = t.value;
    });
    body.addEventListener('click', (ev) => {
      const tab = ev.target.closest('[data-tab]');
      if (tab) { ui.tab = tab.getAttribute('data-tab'); renderComposer(); return; }
      const add = ev.target.closest('[data-add-effect]');
      if (add) {
        const which = add.getAttribute('data-add-effect');
        try {
          const eff = readBuilder();
          if (which === 'manual') ui.draft.push(eff); else ui.followDraft.push(eff);
          renderComposer();
          composerMsg('效果已加入待生效列表。', 'ok');
        } catch (err) { composerMsg(err.message, 'bad'); }
        return;
      }
      const rm = ev.target.closest('[data-remove-effect]');
      if (rm) {
        const which = rm.getAttribute('data-remove-effect');
        const i = Number(rm.getAttribute('data-index'));
        if (which === 'manual') ui.draft.splice(i, 1); else ui.followDraft.splice(i, 1);
        renderComposer();
        return;
      }
      const clr = ev.target.closest('[data-clear]');
      if (clr) {
        if (clr.getAttribute('data-clear') === 'manual') ui.draft = []; else ui.followDraft = [];
        renderComposer();
        return;
      }
      const ins = ev.target.closest('[data-insert]');
      if (ins) {
        if (ins.getAttribute('data-insert') === 'manual') insertManual(); else insertFollowup();
        return;
      }
      const cancel = ev.target.closest('[data-cancel]');
      if (cancel) cancelManual(cancel.getAttribute('data-cancel'));
    });
  }

  // ---------------------------------------------------------------- io

  function setIoMsg(msg, cls) {
    for (const id of ['io-msg', 'case-msg']) {
      const el = document.getElementById(id);
      if (!el) continue;
      el.textContent = msg;
      el.className = 'io-msg' + (cls ? ' ' + cls : '');
    }
  }

  function loadCaseText(text) {
    let data;
    try {
      data = JSON.parse(text);
    } catch (err) {
      setIoMsg('JSON 解析失败：' + err.message, 'bad');
      return;
    }
    try {
      applyCase(data, {});
    } catch (err) {
      setIoMsg('载入失败：' + err.message, 'bad');
    }
  }

  function copyText(text, label) {
    if (!text) { setIoMsg('没有可复制的内容。', 'bad'); return; }
    const done = () => setIoMsg('已复制' + (label || '') + '（' + (text.length / 1024).toFixed(1) + ' KB）。', 'ok');
    const fail = () => {
      const ta = document.getElementById('export-output');
      if (ta && text === ta.value) { ta.focus(); ta.select(); }
      setIoMsg('剪贴板不可用，已选中文本，请手动复制。', 'bad');
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, fail);
    } else {
      fail();
    }
  }

  /**
   * Snapshots are not retained per step; when they are requested we replay the
   * case deterministically up to `limit` and attach each step's snapshot.
   */
  function collectSnapshots(limit) {
    if (state.snapReplay && state.snapReplay.n >= limit && state.snapReplay.session === state.sessionInterrupts) {
      return state.snapReplay.snaps;
    }
    const engine = new TurnGaugeEngine(state.data);
    for (const it of state.sessionInterrupts) engine.scheduleInterrupt(it.after_step, it.actor_id, it.skill);
    const snaps = [];
    for (let i = 0; i < limit; i++) {
      const r = engine.runStep({ withSnapshot: true });
      if (!r) break;
      snaps.push(r.snapshot);
    }
    state.snapReplay = { n: snaps.length, session: state.sessionInterrupts, snaps: snaps };
    return snaps;
  }

  function buildReport(opts) {
    opts = opts || {};
    const includeSnapshot = opts.includeSnapshot !== false;
    const limit = Math.max(0, opts.limit === undefined ? state.history.length : opts.limit);
    const caps = Math.min(limit, state.history.length);
    const snaps = includeSnapshot ? collectSnapshots(caps) : [];
    const steps = state.history.slice(0, caps).map((r, i) => {
      const out = {
        step: r.step, kind: r.kind, actor_id: r.actor_id, skill_name: r.skill_name,
        ordinary_turn: r.ordinary_turn, time_exact: r.time_exact, dt_exact: r.dt_exact,
        events: r.events,
      };
      if (includeSnapshot) out.snapshot = snaps[i] || null;
      return out;
    });
    const v = state.verification;
    return {
      schema: 'turn-gauge-battle-report/v1',
      generated_at: nowStamp(),
      arithmetic: 'exact rational BigInt p/q',
      config: {
        track_length: state.data.track_length,
        max_steps: state.engine.maxSteps,
        case: state.data,
      },
      manual_interrupts: state.sessionInterrupts.map((s) => ({
        after_step: s.after_step, actor_id: s.actor_id, skill: s.skill,
      })),
      verification: {
        checked: v.checked, matched: v.matched,
        mismatched: v.mismatches.length, mismatches: v.mismatches,
      },
      total_steps: state.history.length,
      exported_steps: steps.length,
      steps: steps,
    };
  }

  function bindIo() {
    document.getElementById('btn-load-json').addEventListener('click', () => {
      loadCaseText(document.getElementById('case-input').value);
    });
    document.getElementById('btn-fill-sample').addEventListener('click', () => {
      document.getElementById('case-input').value = JSON.stringify(window.TG_SAMPLE_CASE, null, 2);
      setIoMsg('已在输入框填入内置样例。按「载入 JSON」生效。', 'ok');
    });
    document.getElementById('btn-fill-stress').addEventListener('click', () => {
      document.getElementById('case-input').value = JSON.stringify(buildStressCase(), null, 2);
      setIoMsg('已生成 16 角色 / 5000 指令压力样例：' + document.getElementById('case-input').value.length + ' 字节。按「载入 JSON」生效。', 'ok');
    });
    document.getElementById('btn-export').addEventListener('click', () => {
      try {
        const includeSnap = document.getElementById('export-snap').checked;
        const limitVal = document.getElementById('export-limit').value.trim();
        const limit = limitVal === '' ? state.history.length : Number(limitVal);
        if (!Number.isInteger(limit) || limit < 0) throw new Error('导出行数必须是非负整数');
        // Snapshot-bearing reports grow with exact rational denominator size;
        // keep the browser responsive by capping a single download.
        const MAX_SNAP_ROWS = 600;
        if (includeSnap && limit > MAX_SNAP_ROWS) {
          throw new Error('含快照的单次导出最多 ' + MAX_SNAP_ROWS + ' 步（精确分母会持续变大）。' +
            '可取消「包含快照」导出全部，或把导出行数设为 ≤ ' + MAX_SNAP_ROWS + '。');
        }
        const report = buildReport({ includeSnapshot: includeSnap, limit: limit });
        const text = JSON.stringify(report, null, 2);
        document.getElementById('export-output').value = text;
        setIoMsg('战报已生成：' + report.exported_steps + ' 步，' + (text.length / 1024).toFixed(1) + ' KB。用「复制战报」导出。', 'ok');
      } catch (err) {
        setIoMsg('导出失败：' + err.message, 'bad');
      }
    });
    document.getElementById('btn-copy-report').addEventListener('click', () => copyText(document.getElementById('export-output').value, '战报'));
    document.getElementById('btn-copy-case').addEventListener('click', () => copyText(document.getElementById('case-input').value, '样例 JSON'));
  }

  // ---------------------------------------------------------------- stress case

  function buildStressCase() {
    const chars = Array.from({ length: 16 }, (_, i) => {
      const id = 'char' + String(i).padStart(2, '0');
      const effects = [];
      if (i % 4 === 0) effects.push({ type: 'advance', target: 'char15', bp: 900 });
      if (i % 4 === 1) effects.push({ type: 'delay', target: 'char01', bp: 700 });
      if (i % 4 === 2) effects.push({ type: 'add_buff', target: 'char05', buff_id: 'sp' + i, kind: 'speed_pct', value: 300, turns: 2 });
      if (i % 4 === 3) effects.push({ type: 'trigger_followup', actor: 'char09', skill: { name: 'chain', effects: [] } });
      if (i === 3) effects.push({ type: 'add_buff', target: 'char07', buff_id: 'ice' + i, kind: 'freeze', value: 1, turns: 1 });
      return {
        id: id,
        base_speed: 65 + i * 9,
        initial_distance: i === 0 ? 0 : 10000,
        initial_buffs: i === 2 ? [{ buff_id: 'frz0', kind: 'freeze', value: 1, turns: 1 }] : [],
        default_skill: { name: 'skill' + i, effects: effects },
      };
    });
    const script_actions = [];
    for (let t = 1; t <= 5000; t++) {
      script_actions.push({
        turn_index: t,
        actor_id: chars[(t * 7) % 16].id,
        skill: { name: 'scripted_' + t, effects: [{ type: 'advance', target: 'char03', bp: 200 }] },
      });
    }
    const interrupts = [];
    for (let s = 20; s <= 4970; s += 137) {
      interrupts.push({
        after_step: s,
        actor_id: chars[s % 16].id,
        skill: { name: 'int_' + s, effects: [{ type: 'delay', target: 'char11', bp: 300 }] },
      });
    }
    return { track_length: 10000, max_steps: 5000, characters: chars, script_actions: script_actions, interrupts: interrupts };
  }

  // ---------------------------------------------------------------- boot

  function bindMasthead() {
    document.getElementById('btn-load-sample').addEventListener('click', () => {
      try { applyCase(window.TG_SAMPLE_CASE, {}); } catch (err) { setIoMsg(err.message, 'bad'); }
    });
    document.getElementById('btn-load-stress').addEventListener('click', () => {
      try { applyCase(buildStressCase(), {}); } catch (err) { setIoMsg(err.message, 'bad'); }
    });
    document.getElementById('btn-reset').addEventListener('click', () => {
      state.sessionInterrupts = [];
      ui.draft = [];
      ui.followDraft = [];
      rebuildTo(0, { sessionInterrupts: [], keepVerification: false });
      setIoMsg('已重置到第 0 步，手动插队已清空。', 'ok');
    });
  }

  function bindReplay() {
    const bar = document.getElementById('replaybar');
    bar.addEventListener('click', (ev) => {
      const btn = ev.target.closest('button[data-act]');
      if (!btn || btn.disabled) return;
      const act = btn.getAttribute('data-act');
      if (act === 'step') stepAndRender();
      else if (act === 'back') goToStep(state.engine.currentStep - 1);
      else if (act === 'first') goToStep(0);
      else if (act === 'run') runAll();
    });
  }

  function bindStatic() {
    document.getElementById('trace-list').addEventListener('click', (ev) => {
      const row = ev.target.closest('[data-step]');
      if (!row) return;
      state.selectedStep = Number(row.getAttribute('data-step'));
      renderTrace();
    });
    document.addEventListener('click', (ev) => {
      if (ev.target.id === 'btn-repredict') {
        state.prediction = [];
        state.predPos = 0;
        renderAll();
      } else if (ev.target.id === 'btn-crosscheck') {
        crossCheck20();
      }
    });
  }

  function boot() {
    state = freshState(window.TG_SAMPLE_CASE, {});
    ui.actor = window.TG_SAMPLE_CASE.characters[0].id;
    ui.followActor = ui.actor;
    ui.builder.target = ui.actor;
    ui.builder.actor = ui.actor;
    document.getElementById('case-input').value = JSON.stringify(window.TG_SAMPLE_CASE, null, 2);
    bindMasthead();
    bindReplay();
    bindComposer();
    bindStatic();
    bindIo();
    renderAll();
    setIoMsg('内置样例已载入：4 角色，15 步上限。可直接单步或全量推演。', 'ok');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
