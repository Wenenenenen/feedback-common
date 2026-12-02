/* 拍点换谱台 — page shell and interaction. */
(function () {
  'use strict';
  const E = window.ScoreSwitch;
  const SAMPLE = {
    initial: '营地',
    segments: [
      { id: '营地', bpm: [120, 1], beatsPerBar: 4, toneHz: 440 },
      { id: '山径', bpm: [137, 1], beatsPerBar: 3, toneHz: 660 },
    ],
    edges: [
      { from: '营地', to: '山径', grid: 'beat', entryBeat: 1, fadeBeats: [1, 2] },
      { from: '山径', to: '营地', grid: 'bar', entryBeat: 0, fadeBeats: [1, 1] },
    ],
    requests: [
      { frame: 20000, priority: 1, to: '山径' },
      { frame: 58000, priority: 1, to: '营地' },
    ],
  };

  const $ = (id) => document.getElementById(id);
  const FRAME_RATE = 60;
  const SEG_HUES = ['--seg-1', '--seg-2', '--seg-3', '--seg-4', '--seg-5', '--seg-6', '--seg-7', '--seg-8'];
  const TICK_LABELS = { accepted: '接受', rejected: '拒绝', cancelled: '取消', skipped: '跳过' };

  const app = {
    raw: null,
    score: null,
    engine: null,
    sr: 48000,
    requests: [],
    dispositions: [],
    seq: 0,
    cur: 0,
    playing: false,
    zoomFrames: 48000,
    autoFollow: true,
    page: 0,
    pageSize: 200,
    filter: 'all',
    exportTab: 'json',
    audio: null,
    lastTickFrame: null,
  };

  const fmtInt = (n) => (Number.isFinite(n) ? Math.round(n).toLocaleString('en-US') : '—');
  const fmtNum = (n, d) => (Number.isFinite(n) ? Number(n).toFixed(d == null ? 3 : d) : '—');
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const css = (name) => (app.palette && app.palette[name]) ||
    getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const segVar = (id) => {
    const segs = app.score ? [...app.score.segments.keys()] : [];
    const i = segs.indexOf(id);
    return SEG_HUES[(i < 0 ? 0 : i) % SEG_HUES.length];
  };
  const segColor = (id) => css(segVar(id));
  function refreshPalette() {
    const names = ['--ink-2', '--ink-3', '--line', '--accent', '--ok', '--bad', '--warn', '--playhead', '--mono', '--surface'];
    const cs = getComputedStyle(document.documentElement);
    const p = {};
    for (const n of names) p[n] = cs.getPropertyValue(n).trim();
    for (const n of SEG_HUES) p[n] = cs.getPropertyValue(n).trim();
    app.palette = p;
  }

  /* ---------- score handling ---------- */
  function loadScore(raw, sourceLabel, keepView) {
    const v = E.validateScore(raw);
    if (v.errors.length) return v.errors;
    app.raw = raw;
    app.score = v.score;
    app.engine = E.makeEngine(v.score, app.sr);
    app.requests = (raw.requests || []).map((r, i) => ({
      id: ++app.seq,
      frame: Number(r.frame) || 0,
      priority: Number.isFinite(Number(r.priority)) ? Number(r.priority) : 0,
      to: String(r.to),
      sourceIndex: i,
    }));
    app.filter = 'all';
    app.page = 0;
    if (!keepView) {
      app.cur = 0;
      app.zoomFrames = 48000;
      app.autoFollow = true;
      $('follow').checked = true;
      document.querySelectorAll('.zoom [data-zoom]').forEach((x) => {
        x.setAttribute('aria-pressed', String(Number(x.dataset.zoom) === 48000));
      });
    }
    recompute();
    renderScore();
    $('sourcedNote').textContent = sourceLabel;
    return null;
  }

  function recompute() {
    if (!app.engine) return;
    const norm = E.normalizeRequests(app.requests.map((r) => ({
      frame: r.frame, priority: r.priority, to: r.to,
    })));
    // keep the editor's own ids tied to the normalized records
    norm.requests.forEach((n, i) => { n.uid = app.requests[i].id; });
    const t0 = performance.now();
    const st = app.engine.run(norm.requests);
    const ms = performance.now() - t0;
    app.dispositions = st.dispositions;
    app.requests = app.requests.map((r, i) => {
      const d = st.dispositions[i];
      return { ...r, decision: d ? d.decision : 'skipped' };
    });
    const wasPlaying = app.playing;
    if (wasPlaying) pause();
    app.runMs = ms;
    buildEventFrames();
    app.reqSorted = app.requests.slice().sort((a, b) => a.frame - b.frame);
    app.lastFrame = st.lastFrame;
    app.cur = clamp(app.cur, 0, Math.max(0, st.lastFrame + app.sr * 2));
    app.lastEventFrame = st.lastFrame;
    renderSummary();
    renderNow();
    renderRequests();
    renderExport();
    drawTimeline();
  }

  /* ---------- masthead / summary ---------- */
  function renderSummary() {
    const st = app.engine.state;
    $('statReqs').textContent = fmtInt(app.requests.length);
    $('statSwitches').textContent = fmtInt(st.transitions.length);
    $('statMs').textContent = fmtNum(app.runMs, 1) + ' ms';
    $('srNote').textContent = fmtInt(app.sr) + ' Hz';
    $('samplerChip').textContent = fmtInt(app.sr) + ' Hz';
    const accept = app.dispositions.filter((d) => d.decision === 'accepted').length;
    const rej = app.dispositions.filter((d) => d.decision === 'rejected').length;
    $('statAccept').textContent = fmtInt(accept);
    $('statReject').textContent = fmtInt(rej);
    const cap = app.raw && app.raw.segments ? app.raw.segments.length : 0;
    $('capChip').textContent = `${cap}/32 段`;
    $('capChip').classList.toggle('warn', cap >= 30);
    $('timelineHorizon').textContent = `尾帧 ${fmtInt(st.lastFrame)}`;
  }

  /* ---------- transport ---------- */
  function currentBlock() {
    if (!app.engine) return null;
    const st = app.engine.state;
    if (!st.blocks.length) return null;
    return app.engine.blockAt(app.cur);
  }

  function buildEventFrames() {
    const st = app.engine ? app.engine.state : null;
    if (!st) { app.events = [0]; return; }
    const set = new Set([0]);
    for (const b of st.blocks) { set.add(b.start); if (b.fadeEnd != null) set.add(b.fadeEnd); }
    for (const r of app.requests) set.add(r.frame);
    app.events = [...set].sort((a, b) => a - b);
  }

  function nextEventAfter(frame) {
    const ev = app.events || [];
    let lo = 0, hi = ev.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (ev[m] <= frame) lo = m + 1; else hi = m; }
    return lo < ev.length ? ev[lo] : null;
  }

  function prevEventBefore(frame) {
    const ev = app.events || [];
    let lo = 0, hi = ev.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (ev[m] < frame) lo = m + 1; else hi = m; }
    return lo > 0 ? ev[lo - 1] : 0;
  }

  function renderNow() {
    if (!app.engine) return;
    const d = app.engine.describeAt(app.cur);
    const seg = app.score.segments.get(d.logical);
    const col = segColor(d.logical);
    const dot = $('nowDot');
    dot.style.background = col;
    dot.style.borderColor = col;
    $('nowSeg').textContent = d.logical;
    const blk = app.engine.blockAt(app.cur);
    const sinceStart = app.cur - blk.start;
    const inBar = Math.floor(d.beat / seg.beatsPerBar) + 1;
    const beatInBar = d.beat - Math.floor(d.beat / seg.beatsPerBar) * seg.beatsPerBar;
    $('nowSub').textContent =
      `${fmtNum(seg.bpmNum / seg.bpmDen, 3).replace(/0+$/, '').replace(/\.$/, '')} BPM · ${seg.beatsPerBar}/4 · 逻辑段起于第 ${fmtInt(blk.start)} 帧（+${fmtInt(sinceStart)}）`;

    $('roFrame').textContent = fmtInt(app.cur);
    const sec = app.cur / app.sr;
    $('roTime').innerHTML = `${sec.toFixed(3)}<small>s</small>`;
    const shown = d.fade ? d.mixedBeat : d.beat;
    $('roBeat').innerHTML = `${fmtNum(shown, 3)}<small>拍</small>`;
    $('roBar').innerHTML = `${inBar}<small>·</small>${fmtNum(beatInBar, 3)}`;

    const fadeBox = $('fadeMeter');
    const idle = $('fadeIdle');
    if (d.fade) {
      fadeBox.hidden = false;
      idle.hidden = true;
      const a = css(segVar(d.fade.from));
      const b = css(segVar(d.fade.to));
      $('fadeFrom').style.flex = String(1 - d.fade.progress);
      $('fadeFrom').style.background = a;
      $('fadeTo').style.flex = String(d.fade.progress);
      $('fadeTo').style.background = b;
      $('fadeLegend').innerHTML =
        `<span>${d.fade.from} <b>${fmtNum((1 - d.fade.progress) * 100, 0)}%</b></span>` +
        `<span>${d.fade.to} <b>${fmtNum(d.fade.progress * 100, 0)}%</b></span>`;
      $('fadeRange').textContent = `${fmtInt(d.fade.start)} → ${fmtInt(d.fade.end)} · 入口拍 ${d.fade.entryBeat} · ${d.fade.fadeBeats} 拍`;
    } else {
      fadeBox.hidden = true;
      idle.hidden = false;
      const p = app.engine.state.pending;
      idle.textContent = p
        ? `待切：${p.from} → ${p.to}，第 ${fmtInt(p.start)} 帧开淡化`
        : '无淡化进行中';
    }
    const mixLine = d.fade
      ? d.mix.map((m) => `${m.segId} ${fmtNum(m.gain * 100, 0)}%`).join('  +  ')
      : `${d.logical} 100%`;
    $('roMix').textContent = mixLine;
    const nextEv = nextEventAfter(app.cur);
    $('roNext').textContent = nextEv == null ? '—' : fmtInt(nextEv);
    drawTimeline();
  }

  function seek(frame) {
    if (!app.engine) return;
    app.cur = clamp(Math.round(frame), 0, 1e9);
    app.lastTickFrame = null;
    renderNow();
    if (app.playing) {
      if (AUDIO.playing) {
        // Jumping while sound is on keeps sound on, from the new spot.
        const ctx = AUDIO.ctx;
        AUDIO.posFrame = app.cur;
        AUDIO.nextTime = ctx.currentTime + 0.12;
        for (const n of AUDIO.activeNodes) { try { n.stop(); } catch (e) { /* stopped */ } }
        AUDIO.activeNodes.clear();
      } else if (AUDIO.ctx) {
        // Silent playback stays silent after a jump.
        stopAudio();
        AUDIO.posFrame = null;
      }
    }
  }

  /* ---------- audio ---------- */
  const AUDIO = {
    ctx: null,
    master: null,
    activeNodes: new Set(),
    nextTime: 0,
    tickFrame: null,
    playing: false,
  };

  function ensureAudio() {
    if (AUDIO.ctx) return AUDIO.ctx;
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return null;
    let ctx;
    try { ctx = new Ctor({ sampleRate: app.sr }); } catch (e) { ctx = new Ctor(); }
    if (ctx.sampleRate !== app.sr) {
      // The device refused 48 kHz; adopt its rate so clicks and frame math agree.
      app.sr = ctx.sampleRate;
      if (app.score) {
        app.engine = E.makeEngine(app.score, app.sr);
        recompute();
      }
    }
    const master = ctx.createGain();
    master.gain.value = 0.32;
    master.connect(ctx.destination);
    AUDIO.ctx = ctx;
    AUDIO.master = master;
    AUDIO.nextTime = 0;
    return ctx;
  }

  function click(segId, accent, when, gain) {
    const ctx = AUDIO.ctx;
    if (!ctx) return;
    const t = Math.max(when, ctx.currentTime + 0.001);
    const seg = app.score.segments.get(segId);
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = 'triangle';
    const hz = (seg.toneHz || 440) * (accent ? 1 : 0.75);
    osc.frequency.setValueAtTime(hz, t);
    const dur = accent ? 0.075 : 0.05;
    const peak = (accent ? 0.6 : 0.35) * (gain == null ? 1 : gain);
    env.gain.setValueAtTime(0.0001, t);
    env.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + 0.004);
    env.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(env);
    env.connect(AUDIO.master);
    osc.start(t);
    osc.stop(t + dur + 0.02);
    osc.onended = () => { AUDIO.activeNodes.delete(osc); };
    AUDIO.activeNodes.add(osc);
  }

  function stopAudio() {
    AUDIO.playing = false;
    AUDIO.posFrame = null;
    for (const n of AUDIO.activeNodes) { try { n.stop(); } catch (e) { /* already stopped */ } }
    AUDIO.activeNodes.clear();
    if (AUDIO.ctx) { AUDIO.ctx.suspend().catch(() => {}); }
    updateAudioLabel();
  }

  function startAudio() {
    const ctx = ensureAudio();
    if (!ctx) { $('audioState').textContent = '此浏览器不支持 Web Audio'; return; }
    ctx.resume().catch(() => {});
    AUDIO.playing = true;
    // Skip the dead time while a new fade is still ahead: start on the next
    // event so stepping through a switch does not mean seconds of silence.
    const nextFade = nextFadeStart(app.cur);
    AUDIO.posFrame = nextFade == null ? app.cur : nextFade;
    if (AUDIO.posFrame !== app.cur) app.cur = AUDIO.posFrame;
    AUDIO.nextTime = ctx.currentTime + 0.12;
    AUDIO.master.gain.setTargetAtTime(0.32, ctx.currentTime, 0.02);
    updateAudioLabel();
  }

  function nextFadeStart(frame) {
    const st = app.engine.state;
    let best = null;
    for (const b of st.blocks) {
      if (b.fadeEnd != null && b.start > frame && (best == null || b.start < best)) best = b.start;
    }
    return best;
  }

  function updateAudioLabel() {
    const el = $('audioState');
    el.textContent = AUDIO.playing ? '合成节拍 开' : '合成节拍 关';
    el.classList.toggle('live', AUDIO.playing);
    $('btnAudio').setAttribute('aria-pressed', String(AUDIO.playing));
  }

  function pumpAudio() {
    const ctx = AUDIO.ctx;
    if (!ctx || !AUDIO.playing) return;
    if (AUDIO.posFrame == null) { AUDIO.posFrame = app.cur; AUDIO.nextTime = ctx.currentTime + 0.10; }
    const ahead = ctx.currentTime + 0.20;
    const wantFrames = Math.round((ahead - AUDIO.nextTime) * app.sr);
    if (wantFrames <= 0) return;
    const f0 = AUDIO.posFrame;
    const f1 = f0 + wantFrames;
    const ticks = app.engine.ticksBetween(f0, f1);
    for (const tk of ticks) {
      const when = AUDIO.nextTime + (tk.frame - f0) / app.sr;
      click(tk.segId, tk.accent, when, tk.gain);
    }
    AUDIO.posFrame = f1;
    AUDIO.nextTime += wantFrames / app.sr;
  }

  /* ---------- playback loop ---------- */
  let rafId = null;
  let lastTs = 0;
  function loop(ts) {
    if (!app.playing) return;
    if (!lastTs) lastTs = ts;
    const dt = Math.min(0.1, (ts - lastTs) / 1000);
    lastTs = ts;
    pumpAudio();
    if (AUDIO.playing && AUDIO.ctx) {
      // Follow the audio clock: the frame that is sounding right now is the
      // scheduled front minus however far ahead of the clock it was queued.
      const ahead = Math.max(0, (AUDIO.nextTime - AUDIO.ctx.currentTime) * app.sr);
      const target = Math.max(0, AUDIO.posFrame - Math.round(ahead));
      app.cur = Math.max(app.cur, target);
    } else {
      app.cur = app.cur + Math.round(dt * app.sr);
    }
    renderNow();
    rafId = requestAnimationFrame(loop);
  }

  function play() {
    if (!app.engine) return;
    ensureAudio();
    if (AUDIO.ctx) { AUDIO.ctx.resume().catch(() => {}); }
    app.playing = true;
    lastTs = 0;
    if ($('follow').checked) app.autoFollow = true;
    startAudio();
    $('btnPlay').innerHTML = ICON.pause + '<span>暂停</span>';
    $('btnPlay').setAttribute('aria-label', '暂停');
    rafId = requestAnimationFrame(loop);
  }

  function pause() {
    app.playing = false;
    if (rafId) cancelAnimationFrame(rafId);
    rafId = null;
    stopAudio();
    $('btnPlay').innerHTML = ICON.play + '<span>播放</span>';
    $('btnPlay').setAttribute('aria-label', '播放');
  }

  function toggle() { if (app.playing) pause(); else play(); }

  /* ---------- timeline drawing ---------- */
  function niceStep(frames) {
    const steps = [120, 240, 480, 960, 1920, 4800, 9600, 24000, 48000, 96000, 240000, 480000, 960000, 2400000, 4800000, 9600000];
    for (const s of steps) if (s >= frames) return s;
    return 9600000;
  }

  function drawTimeline() {
    const canvas = $('timeline');
    if (!canvas || !app.engine) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const rows = app.score ? app.score.segments.size : 2;
    const wantH = clamp(64 + rows * 32, 132, 300);
    if (Number(canvas.dataset.h) !== wantH) {
      canvas.dataset.h = String(wantH);
      canvas.style.height = wantH + 'px';
    }
    const rect = canvas.getBoundingClientRect();
    const W = Math.max(200, Math.round(rect.width));
    const H = Math.max(120, Math.round(rect.height));
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const st = app.engine.state;
    const lead = 8;
    const gutter = Math.min(72, Math.max(40, W * 0.09));
    if (app.autoFollow) {
      const half = app.zoomFrames / 2;
      app.viewStart = Math.max(0, app.cur - half);
      app.viewEnd = app.viewStart + app.zoomFrames;
    } else if (app.viewStart == null || app.viewEnd == null) {
      app.viewStart = 0;
      app.viewEnd = app.zoomFrames;
    }
    const v0 = app.viewStart, v1 = app.viewEnd;
    const span = v1 - v0;
    const plotL = gutter, plotR = W - lead;
    const x = (f) => plotL + ((f - v0) / span) * (plotR - plotL);
    const xToFrame = (px) => v0 + ((px - plotL) / (plotR - plotL)) * span;
    const segs = app.score.segments;
    const rowOf = new Map();
    [...segs.keys()].forEach((id, i) => rowOf.set(id, i));
    const rowH = Math.max(15, Math.min(26, (H - 64) / Math.max(1, segs.size)));
    const rowGap = 4;
    const top = 34;

    const ink2 = css('--ink-2'), ink3 = css('--ink-3'), line = css('--line');
    const accent = css('--accent');

    // time ruler
    ctx.font = '10px ' + css('--mono').replace(/"/g, '');
    ctx.textBaseline = 'alphabetic';
    const labelSlots = Math.max(2, Math.floor((plotR - plotL) / 96));
    const step = niceStep(span / labelSlots);
    const firstTick = Math.ceil(v0 / step) * step;
    for (let f = firstTick; f <= v1; f += step) {
      const px = x(f);
      if (px < plotL - 1 || px > plotR + 1) continue;
      ctx.strokeStyle = line;
      ctx.beginPath(); ctx.moveTo(px, 22); ctx.lineTo(px, 25); ctx.stroke();
      ctx.fillStyle = ink3;
      const label = step >= 1000000 ? (f / 1000000).toFixed(1) + 'M' : fmtInt(f);
      const tx = Math.min(plotR - 30, Math.max(plotL, px + 3));
      ctx.fillText(label, tx, 19);
    }

    // rows
    const keys = [...segs.keys()];
    const rowY = (id) => top + (rowOf.get(id) || 0) * (rowH + rowGap);
    // row labels in the left gutter
    ctx.font = '10.5px ' + css('--mono').replace(/"/g, '');
    for (const id of keys) {
      const y = rowY(id);
      ctx.fillStyle = ink3;
      const w = ctx.measureText(id).width;
      ctx.fillText(id, Math.max(2, gutter - 10 - w), y + rowH / 2 + 3.5);
    }
    ctx.strokeStyle = line;
    ctx.beginPath(); ctx.moveTo(gutter - 6, top - 6); ctx.lineTo(gutter - 6, top + keys.length * (rowH + rowGap)); ctx.stroke();

    // blocks: bands across their row with fade ramps
    let bLo = 0; const bHi = st.blocks.length;
    { let lo = 0, hi = st.blocks.length; while (lo < hi) { const m = (lo + hi) >> 1; if (st.blocks[m].start < v0) lo = m + 1; else hi = m; } bLo = Math.max(0, lo - 2); }
    for (let i = bLo; i < bHi; i++) {
      const b = st.blocks[i];
      if (b.start > v1) break;
      const endF = i + 1 < st.blocks.length ? st.blocks[i + 1].start : Math.max(app.lastEventFrame || 0, b.start) + app.sr * 0.5;
      if (endF < v0 || b.start > v1) continue;
      const y = rowY(b.segId) + 3;
      const h = rowH - 6;
      const col = segColor(b.segId);
      const bx0 = Math.max(x(b.start), x(v0));
      const bx1 = Math.min(x(endF), x(v1));
      if (bx1 <= bx0) continue;
      ctx.fillStyle = withAlpha(col, 0.16);
      ctx.fillRect(bx0, y, bx1 - bx0, h);
      ctx.strokeStyle = col;
      ctx.globalAlpha = 0.55;
      ctx.beginPath();
      ctx.moveTo(bx0, y + h); ctx.lineTo(bx0, y); ctx.lineTo(bx1, y); ctx.lineTo(bx1, y + h);
      ctx.stroke();
      ctx.globalAlpha = 1;
      // fade ramp: old segment fades out over this block's fade, new fades in
      if (b.fadeEnd != null) {
        const fx0 = Math.max(x(b.start), x(v0));
        const fx1 = Math.min(x(b.fadeEnd), x(v1));
        if (fx1 > fx0) {
          ctx.fillStyle = withAlpha(col, 0.34);
          ctx.beginPath();
          ctx.moveTo(fx0, y + h);
          ctx.lineTo(fx1, y);
          ctx.lineTo(fx1, y + h);
          ctx.closePath();
          ctx.fill();
          const prev = st.blocks[i - 1];
          if (prev) {
            const pcol = segColor(prev.segId);
            const py = rowY(prev.segId) + 3;
            ctx.fillStyle = withAlpha(pcol, 0.30);
            ctx.beginPath();
            ctx.moveTo(fx0, py);
            ctx.lineTo(fx1, py);
            ctx.lineTo(fx0, py + h);
            ctx.closePath();
            ctx.fill();
          }
          ctx.strokeStyle = accent;
          ctx.globalAlpha = 0.5;
          ctx.setLineDash([3, 3]);
          ctx.beginPath();
          ctx.moveTo(fx0, y); ctx.lineTo(fx0, y + h);
          ctx.moveTo(fx1, y); ctx.lineTo(fx1, y + h);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.globalAlpha = 1;
        }
      }
      // entry beat label
      if (bx1 - bx0 > 46 && b.fadeEnd != null) {
        ctx.fillStyle = ink2;
        ctx.font = '9.5px ' + css('--mono').replace(/"/g, '');
        ctx.fillText('入拍 ' + b.entryBeat, bx0 + 5, y + h - 4);
      }
    }

    // beat grid marks in view: ticks of the playing block
    ctx.strokeStyle = withAlpha(ink3, 0.35);
    const blk = app.engine.blockAt(app.cur);
    if (blk) {
      const seg = segs.get(blk.segId);
      const beatFrames = (60 * app.sr) / (seg.bpmNum / seg.bpmDen);
      if (span / beatFrames < 220) {
        const ticks = app.engine.ticksBetween(Math.floor(v0), Math.ceil(Math.min(v1, app.cur + beatFrames * 16)));
        for (const t of ticks) {
          if (t.segId !== blk.segId) continue;
          const px = x(t.frame);
          const y = rowY(t.segId);
          ctx.globalAlpha = t.accent ? 0.75 : 0.3;
          ctx.beginPath();
          ctx.moveTo(px, y + 1); ctx.lineTo(px, y + rowH - 3);
          ctx.stroke();
        }
        ctx.globalAlpha = 1;
      }
    }

    // request pins
    const pins = app.reqSorted || app.requests;
    let pLo = 0, pHi = pins.length;
    while (pLo < pHi) { const m = (pLo + pHi) >> 1; if (pins[m].frame <= v1) pLo = m + 1; else pHi = m; }
    let pStart = 0, pEnd = pLo;
    { let lo = 0, hi = pLo; while (lo < hi) { const m = (lo + hi) >> 1; if (pins[m].frame < v0) lo = m + 1; else hi = m; } pStart = lo; }
    for (let pi = pStart; pi < pEnd; pi++) {
      const r = pins[pi];
      const px = x(r.frame);
      const col = r.decision === 'accepted' ? css('--ok') : r.decision === 'rejected' ? css('--bad') : css('--warn');
      ctx.strokeStyle = col;
      ctx.globalAlpha = 0.9;
      ctx.beginPath();
      ctx.moveTo(px, top - 6);
      ctx.lineTo(px, top + keys.length * (rowH + rowGap) + 2);
      ctx.stroke();
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.arc(px, top - 7, 2.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
    }

    // playhead
    const px = x(app.cur);
    if (px >= 0 && px <= W) {
      ctx.strokeStyle = css('--playhead');
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(px, 20); ctx.lineTo(px, H - 16);
      ctx.stroke();
      ctx.lineWidth = 1;
      ctx.fillStyle = css('--playhead');
      ctx.beginPath();
      ctx.moveTo(px - 4, 20); ctx.lineTo(px + 4, 20); ctx.lineTo(px, 26);
      ctx.closePath();
      ctx.fill();
    }

    // view range note
    $('viewNote').textContent = `视图 ${fmtInt(v0)} – ${fmtInt(v1)}`;
    app.viewX = x;
    app.viewFrame = xToFrame;
  }

  function withAlpha(color, a) {
    // colors come as hex from the tokens
    const c = color.replace('#', '');
    if (c.length === 6) {
      const r = parseInt(c.slice(0, 2), 16), g = parseInt(c.slice(2, 4), 16), b = parseInt(c.slice(4, 6), 16);
      return `rgba(${r},${g},${b},${a})`;
    }
    return color;
  }

  /* ---------- requests table ---------- */
  function renderRequests() {
    const tbody = $('reqBody');
    const st = app.engine.state;
    const all = app.dispositions;
    const filtered = [];
    for (let i = 0; i < app.requests.length; i++) {
      const d = all[i];
      if (!d) continue;
      if (app.filter !== 'all' && d.decision !== app.filter) continue;
      filtered.push(i);
    }
    const pages = Math.max(1, Math.ceil(filtered.length / app.pageSize));
    app.page = clamp(app.page, 0, pages - 1);
    const start = app.page * app.pageSize;
    const slice = filtered.slice(start, start + app.pageSize);
    const frag = document.createDocumentFragment();
    for (const idx of slice) {
      const r = app.requests[idx];
      const d = all[idx];
      const tr = document.createElement('tr');
      tr.dataset.idx = String(idx);
      if (r.frame <= app.cur && r.frame >= st.blocks[app.engine.blockIndexAt(app.cur)].start) tr.classList.add('sel');
      const toOpts = [...app.score.segments.keys()]
        .map((id) => `<option value="${esc(id)}"${id === r.to ? ' selected' : ''}>${esc(id)}</option>`).join('') +
        (app.score.segments.has(r.to) ? '' : `<option value="${esc(r.to)}" selected>${esc(r.to)}（不存在）</option>`);
      tr.innerHTML =
        `<td class="num" data-label="序" style="color:var(--ink-3)">${idx + 1}</td>` +
        `<td class="num" data-label="帧"><input type="number" min="0" step="1" value="${r.frame}" data-edit="frame" aria-label="帧"></td>` +
        `<td class="num" data-label="优先级"><input type="number" min="0" step="1" value="${r.priority}" data-edit="priority" aria-label="优先级"></td>` +
        `<td data-label="目标段"><select data-edit="to" aria-label="目标段">${toOpts}</select></td>` +
        `<td data-label="处置"><span class="decision ${d.decision}">${TICK_LABELS[d.decision] || d.decision}</span></td>` +
        `<td class="reason" data-label="说明">${esc(d.reason)}</td>`;
      frag.appendChild(tr);
    }
    tbody.replaceChildren(frag);
    $('reqCount').textContent = filtered.length === app.requests.length
      ? `${fmtInt(app.requests.length)} 条`
      : `${fmtInt(filtered.length)} / ${fmtInt(app.requests.length)} 条`;
    $('pageInfo').textContent = `第 ${app.page + 1} / ${pages} 页`;
    $('btnPrevPage').disabled = app.page <= 0;
    $('btnNextPage').disabled = app.page >= pages - 1;
    $('reqEmpty').hidden = slice.length > 0;
    $('reqTable').hidden = slice.length === 0;
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /* ---------- score summary ---------- */
  function renderScore() {
    const el = $('scoreSummary');
    if (!app.score) { el.innerHTML = ''; return; }
    const segs = [...app.score.segments.values()];
    const edgeList = [...app.score.edges.values()];
    const segHtml = segs.map((s) => `
      <div class="sum-line">
        <span class="seg-dot" style="background:${segColor(s.id)}"></span>
        <span class="name">${esc(s.id)}</span>
        <span class="bpm">${s.bpmNum}/${s.bpmDen === 1 ? '' : s.bpmDen} BPM</span>
        <span class="bpm">· ${s.beatsPerBar} 拍/小节</span>
        <span class="bpm">· ${s.toneHz} Hz</span>
        <span class="bpm">· 起于 ${esc(s.id === app.score.initial ? '第 0 帧' : '')}</span>
      </div>`).join('');
    const edgeHtml = edgeList.map((e) => {
      const ff = app.engine.fadeFrames(e);
      return `<li>
        <span class="seg-dot" style="background:${segColor(e.from)}"></span>${esc(e.from)}
        <span class="arrow">→</span>
        <span class="seg-dot" style="background:${segColor(e.to)}"></span>${esc(e.to)}
        <span class="tag">${e.grid === 'beat' ? '按拍' : '按小节'}</span>
        <span>入口拍 ${e.entryBeat}</span>
        <span>${e.fadeNum}${e.fadeDen === 1 ? '' : '/' + e.fadeDen} 拍</span>
        <span class="bpm">${fmtInt(ff)} 帧</span>
      </li>`;
    }).join('');
    el.innerHTML = `
      <div class="sum-block">
        <p class="sec-label">${segs.length} 段 · 初始 ${esc(app.score.initial)}</p>
        ${segHtml}
      </div>
      <div class="sum-block">
        <p class="sec-label">${edgeList.length} 条有向转场</p>
        <ul class="edges">${edgeHtml}</ul>
      </div>`;
  }

  /* ---------- exports ---------- */
  function buildExports() {
    const st = app.engine.state;
    const transitions = {
      sampleRate: app.sr,
      initial: app.score.initial,
      transitions: st.transitions.map((b, i) => ({
        order: i + 1,
        from: b.from,
        to: b.segId,
        grid: b.grid,
        requestFrame: b.requestFrame,
        triggerBeat: b.triggerBeat,
        entryBeat: b.entryBeat,
        fadeStartFrame: b.start,
        fadeEndFrame: b.fadeEnd,
        fadeFrames: b.fadeFrames,
        fadeBeats: [b.fadeBeatsNum, b.fadeBeatsDen],
      })),
    };
    const requests = {
      sampleRate: app.sr,
      horizonFrame: st.lastFrame,
      requests: app.dispositions.map((d, i) => ({
        index: i + 1,
        frame: d.frame,
        priority: d.priority,
        from: d.from,
        to: d.to,
        decision: d.decision,
        reason: d.reason,
        fadeStartFrame: d.start,
        fadeEndFrame: d.end,
        triggerBeat: d.triggerBeat,
        fadeFrames: d.fadeFrames,
      })),
    };
    const csvReq = ['index,frame,priority,from,to,decision,fade_start,fade_end,trigger_beat,fade_frames,reason']
      .concat(requests.requests.map((d) => [d.index, d.frame, d.priority, q(d.from), q(d.to), d.decision,
        d.fadeStartFrame == null ? '' : d.fadeStartFrame, d.fadeEndFrame == null ? '' : d.fadeEndFrame,
        d.triggerBeat == null ? '' : d.triggerBeat, d.fadeFrames == null ? '' : d.fadeFrames, q(d.reason)].join(',')))
      .join('\n') + '\n';
    const csvTr = ['order,from,to,grid,request_frame,trigger_beat,entry_beat,fade_start,fade_end,fade_frames']
      .concat(transitions.transitions.map((t) => [t.order, q(t.from), q(t.to), t.grid, t.requestFrame, t.triggerBeat,
        t.entryBeat, t.fadeStartFrame, t.fadeEndFrame, t.fadeFrames].join(',')))
      .join('\n') + '\n';
    return { transitions, requests, csvReq, csvTr };
  }
  function q(s) { return '"' + String(s == null ? '' : s).replace(/"/g, '""') + '"'; }

  function renderExport() {
    const ex = buildExports();
    app.exports = ex;
    const tab = app.exportTab;
    let data;
    if (tab === 'csvReq') data = ex.csvReq;
    else if (tab === 'csvTr') data = ex.csvTr;
    else if (tab === 'req') data = ex.requests;
    else data = ex.transitions;
    let text;
    if (typeof data === 'string') text = data;
    else {
      text = JSON.stringify(data, null, 2);
      // 100k requests would be a multi-megabyte wall in the page; the CSV and
      // JSON stay complete in the copy buffer under an honest preview cap.
      const LIMIT = 60000;
      if (text.length > LIMIT) {
        app.exportTruncated = true;
        text = text.slice(0, LIMIT) + '\n\n… 预览截断到 ' + fmtInt(LIMIT) + ' 字符，共 ' + fmtInt(text.length) + ' 字符；复制与存文件拿到的都是完整内容。';
      } else app.exportTruncated = false;
    }
    $('exportOut').textContent = text;
    $('exportMeta').textContent = tab === 'json'
      ? `${ex.transitions.transitions.length} 条转场`
      : tab === 'req' ? `${ex.requests.requests.length} 条请求处置`
        : tab === 'csvReq' ? `${ex.requests.requests.length} 行 CSV` : `${ex.transitions.transitions.length} 行 CSV`;
    $('tabTransition').setAttribute('aria-selected', String(tab === 'json'));
    $('tabRequests').setAttribute('aria-selected', String(tab === 'req'));
    $('tabCsvReq').setAttribute('aria-selected', String(tab === 'csvReq'));
    $('tabCsvTr').setAttribute('aria-selected', String(tab === 'csvTr'));
    $('exportOut').scrollTop = 0;
  }

  function downloadExport() {
    // Real file download (a data: link cannot trigger a save inside the
    // artifact frame, but it does from a local copy of the page).
    const ex = app.exports;
    const tab = app.exportTab;
    const body = tab === 'csvReq' ? ex.csvReq
      : tab === 'csvTr' ? ex.csvTr
        : JSON.stringify(tab === 'req' ? ex.requests : ex.transitions, null, 2);
    const name = tab === 'csvReq' ? 'dispositions.csv'
      : tab === 'csvTr' ? 'transitions.csv'
        : tab === 'req' ? 'dispositions.json' : 'transitions.json';
    const blob = new Blob([body], { type: tab.startsWith('csv') ? 'text/csv' : 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    $('copyMsg').textContent = '已请求保存 ' + name;
    setTimeout(() => { $('copyMsg').textContent = ''; }, 2400);
  }

  function copyExport() {
    const ex = app.exports;
    const tab = app.exportTab;
    const text = tab === 'csvReq' ? ex.csvReq
      : tab === 'csvTr' ? ex.csvTr
        : JSON.stringify(tab === 'req' ? ex.requests : ex.transitions, null, 2);
    const done = (ok) => {
      $('copyMsg').textContent = ok ? '已复制' : '已选中，按 Ctrl+C 复制';
      setTimeout(() => { $('copyMsg').textContent = ''; }, 2400);
      if (!ok) selectExport();
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => done(true)).catch(() => done(false));
    } else done(false);
  }
  function selectExport() {
    const el = $('exportOut');
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  /* ---------- benchmark ---------- */
  function benchmark() {
    const btn = $('btnBench');
    const out = $('benchResult');
    btn.disabled = true;
    out.className = 'result';
    out.textContent = '生成 32 段 · 100,000 请求…';
    setTimeout(() => {
      const names = Array.from({ length: 32 }, (_, i) => 'S' + (i + 1));
      const segments = names.map((id, i) => ({
        id, bpm: [96 + i * 3, 1 + (i % 3)], beatsPerBar: 3 + (i % 4), toneHz: 220 + i * 37,
      }));
      const edges = [];
      for (let i = 0; i < names.length; i++) {
        const a = names[i], b = names[(i + 1) % names.length], c = names[(i + 7) % names.length];
        edges.push({ from: a, to: b, grid: i % 2 ? 'beat' : 'bar', entryBeat: i % 3, fadeBeats: [1 + (i % 3), 1 + (i % 2)] });
        edges.push({ from: b, to: c, grid: i % 3 ? 'bar' : 'beat', entryBeat: i % 2 ? 1 : 0, fadeBeats: [2, 3] });
      }
      const reqs = [];
      let f = 0;
      const MAXF = 1e9;
      let seed = 1234567;
      const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
      // Sparse across the whole frame domain: i/100000 of the way to 1e9,
      // plus a small jitter, so the 8 s budget is about the scheduler and not
      // about a handful of frames.
      for (let i = 0; i < 100000; i++) {
        const f = Math.floor((i / 100000) * MAXF) + Math.floor(rnd() * 2000);
        reqs.push({ frame: f, priority: Math.floor(rnd() * 5), to: names[Math.floor(rnd() * names.length)] });
      }
      const raw = { initial: names[0], segments, edges, requests: reqs };
      const v = E.validateScore(raw);
      if (v.errors.length) {
        out.className = 'result fail';
        out.textContent = '生成数据校验失败：' + v.errors[0];
        btn.disabled = false;
        return;
      }
      const norm = E.normalizeRequests(reqs);
      const eng = E.makeEngine(v.score, app.sr);
      const t0 = performance.now();
      const st = eng.run(norm.requests);
      const ms = performance.now() - t0;
      const acc = st.dispositions.filter((d) => d.decision === 'accepted').length;
      const rej = st.dispositions.filter((d) => d.decision === 'rejected').length;
      out.className = 'result ' + (ms <= 8000 ? 'pass' : 'fail');
      out.innerHTML = `32 段 · 100,000 请求 · 帧域至 10 亿：<b>${ms.toFixed(1)} ms</b>` +
        ` · ${fmtInt(st.transitions.length)} 次切换 · 接受 ${fmtInt(acc)} / 拒绝 ${fmtInt(rej)}` +
        ` · 目标 ≤ 8000 ms`;
      btn.disabled = false;
    }, 30);
  }

  /* ---------- events ---------- */
  const ICON = {
    play: '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M5 3.5v9l7-4.5z"/></svg>',
    pause: '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="4" y="3.5" width="3" height="9"/><rect x="9" y="3.5" width="3" height="9"/></svg>',
  };

  function bind() {
    $('btnPlay').innerHTML = ICON.play + '<span>播放</span>';
    $('btnPlay').addEventListener('click', toggle);
    $('btnStep').addEventListener('click', () => { pause(); seek(app.cur + 1); });
    $('btnStepBack').addEventListener('click', () => { pause(); seek(app.cur - 1); });
    $('btnBar').addEventListener('click', () => { pause(); stepBar(1); });
    $('btnBarBack').addEventListener('click', () => { pause(); stepBar(-1); });
    $('btnNextEvent').addEventListener('click', () => {
      pause();
      const n = nextEventAfter(app.cur);
      if (n != null) seek(n);
    });
    $('btnPrevEvent').addEventListener('click', () => { pause(); seek(prevEventBefore(app.cur)); });
    $('btnHome').addEventListener('click', () => { pause(); seek(0); });
    $('btnEnd').addEventListener('click', () => { pause(); seek(app.lastEventFrame || 0); });
    $('btnRestart').addEventListener('click', () => { pause(); seek(0); setTimeout(play, 30); });

    $('btnAudio').addEventListener('click', () => {
      if (AUDIO.playing) stopAudio(); else startAudio();
    });

    $('framesToJump').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const n = Number($('framesToJump').value);
        if (Number.isFinite(n)) { pause(); seek(app.cur + n); }
      }
    });
    $('btnJump').addEventListener('click', () => {
      const n = Number($('framesToJump').value);
      if (Number.isFinite(n)) { pause(); seek(app.cur + n); }
    });
    $('seekFrame').addEventListener('change', () => {
      const n = Number($('seekFrame').value);
      if (Number.isFinite(n)) { pause(); seek(n); }
    });
    $('follow').addEventListener('change', () => {
      app.autoFollow = $('follow').checked;
      if (!app.autoFollow) { app.viewStart = app.viewStart || 0; app.viewEnd = app.viewStart + app.zoomFrames; }
      drawTimeline();
    });
    document.querySelectorAll('.zoom [data-zoom]').forEach((b) => {
      b.addEventListener('click', () => {
        app.zoomFrames = Number(b.dataset.zoom);
        document.querySelectorAll('.zoom [data-zoom]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
        if (!app.autoFollow) { app.viewEnd = (app.viewStart || 0) + app.zoomFrames; }
        drawTimeline();
      });
    });

    // timeline scrub
    const canvas = $('timeline');
    let dragging = false;
    const scrub = (ev) => {
      const rect = canvas.getBoundingClientRect();
      const px = (ev.touches ? ev.touches[0].clientX : ev.clientX) - rect.left;
      if (!app.viewFrame) return;
      seek(app.viewFrame(px));
    };
    canvas.addEventListener('pointerdown', (ev) => {
      dragging = true;
      canvas.setPointerCapture(ev.pointerId);
      $('follow').checked = false;
      app.autoFollow = false;
      pause();
      scrub(ev);
    });
    canvas.addEventListener('pointermove', (ev) => { if (dragging) scrub(ev); });
    const endDrag = () => { dragging = false; };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
    canvas.addEventListener('wheel', (ev) => {
      if (!app.autoFollow) {
        const scale = ev.deltaY > 0 ? 1.25 : 0.8;
        const center = app.cur;
        app.zoomFrames = clamp(Math.round(app.zoomFrames * scale), 480, 96000000);
        app.viewStart = Math.max(0, center - app.zoomFrames / 2);
        app.viewEnd = app.viewStart + app.zoomFrames;
        drawTimeline();
        ev.preventDefault();
      }
    }, { passive: false });

    // request editing (one delegated listener on the tbody)
    $('reqBody').addEventListener('change', (ev) => {
      const inp = ev.target.closest('[data-edit]');
      if (!inp) return;
      const tr = inp.closest('tr');
      const idx = Number(tr.dataset.idx);
      const rec = app.requests[idx];
      if (!rec) return;
      const kind = inp.dataset.edit;
      if (kind === 'to') rec.to = inp.value;
      else {
        const n = Number(inp.value);
        if (!Number.isFinite(n)) { renderRequests(); return; }
        rec[kind] = kind === 'frame' ? Math.max(0, Math.round(n)) : Math.round(n);
      }
      recompute();
    });
    $('reqBody').addEventListener('click', (ev) => {
      if (ev.target.closest('input, select')) return;
      const tr = ev.target.closest('tr');
      if (!tr) return;
      const idx = Number(tr.dataset.idx);
      const r = app.requests[idx];
      if (r) { pause(); seek(r.frame); }
    });

    $('btnAddReq').addEventListener('click', () => {
      const frame = app.cur;
      const opts = [...app.score.segments.keys()];
      let to = opts.find((s) => s !== app.engine.state.active) || opts[0];
      app.requests.push({ id: ++app.seq, frame, priority: 1, to });
      app.requests.sort((a, b) => (a.frame - b.frame) || (a.id - b.id));
      app.filter = 'all';
      $('filterDecisions').querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.filter === 'all')));
      app.page = Math.floor(app.requests.findIndex((r) => r.frame === frame) / app.pageSize);
      recompute();
    });
    $('btnDelReq').addEventListener('click', () => {
      // remove the request nearest the playhead
      if (!app.requests.length) return;
      let best = 0, bd = Infinity;
      app.requests.forEach((r, i) => {
        const d = Math.abs(r.frame - app.cur);
        if (d <= bd) { bd = d; best = i; }
      });
      app.requests.splice(best, 1);
      recompute();
    });

    $('filterDecisions').querySelectorAll('button').forEach((b) => {
      b.addEventListener('click', () => {
        app.filter = b.dataset.filter;
        app.page = 0;
        $('filterDecisions').querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
        renderRequests();
      });
    });
    $('btnPrevPage').addEventListener('click', () => { app.page = Math.max(0, app.page - 1); renderRequests(); });
    $('btnNextPage').addEventListener('click', () => { app.page += 1; renderRequests(); });

    // tabs
    [['tabTransition', 'json'], ['tabRequests', 'req'], ['tabCsvReq', 'csvReq'], ['tabCsvTr', 'csvTr']].forEach(([id, tab]) => {
      $(id).addEventListener('click', () => { app.exportTab = tab; renderExport(); });
    });
    $('btnCopy').addEventListener('click', copyExport);
    $('btnDownload').addEventListener('click', downloadExport);
    $('btnSelect').addEventListener('click', selectExport);
    $('btnBench').addEventListener('click', benchmark);

    // score import
    $('btnLoadSample').addEventListener('click', () => {
      const errs = loadScore(JSON.parse(JSON.stringify(SAMPLE)), '样例 score-switches.json');
      setScoreMsg(errs);
    });
    $('btnApply').addEventListener('click', () => {
      let raw;
      try {
        raw = JSON.parse($('scoreInput').value);
      } catch (e) {
        setScoreMsg(['JSON 解析失败：' + e.message]);
        return;
      }
      const before = app.score;
      const errs = loadScore(raw, '手动导入');
      if (errs) {
        app.score = before;
        app.engine = before ? E.makeEngine(before, app.sr) : null;
        setScoreMsg(errs);
        return;
      }
      $('scoreInput').value = JSON.stringify(raw, null, 0);
      setScoreMsg(null, '已导入：' + raw.segments.length + ' 段 · ' + raw.edges.length + ' 条转场 · ' +
        (raw.requests ? raw.requests.length : 0) + ' 条请求');
    });
    $('btnFormat').addEventListener('click', () => {
      try {
        $('scoreInput').value = JSON.stringify(JSON.parse($('scoreInput').value), null, 1);
        setScoreMsg(null, '已格式化');
      } catch (e) { setScoreMsg(['JSON 解析失败：' + e.message]); }
    });
    $('scoreFile').addEventListener('change', (ev) => {
      const file = ev.target.files && ev.target.files[0];
      if (!file) return;
      if (file.size > 24 * 1024 * 1024) { setScoreMsg(['文件超过 24 MB，请拆分后导入']); return; }
      const reader = new FileReader();
      reader.onload = () => {
        $('scoreInput').value = String(reader.result || '');
        let raw;
        try { raw = JSON.parse($('scoreInput').value); } catch (e) { setScoreMsg(['JSON 解析失败：' + e.message]); return; }
        const before = app.score;
        const errs = loadScore(raw, '文件 ' + file.name);
        if (errs) { app.score = before; setScoreMsg(errs); return; }
        setScoreMsg(null, '已导入 ' + file.name + '：' + raw.segments.length + ' 段 · ' + raw.edges.length + ' 条转场 · ' + (raw.requests ? raw.requests.length : 0) + ' 条请求');
      };
      reader.readAsText(file);
    });

    // keyboard
    window.addEventListener('keydown', (ev) => {
      const tag = (ev.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
      if (ev.key === ' ') { ev.preventDefault(); toggle(); }
      else if (ev.key === 'ArrowRight') { ev.preventDefault(); pause(); seek(app.cur + (ev.shiftKey ? app.sr : 1)); }
      else if (ev.key === 'ArrowLeft') { ev.preventDefault(); pause(); seek(app.cur - (ev.shiftKey ? app.sr : 1)); }
      else if (ev.key === 'Home') { ev.preventDefault(); pause(); seek(0); }
      else if (ev.key === 'End') { ev.preventDefault(); pause(); seek(app.lastEventFrame || 0); }
      else if (ev.key === '[') { pause(); stepBar(-1); }
      else if (ev.key === ']') { pause(); stepBar(1); }
    });

    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const onTheme = () => { refreshPalette(); renderScore(); drawTimeline(); renderNow(); };
    if (mql.addEventListener) mql.addEventListener('change', onTheme);

    const ro = new ResizeObserver(() => { drawTimeline(); });
    ro.observe($('timeline'));
  }

  function stepBar(dir) {
    const blk = currentBlock();
    if (!blk) return;
    const seg = app.score.segments.get(blk.segId);
    const beatLen = (60 * app.sr) / (seg.bpmNum / seg.bpmDen);
    const beat = app.engine.beatAt(blk, app.cur);
    const bar = Math.floor(beat / seg.beatsPerBar);
    const targetBar = dir > 0 ? bar + 1 : bar - 1;
    const targetBeat = Math.max(blk.entryBeat, targetBar * seg.beatsPerBar);
    seek(app.engine.frameOfBeat(blk, targetBeat));
  }

  function setScoreMsg(errors, ok) {
    const el = $('scoreMsg');
    if (errors && errors.length) {
      el.className = 'form-msg bad';
      el.textContent = errors.slice(0, 4).join(' · ') + (errors.length > 4 ? ` · 另有 ${errors.length - 4} 处` : '');
    } else {
      el.className = 'form-msg ok';
      el.textContent = ok || '';
    }
  }

  /* ---------- boot ---------- */
  function boot() {
    refreshPalette();
    bind();
    const errs = loadScore(SAMPLE, '样例 score-switches.json');
    if (errs) { setScoreMsg(errs); return; }
    $('scoreInput').value = JSON.stringify(SAMPLE, null, 1);
    renderScore();
    updateAudioLabel();
    requestAnimationFrame(() => drawTimeline());
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
