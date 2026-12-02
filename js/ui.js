/* UI controller: import, AU browser, clip editing, export, audit, results. */
(function (root) {
  'use strict';
  const AVC = root.AVC;
  const D = AVC.Demux;
  const M = AVC.Model;
  const X = AVC.Exporter;
  const V = AVC.Verify;
  const Store = AVC.App;

  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };

  const store = Store.createStore();
  let nextStreamId = 1;
  let nextClipId = 1;
  let rangeAnchor = null;
  let rangeEnd = null;
  let flaggedAus = []; // [{ streamId, auIndex, code }] from the last rejected export
  let toastTimer = 0;
  let lastOutput = null;
  const state = store.state;
  state.loadErrors = [];

  // ---------- helpers ----------
  function fmtBytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KiB';
    return (n / 1048576).toFixed(2) + ' MiB';
  }

  function fmtRange(streamIndex, startAu, endAu) {
    return '流 ' + (streamIndex + 1) + ' · AU ' + startAu + '–' + endAu;
  }

  function toast(msg, kind, ms) {
    const t = $('toast');
    t.textContent = msg;
    t.className = 'toast' + (kind ? ' ' + kind : '');
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      t.hidden = true;
    }, ms || 3200);
  }

  function setStatus(msg, kind) {
    const s = $('statusMsg');
    s.textContent = msg;
    s.style.color = kind === 'bad' ? 'var(--bad)' : kind === 'ok' ? 'var(--ok)' : '';
  }

  // ---------- stream loading ----------
  function existingBytes(excludeId) {
    return state.streams.reduce((s, x) => s + (x.id === excludeId ? 0 : x.bytesCount || 0), 0);
  }

  function existingNals(excludeId) {
    return state.streams.reduce((s, x) => s + (x.id === excludeId || !x.model ? 0 : x.model.nals.length), 0);
  }

  async function addFiles(fileList) {
    const list = Array.from(fileList || []);
    if (!list.length) return;
    const problems = [];
    let added = 0;
    // Budget is checked against the bytes loaded before this batch plus the files
    // already accepted in it (successful loads are also in state.streams, so the
    // batch total is derived from the starting point instead of double-counting).
    const baseBytes = existingBytes();
    let reservedBytes = 0;
    for (const file of list) {
      if (state.streams.length >= Store.MAX_STREAMS) {
        problems.push({ stream: file.name, message: '最多同时导入 ' + Store.MAX_STREAMS + ' 路码流，未载入 ' + file.name });
        continue;
      }
      if (baseBytes + reservedBytes + file.size > Store.MAX_BYTES) {
        problems.push({ stream: file.name, message: '导入后将超过 64 MiB 上限（当前 ' + fmtBytes(baseBytes + reservedBytes) + '，本文件 ' + fmtBytes(file.size) + '），未载入' });
        continue;
      }
      reservedBytes += file.size;
      let bytes;
      try {
        bytes = new Uint8Array(await file.arrayBuffer());
      } catch (e) {
        problems.push({ stream: file.name, message: '读取文件失败：' + e.message });
        continue;
      }
      loadOne(file.name, bytes);
      added++;
    }
    if (problems.length) showProblems(problems.map((p) => ({ code: 'IMPORT_LIMIT', message: p.stream + '：' + p.message })));
    // Render even when every file failed: load failures must stay visible.
    renderAll();
  }

  function loadOne(name, bytes) {
    const t0 = performance.now();
    const format = D.detectFormat(name, bytes);
    const record = {
      id: nextStreamId++,
      name,
      bytesCount: bytes.length,
      format,
      status: 'loading',
      error: null,
      model: null,
    };
    state.streams.push(record);
    try {
      const demuxed = format === 'avcc' ? D.parseAVCC(bytes, name) : D.parseAnnexB(bytes, name);
      const totalNals = existingNals(record.id) + demuxed.nals.length;
      if (totalNals > Store.MAX_NALS) {
        throw AVC.Bitstream.error(
          'NAL 总数将超过上限 ' + Store.MAX_NALS + '（当前 ' + existingNals(record.id) + '，本文件 ' + demuxed.nals.length + '）',
          'TOO_MANY_NALS_TOTAL',
          { stream: name, nalIndex: demuxed.nals.length, byteOffset: bytes.length }
        );
      }
      const model = M.buildStream(demuxed.nals, {
        streamLabel: name,
        warnings: demuxed.warnings || [],
      });
      record.model = model;
      record.status = 'ready';
      record.ms = performance.now() - t0;
      record.nals = demuxed.nals.length;
      record.aus = model.aus.length;
      record.spsCount = model.sps.size;
      record.ppsCount = model.pps.size;
      state.activeStreamId = record.id;
      setStatus('已解析 ' + name + ' · ' + demuxed.nals.length + ' NAL · ' + model.aus.length + ' AU · ' + (performance.now() - t0).toFixed(0) + ' ms', 'ok');
    } catch (e) {
      record.status = 'error';
      record.error = e;
      record.ms = performance.now() - t0;
      // Keep every already-loaded stream and clip; only the failing file is reported.
      const details = e && e.details ? e.details : {};
      state.streams = state.streams.filter((s) => s.id !== record.id);
      state.loadErrors.push({
        name,
        size: bytes.length,
        message: e.message,
        spot: detailsDetails(details),
        code: e.code || 'LOAD_FAILED',
      });
      setStatus('载入失败：' + name + ' — ' + e.message, 'bad');
    }
    $('limitTime').textContent = '解析 ' + (record.ms || 0).toFixed(0) + ' ms';
    return record;
  }

  function describeWarning(w) {
    const parts = [];
    if (w.stream) parts.push(w.stream);
    if (w.nalIndex !== undefined && w.nalIndex !== null) parts.push('NAL #' + w.nalIndex);
    if (w.byteOffset !== undefined && w.byteOffset !== null) parts.push('字节偏移 ' + w.byteOffset);
    const where = parts.length ? parts.join(' · ') + ' — ' : '';
    return where + (w.message || w.kind || '警告');
  }

  function detailsDetails(d) {
    return d ? V.describeDetails(d) : '';
  }

  function removeStream(id) {
    store.snapshot();
    state.streams = state.streams.filter((s) => s.id !== id);
    state.clips = state.clips.filter((c) => c.streamId !== id);
    if (state.activeStreamId === id) {
      state.activeStreamId = state.streams.length ? state.streams[0].id : null;
    }
    state.lastExport = null;
    lastOutput = null;
    renderAll();
  }

  function currentStream() {
    return state.streams.find((s) => s.id === state.activeStreamId) || state.streams[0] || null;
  }

  // ---------- clips ----------
  function addClip() {
    const stream = currentStream();
    if (!stream || !stream.model) {
      toast('请先导入码流', 'bad');
      return;
    }
    if (rangeAnchor === null || rangeEnd === null) {
      toast('请先在 AU 表中选择起止 AU', 'bad');
      return;
    }
    const startAu = Math.min(rangeAnchor, rangeEnd);
    const endAu = Math.max(rangeAnchor, rangeEnd);
    const au = stream.model.aus[startAu];
    if (!au || !au.isVcl) {
      toast('入点 AU ' + startAu + ' 不含条带，不能作为片段入点', 'bad');
      return;
    }
    store.snapshot();
    state.clips.push({ id: nextClipId++, streamId: stream.id, startAu, endAu });
    state.lastExport = null;
    lastOutput = null;
    renderAll();
    setStatus('已添加片段：' + fmtRange(state.streams.indexOf(stream), startAu, endAu));
  }

  function moveClip(idx, delta) {
    const to = idx + delta;
    if (to < 0 || to >= state.clips.length) return;
    store.snapshot();
    const [c] = state.clips.splice(idx, 1);
    state.clips.splice(to, 0, c);
    state.lastExport = null;
    lastOutput = null;
    renderAll();
  }

  function removeClip(idx) {
    store.snapshot();
    state.clips.splice(idx, 1);
    state.lastExport = null;
    lastOutput = null;
    renderAll();
  }

  // ---------- export ----------
  function doExport() {
    if (!state.clips.length) {
      toast('请先添加至少一个片段', 'bad');
      return;
    }
    const streams = state.streams.map((s) => s.model);
    const clips = state.clips.map((c) => ({
      streamIndex: state.streams.findIndex((s) => s.id === c.streamId),
      startAu: c.startAu,
      endAu: c.endAu,
    }));
    for (const c of clips) {
      if (c.streamIndex < 0) {
        setStatus('存在引用已移除码流的片段，请先处理', 'bad');
        return;
      }
    }
    $('problemPanel').hidden = true;
    const t0 = performance.now();
    let result;
    try {
      result = X.exportStream(streams, clips, { format: state.format, autoPrune: state.autoPrune });
    } catch (e) {
      const spot = e && e.details ? detailsDetails(e.details) : '';
      $('exportStatus').textContent = '导出失败：' + e.message + (spot ? ' · ' + spot : '');
      $('exportStatus').className = 'status-line bad';
      showProblems([{ code: e.code || 'EXPORT_FAILED', message: e.message + (spot ? '（' + spot + '）' : '') }]);
      setStatus('导出失败：' + e.message, 'bad');
      return;
    }
    const ms = performance.now() - t0;
    if (!result.ok) {
      const problems = [];
      flaggedAus = [];
      const flag = (clipIndex, auIndex, code) => {
        const clip = state.clips[clipIndex];
        if (!clip || auIndex === null || auIndex === undefined) return;
        if (!flaggedAus.some((f) => f.streamId === clip.streamId && f.auIndex === auIndex)) {
          flaggedAus.push({ streamId: clip.streamId, auIndex, code });
        }
      };
      for (const e of result.plan.errors) {
        problems.push({ code: e.code, message: e.message });
        flag(e.clipIndex, e.au !== undefined ? e.au : null, e.code);
      }
      for (const c of result.plan.conflicts) {
        problems.push({ code: c.code, message: c.message, warn: true });
        flag(c.clipIndex, c.sourceAu, c.code);
      }
      showProblems(problems);
      $('exportStatus').textContent = '未导出：' + (result.plan.errors.length + result.plan.conflicts.length) + ' 项问题待处理';
      $('exportStatus').className = 'status-line bad';
      setStatus('导出被拒绝：' + result.plan.errors.length + ' 个错误，' + result.plan.conflicts.length + ' 个冲突', 'bad');
      if (flaggedAus.length) {
        // Jump the AU browser to the first offending picture so it is visible.
        state.activeStreamId = flaggedAus[0].streamId;
        renderAll();
        scrollAuIntoView(flaggedAus[0].auIndex);
        setStatus('导出被拒绝，已在 AU 表中标出 ' + flaggedAus.length + ' 个问题 AU', 'bad');
      }
      return;
    }
    flaggedAus = [];
    const bytes = X.concat(result.chunks);
    let verify;
    try {
      verify = V.check(bytes, state.format, result.audit);
    } catch (e) {
      verify = { ok: false, checks: [{ name: '重导核对', ok: false, detail: e.message }] };
    }
    lastOutput = { bytes, result, verify, ms };
    state.lastExport = lastOutput;
    if (!verify.ok) {
      showProblems(verify.checks.filter((c) => !c.ok).map((c) => ({ code: 'VERIFY_FAILED', message: c.name + '：' + c.detail })));
    }
    renderResult();
    setStatus('导出完成：' + fmtBytes(bytes.length) + ' · ' + ms.toFixed(0) + ' ms · 重导核对' + (verify.ok ? '通过' : '失败'), verify.ok ? 'ok' : 'bad');
  }

  function download(filename, bytes, mime) {
    const blob = new Blob([bytes], { type: mime || 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  function buildFilename(ext) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    return 'spliced-' + stamp + ext;
  }

  // ---------- problems ----------
  function showProblems(list) {
    const panel = $('problemPanel');
    const body = $('problemBody');
    body.innerHTML = '';
    const wrap = el('div', 'problem-list');
    for (const p of list) {
      const item = el('div', 'problem' + (p.warn ? ' warn' : ''));
      const code = el('div', 'code', p.code || 'ERROR');
      const msg = el('div', '', p.message);
      item.appendChild(code);
      item.appendChild(msg);
      wrap.appendChild(item);
    }
    body.appendChild(wrap);
    panel.hidden = false;
  }

  // ---------- rendering ----------
  function renderLimits() {
    const streams = state.streams.filter((s) => s.model);
    const bytes = state.streams.reduce((s, x) => s + (x.bytesCount || 0), 0);
    const nals = streams.reduce((s, x) => s + x.model.nals.length, 0);
    $('limitStreams').textContent = state.streams.length + ' / ' + Store.MAX_STREAMS + ' 路';
    $('limitBytes').textContent = (bytes / 1048576).toFixed(2) + ' / 64 MiB';
    $('limitNals').textContent = nals + ' / 200k NAL';
    $('limitStreams').className = 'chip' + (state.streams.length >= Store.MAX_STREAMS ? ' warn' : '');
    $('limitBytes').className = 'chip' + (bytes > Store.MAX_BYTES * 0.9 ? ' warn' : '');
    $('limitNals').className = 'chip' + (nals > Store.MAX_NALS * 0.9 ? ' warn' : '');
  }

  function renderStreams() {
    const list = $('streamList');
    list.innerHTML = '';
    for (const s of state.streams) {
      const li = el('li', 'stream-card' + (s.id === state.activeStreamId ? ' active' : '') + (s.error ? ' error' : ''));
      const title = el('div', 'stream-title');
      const name = el('span', 'stream-name', s.name);
      name.title = s.name;
      title.appendChild(name);
      const tag = el('span', 'tag ' + (s.model ? 'ok' : s.error ? 'bad' : ''), s.model ? s.format : '错误');
      title.appendChild(tag);
      if (s.model && s.model.warnings && s.model.warnings.length) {
        const warn = el('button', 'tag warn', '警告 ' + s.model.warnings.length);
        warn.title = '查看解析警告';
        warn.style.cursor = 'pointer';
        warn.style.background = 'none';
        warn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          showProblems(s.model.warnings.map((w) => ({
            code: w.kind || 'WARNING',
            warn: true,
            message: describeWarning(w),
          })));
        });
        title.appendChild(warn);
      }
      const del = el('button', 'icon-btn', '×');
      del.title = '移除';
      del.addEventListener('click', (ev) => {
        ev.stopPropagation();
        removeStream(s.id);
      });
      title.appendChild(del);
      li.appendChild(title);
      const meta = el('div', 'stream-meta');
      if (s.model) {
        meta.appendChild(el('span', '', (s.bytesCount / 1024).toFixed(1) + ' KiB'));
        meta.appendChild(el('span', '', s.model.nals.length + ' NAL'));
        meta.appendChild(el('span', '', s.model.aus.length + ' AU'));
        meta.appendChild(el('span', '', s.model.sps.size + ' SPS / ' + s.model.pps.size + ' PPS'));
      } else if (s.error) {
        meta.appendChild(el('span', '', s.error.message));
      }
      li.appendChild(meta);
      li.addEventListener('click', () => {
        state.activeStreamId = s.id;
        rangeAnchor = null;
        rangeEnd = null;
        renderAll();
      });
      list.appendChild(li);
    }
    // Import failures stay visible, with stream / NAL / byte-offset detail.
    const errBox = $('streamErrors');
    errBox.innerHTML = '';
    for (const e of state.loadErrors) {
      const item = el('div', 'err-item');
      const head = el('div', '', e.name + ' · ' + fmtBytes(e.size));
      head.style.color = 'var(--text-2)';
      item.appendChild(head);
      item.appendChild(el('div', '', e.message));
      if (e.spot) item.appendChild(el('div', '', e.spot));
      const actions = el('div');
      actions.style.marginTop = '5px';
      const dismiss = el('button', 'btn btn-ghost', '忽略');
      dismiss.style.fontSize = '11px';
      dismiss.addEventListener('click', () => {
        state.loadErrors = state.loadErrors.filter((x) => x !== e);
        renderAll();
      });
      actions.appendChild(dismiss);
      item.appendChild(actions);
      errBox.appendChild(item);
    }
  }

  function renderClips() {
    const list = $('clipList');
    list.innerHTML = '';
    $('clipEmpty').hidden = state.clips.length > 0;
    state.clips.forEach((clip, idx) => {
      const stream = state.streams.find((s) => s.id === clip.streamId);
      const li = el('li', 'clip-item');
      li.appendChild(el('div', 'clip-index', String(idx + 1)));
      const body = el('div', 'clip-body');
      const title = el('div', 'clip-title', stream ? stream.name : '（已移除的码流）');
      body.appendChild(title);
      const startAu = stream && stream.model ? stream.model.aus[clip.startAu] : null;
      const endAu = stream && stream.model ? stream.model.aus[clip.endAu] : null;
      const sub = el('div', 'clip-sub', 'AU ' + clip.startAu + '–' + clip.endAu +
        (startAu && endAu && startAu.frame_num !== null ? ' · fn ' + startAu.frame_num + '→' + endAu.frame_num : ''));
      body.appendChild(sub);
      const badges = el('div', 'clip-badges');
      if (startAu) {
        const b = el('span', 'badge ' + (startAu.isIdr ? 'idr' : startAu.hasRecoveryPoint && startAu.isI ? 'ok' : ''), startAu.isIdr ? 'IDR 入点' : startAu.hasRecoveryPoint && startAu.isI ? '恢复点 I' : '入点可疑');
        badges.appendChild(b);
      }
      if (startAu && endAu && startAu.poc !== null) {
        let pocMin = Infinity;
        let pocMax = -Infinity;
        for (let i = clip.startAu; i <= clip.endAu; i++) {
          const a = stream.model.aus[i];
          if (a.poc !== null) {
            pocMin = Math.min(pocMin, a.poc);
            pocMax = Math.max(pocMax, a.poc);
          }
        }
        if (pocMin !== Infinity) badges.appendChild(el('span', 'badge', 'POC ' + pocMin + '…' + pocMax));
      }
      body.appendChild(badges);
      li.appendChild(body);
      const tools = el('div', 'clip-tools');
      const up = el('button', '', '↑');
      up.title = '上移';
      up.addEventListener('click', () => moveClip(idx, -1));
      const down = el('button', '', '↓');
      down.title = '下移';
      down.addEventListener('click', () => moveClip(idx, 1));
      const rm = el('button', '', '×');
      rm.title = '删除片段';
      rm.addEventListener('click', () => removeClip(idx));
      tools.appendChild(up);
      tools.appendChild(down);
      tools.appendChild(rm);
      li.appendChild(tools);
      li.addEventListener('click', () => {
        state.activeStreamId = clip.streamId;
        rangeAnchor = clip.startAu;
        rangeEnd = clip.endAu;
        renderAll();
      });
      list.appendChild(li);
    });
  }

  function renderStreamSelect() {
    const sel = $('auStreamSelect');
    sel.innerHTML = '';
    state.streams.forEach((s, i) => {
      const o = el('option', '', (i + 1) + '. ' + s.name);
      o.value = String(s.id);
      if (s.id === state.activeStreamId) o.selected = true;
      sel.appendChild(o);
    });
    sel.disabled = state.streams.length === 0;
  }

  const NAL_TYPE_LABEL = {
    1: '非 IDR',
    5: 'IDR',
    6: 'SEI',
    7: 'SPS',
    8: 'PPS',
    9: 'AUD',
    12: 'FILLER',
  };

  function auTypeLabel(au) {
    if (!au.vclNals.length) {
      const t = au.nals[0] ? au.nals[0].type : -1;
      return NAL_TYPE_LABEL[t] || 'NAL ' + t;
    }
    if (au.isIdr) return 'IDR';
    if (au.isI) return 'I';
    if (au.vclNals.some((n) => n.sliceHeader.slice_type_mod5 === 0)) return 'P';
    if (au.vclNals.some((n) => n.sliceHeader.slice_type_mod5 === 1)) return 'B';
    return 'SP';
  }

  const ROW_H = 26;
  const OVERSCAN = 12;
  let auScrollHandler = null;
  let renderedRowIndex = null; // index into the filtered rows of the selected AU

  function auRowElement(au, stream, clipRanges, rows) {
    const label = auTypeLabel(au);
    const tr = document.createElement('tr');
    if (!au.vclNals.length) tr.className = 'nonvcl';
    if (state.selection && state.selection.streamId === stream.id && state.selection.auIndex === au.index) tr.classList.add('selected');
    if (rangeAnchor !== null && rangeEnd !== null) {
      const lo = Math.min(rangeAnchor, rangeEnd);
      const hi = Math.max(rangeAnchor, rangeEnd);
      if (au.index >= lo && au.index <= hi) tr.classList.add('in-range');
    }
    if (clipRanges.some((c) => au.index >= c.startAu && au.index <= c.endAu)) tr.classList.add('in-clip');
    if (flaggedAus.some((f) => f.streamId === stream.id && f.auIndex === au.index)) tr.classList.add('flagged');

    const typeTd = el('td');
    const pill = el('span', 'type-pill ' + (au.isIdr ? 'idr' : au.vclNals.length ? (au.anyRef ? 'ref' : 'nonref') : 'param'), label);
    typeTd.appendChild(pill);
    tr.appendChild(el('td', 'num', String(au.index)));
    tr.appendChild(typeTd);
    tr.appendChild(el('td', 'num', au.vclNals.length ? String(au.sliceCount) : '–'));
    tr.appendChild(el('td', 'num', au.frame_num === null ? '–' : String(au.frame_num)));
    tr.appendChild(el('td', 'num', au.idr_pic_id === null ? '–' : String(au.idr_pic_id)));
    tr.appendChild(el('td', 'num', au.poc === null ? '–' : String(au.poc)));
    tr.appendChild(el('td', 'num', au.displayOrder === undefined ? '–' : String(au.displayOrder)));
    tr.appendChild(el('td', 'num', au.startByte + '–' + au.endByte));
    const entryTd = el('td');
    if (au.isVcl) {
      const ok = au.isIdr || (au.hasRecoveryPoint && au.isI);
      entryTd.appendChild(el('span', ok ? 'entry-ok' : 'entry-no',
        au.isIdr ? '✓ IDR' : au.hasRecoveryPoint && au.isI ? '✓ 恢复点' : '—'));
    }
    tr.appendChild(entryTd);

    tr.addEventListener('click', (ev) => {
      renderedRowIndex = rows ? rows.indexOf(au) : null;
      if (ev.shiftKey) {
        if (rangeAnchor === null) rangeAnchor = au.index;
        rangeEnd = au.index;
      } else {
        rangeAnchor = au.index;
        rangeEnd = au.index;
      }
      state.selection = { streamId: stream.id, auIndex: au.index };
      renderedRowIndex = rows.indexOf(au);
      renderAuTable();
      renderAuDetail(au);
      renderRangeButtons(au);
    });
    return tr;
  }

  function scrollAuIntoView(auIndex) {
    const stream = currentStream();
    if (!stream || !stream.model) return;
    const filtered = filteredAuRows(stream);
    const idx = filtered.findIndex((a) => a.index === auIndex);
    if (idx < 0) return;
    renderedRowIndex = idx;
    renderAuTable();
  }

  function filteredAuRows(stream) {
    const filter = $('auFilter').value.trim().toLowerCase();
    if (!filter) return stream.model.aus;
    return stream.model.aus.filter((au) => {
      const label = auTypeLabel(au);
      const hay = ('au' + au.index + ' ' + label + ' fn' + au.frame_num + ' poc' + au.poc + ' ' + (au.pps_id === null ? '' : 'pps' + au.pps_id)).toLowerCase();
      return hay.indexOf(filter) >= 0;
    });
  }

  function renderAuTable() {
    const stream = currentStream();
    const tbody = $('auTbody');
    const wrap = $('auTableWrap');
    tbody.innerHTML = '';
    const hasModel = stream && stream.model;
    $('auEmpty').hidden = !!hasModel;
    $('auEmpty').textContent = stream ? (stream.error ? '该码流载入失败，详见左侧错误' : '导入码流后在此查看访问单元') : '导入码流后在此查看访问单元';
    if (auScrollHandler) {
      wrap.removeEventListener('scroll', auScrollHandler);
      auScrollHandler = null;
    }
    if (!hasModel) {
      $('rangeLabel').textContent = '—';
      return;
    }
    const clipRanges = state.clips.filter((c) => c.streamId === stream.id);
    const rows = filteredAuRows(stream);

    if (rows.length <= 400) {
      const frag = document.createDocumentFragment();
      for (const au of rows) frag.appendChild(auRowElement(au, stream, clipRanges, rows));
      tbody.appendChild(frag);
      updateRangeLabel();
      return;
    }

    // Virtualized body: only the visible window of rows is in the DOM.
    let visibleTop = -1;
    let visibleBottom = -1;
    const renderWindow = () => {
      const total = rows.length;
      const viewH = wrap.clientHeight || 400;
      const first = Math.max(0, Math.floor(wrap.scrollTop / ROW_H) - OVERSCAN);
      const count = Math.ceil(viewH / ROW_H) + OVERSCAN * 2;
      const last = Math.min(total, first + count);
      if (first === visibleTop && last === visibleBottom) return;
      visibleTop = first;
      visibleBottom = last;
      const frag = document.createDocumentFragment();
      const topPad = document.createElement('tr');
      topPad.className = 'spacer';
      const topCell = document.createElement('td');
      topCell.colSpan = 9;
      topCell.style.height = (first * ROW_H) + 'px';
      topCell.style.padding = '0';
      topPad.appendChild(topCell);
      frag.appendChild(topPad);
      for (let i = first; i < last; i++) frag.appendChild(auRowElement(rows[i], stream, clipRanges, rows));
      const bottomPad = document.createElement('tr');
      bottomPad.className = 'spacer';
      const bottomCell = document.createElement('td');
      bottomCell.colSpan = 9;
      bottomCell.style.height = ((total - last) * ROW_H) + 'px';
      bottomCell.style.padding = '0';
      bottomPad.appendChild(bottomCell);
      frag.appendChild(bottomPad);
      tbody.innerHTML = '';
      tbody.appendChild(frag);
    };
    // Fill spacers first so the scroll range exists, then bring the selected
    // row back into view (the click may have happened after scrolling far away).
    renderWindow();
    if (renderedRowIndex !== null && renderedRowIndex >= 0) {
      const rowTop = renderedRowIndex * ROW_H;
      const rowBottom = rowTop + ROW_H;
      const viewH = wrap.clientHeight || 400;
      let target = wrap.scrollTop;
      if (rowTop < target + 4) target = Math.max(0, rowTop - 4);
      else if (rowBottom > target + viewH - 4) target = rowBottom - viewH + 4;
      if (target !== wrap.scrollTop) {
        wrap.scrollTop = target;
        renderWindow();
      }
    }
    auScrollHandler = () => renderWindow();
    wrap.addEventListener('scroll', auScrollHandler, { passive: true });
    updateRangeLabel();
  }

  function updateRangeLabel() {
    if (rangeAnchor === null) {
      $('rangeLabel').textContent = '—';
      return;
    }
    const lo = Math.min(rangeAnchor, rangeEnd === null ? rangeAnchor : rangeEnd);
    const hi = Math.max(rangeAnchor, rangeEnd === null ? rangeAnchor : rangeEnd);
    $('rangeLabel').textContent = 'AU ' + lo + '–' + hi + ' · ' + (hi - lo + 1) + ' AU';
  }

  function renderRangeButtons(au) {
    $('rangeStartBtn').disabled = !au || !au.isVcl;
    $('rangeEndBtn').disabled = !au || !au.isVcl;
  }

  function renderAuDetail(au) {
    const box = $('auDetail');
    box.innerHTML = '';
    if (!au) {
      box.textContent = '选择 AU 查看详情';
      return;
    }
    const parts = [];
    parts.push('AU ' + au.index + ' · 字节 ' + au.startByte + '–' + au.endByte + ' · ' + au.nals.length + ' NAL');
    const sh = au.firstSliceHeader;
    if (sh) {
      parts.push('slice_type ' + sh.slice_type + ' · pps ' + sh.pic_parameter_set_id + ' · sps ' + sh.pps.seq_parameter_set_id);
      parts.push('frame_num ' + sh.frame_num + (sh.idr ? ' · idr_pic_id ' + sh.idr_pic_id : '') + ' · poc_lsb ' + sh.pic_order_cnt_lsb + ' · POC ' + au.poc);
      parts.push('entropy ' + (sh.entropy_coding_mode_flag ? 'CABAC' : 'CAVLC') + ' · nal_ref_idc ' + sh.nal_ref_idc + ' · header_bits ' + sh.headerEndBit);
    }
    if (au.recoveryPoint) {
      parts.push('Recovery Point SEI: cnt ' + au.recoveryPoint.recovery_frame_cnt + ' · exact ' + au.recoveryPoint.exact_match_flag + ' · broken ' + au.recoveryPoint.broken_link_flag);
    }
    const types = au.nals.map((n) => n.type).join(',');
    parts.push('NAL 类型序列: ' + types);
    box.textContent = parts.join('\n');
  }

  function renderResult() {
    const panel = $('resultPanel');
    if (!lastOutput) {
      panel.hidden = true;
      return;
    }
    panel.hidden = false;
    const { bytes, result, verify, ms } = lastOutput;
    const stats = $('resultStats');
    stats.innerHTML = '';
    const addStat = (k, v) => {
      const d = el('div', 'stat');
      d.appendChild(el('div', 'v', v));
      d.appendChild(el('div', 'k', k));
      stats.appendChild(d);
    };
    addStat('输出大小', fmtBytes(bytes.length));
    addStat('输出 AU', String(result.audit.output_aus.length));
    addStat('耗时', ms.toFixed(0) + ' ms');
    addStat('SPS / PPS 映射', result.audit.sps_remap.length + ' / ' + result.audit.pps_remap.length);
    addStat('改写 IDR', String(result.audit.rewritten_idrs.length));
    addStat('裁剪 AU', String(result.audit.pruned_aus.length));

    const checks = $('checks');
    checks.innerHTML = '';
    for (const c of verify.checks) {
      const row = el('div', 'check ' + (c.ok ? 'ok' : 'fail'));
      row.appendChild(el('span', 'dot'));
      const txt = el('div', 'txt');
      const b = el('b', '', c.name);
      txt.appendChild(b);
      txt.appendChild(document.createTextNode(' · ' + c.detail));
      row.appendChild(txt);
      checks.appendChild(row);
    }

    const dl = $('downloadRow');
    dl.innerHTML = '';
    const ext = state.format === 'avcc' ? '.avcc' : '.h264';
    const btn = el('button', 'btn btn-primary', '下载 ' + ext);
    btn.addEventListener('click', () => download(buildFilename(ext), bytes));
    dl.appendChild(btn);

    const pre = $('auditPre');
    pre.textContent = JSON.stringify(result.audit, null, 2);
    pre.hidden = !state.auditOpen;
    $('toggleAuditBtn').textContent = state.auditOpen ? '隐藏审计 JSON' : '查看审计 JSON';
    $('exportStatus').textContent = '已生成 ' + result.audit.output_aus.length + ' AU · ' + (verify.ok ? '重导零冲突' : '重导存在问题');
    $('exportStatus').className = 'status-line ' + (verify.ok ? 'ok' : 'bad');
  }

  function downloadAudit(audit) {
    const json = JSON.stringify(audit, null, 2);
    download(buildFilename('.audit.json'), new TextEncoder().encode(json), 'application/json');
  }

  function renderExportControls() {
    document.querySelectorAll('#formatSeg .seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.format === state.format);
    });
    $('autoPrune').checked = state.autoPrune;
    $('undoBtn').disabled = !store.canUndo();
    $('redoBtn').disabled = !store.canRedo();
    $('exportBtn').disabled = !state.clips.length;
  }

  function renderAll() {
    renderLimits();
    renderStreams();
    renderClips();
    renderStreamSelect();
    renderAuTable();
    renderExportControls();
    renderResult();
  }

  // ---------- sample loading ----------
  async function loadSamples() {
    if (!AVC.SampleFiles) {
      toast('样例数据不可用', 'bad');
      return;
    }
    const room = Store.MAX_STREAMS - state.streams.length;
    const files = AVC.SampleFiles.slice(0, room);
    if (!files.length) {
      toast('最多 4 路码流', 'bad');
      return;
    }
    for (const f of files) {
      const bin = atob(f.data);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      loadOne(f.name, bytes);
    }
    // Seed a useful starter clip set when starting empty.
    if (!state.clips.length) {
      const s0 = state.streams[0];
      const s1 = state.streams[1];
      if (s0 && s0.model) state.clips.push({ id: nextClipId++, streamId: s0.id, startAu: 0, endAu: Math.min(7, s0.model.aus.length - 1) });
      if (s1 && s1.model) {
        const lastIdr = s1.model.aus.filter((a) => a.isIdr).pop();
        if (lastIdr) state.clips.push({ id: nextClipId++, streamId: s1.id, startAu: lastIdr.index, endAu: Math.min(lastIdr.index + 2, s1.model.aus.length - 1) });
      }
      state.activeStreamId = s0 ? s0.id : state.activeStreamId;
      rangeAnchor = 0;
      rangeEnd = state.clips.length ? state.clips[0].endAu : 0;
    }
    renderAll();
    setStatus('已载入 ' + files.length + ' 个样例码流', 'ok');
  }

  // ---------- wiring ----------
  function wire() {
    $('importBtn').addEventListener('click', () => $('fileInput').click());
    $('fileInput').addEventListener('change', (e) => {
      addFiles(e.target.files);
      e.target.value = '';
    });
    $('loadSamplesBtn').addEventListener('click', loadSamples);
    const dz = $('dropzone');
    dz.addEventListener('click', () => $('fileInput').click());
    dz.addEventListener('dragover', (e) => {
      e.preventDefault();
      dz.classList.add('over');
    });
    dz.addEventListener('dragleave', () => dz.classList.remove('over'));
    dz.addEventListener('drop', (e) => {
      e.preventDefault();
      dz.classList.remove('over');
      addFiles(e.dataTransfer.files);
    });
    $('addClipBtn').addEventListener('click', addClip);
    $('rangeStartBtn').addEventListener('click', () => {
      if (state.selection) {
        rangeAnchor = state.selection.auIndex;
        rangeEnd = state.selection.auIndex;
        renderAuTable();
      }
    });
    $('rangeEndBtn').addEventListener('click', () => {
      if (state.selection) {
        rangeEnd = state.selection.auIndex;
        renderAuTable();
      }
    });
    $('undoBtn').addEventListener('click', () => {
      if (store.undo()) {
        lastOutput = null;
        renderAll();
      }
    });
    $('redoBtn').addEventListener('click', () => {
      if (store.redo()) {
        lastOutput = null;
        renderAll();
      }
    });
    $('auStreamSelect').addEventListener('change', (e) => {
      state.activeStreamId = Number(e.target.value);
      rangeAnchor = null;
      rangeEnd = null;
      renderAll();
    });
    $('auFilter').addEventListener('input', renderAuTable);
    document.querySelectorAll('#formatSeg .seg-btn').forEach((b) => {
      b.addEventListener('click', () => {
        if (state.format === b.dataset.format) return;
        store.snapshot();
        state.format = b.dataset.format;
        state.lastExport = null;
        lastOutput = null;
        renderAll();
      });
    });
    $('autoPrune').addEventListener('change', (e) => {
      store.snapshot();
      state.autoPrune = e.target.checked;
      state.lastExport = null;
      lastOutput = null;
      renderAll();
    });
    $('exportBtn').addEventListener('click', doExport);
    $('toggleAuditBtn').addEventListener('click', () => {
      state.auditOpen = !state.auditOpen;
      renderResult();
    });
    $('downloadAuditBtn').addEventListener('click', () => {
      if (lastOutput) downloadAudit(lastOutput.result.audit);
    });
    $('dismissProblem').addEventListener('click', () => {
      $('problemPanel').hidden = true;
    });
    document.addEventListener('keydown', (e) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        if (store.undo()) {
          lastOutput = null;
          renderAll();
        }
      } else if (mod && (e.key.toLowerCase() === 'y' || (e.shiftKey && e.key.toLowerCase() === 'z'))) {
        e.preventDefault();
        if (store.redo()) {
          lastOutput = null;
          renderAll();
        }
      } else if (mod && e.key === 'Enter') {
        e.preventDefault();
        doExport();
      }
    });
    const helpBtn = $('helpBtn');
    if (helpBtn) {
      helpBtn.addEventListener('click', () => {
        const dlg = $('helpDialog');
        if (dlg && typeof dlg.showModal === 'function') dlg.showModal();
      });
    }
    const helpClose = $('helpClose');
    if (helpClose) {
      helpClose.addEventListener('click', () => {
        const dlg = $('helpDialog');
        if (dlg) dlg.close();
      });
    }
    store.subscribe(() => renderAll());
  }

  function init() {
    wire();
    renderAll();
    setStatus('就绪 · 导入码流或载入样例');
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})(typeof window !== 'undefined' ? window : globalThis);
