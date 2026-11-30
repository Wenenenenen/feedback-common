/* 界面控制器：文件载入、状态编辑、树/Cues/时间轴渲染、导出与再导入核对。 */
(function () {
  'use strict';

  const { EBML, Matroska, MkvExport, EditState } = globalThis;
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  const state = {
    doc: null,          // 当前有效文档
    fileName: '',
    history: new EditState.History(EditState.defaults()),
    lastExport: null,   // { bytes, layout, plan, verify }
    selectedNode: null,
    autoT1: 0,
  };

  const ui = {
    fileInput: $('#file-input'),
    drop: $('#drop'),
    fileMeta: $('#file-meta'),
    trackList: $('#track-list'),
    t0: $('#t0'),
    t1: $('#t1'),
    rangeHint: $('#range-hint'),
    repackMode: $('#repack-mode'),
    repackFrames: $('#repack-frames'),
    exportBtn: $('#btn-export'),
    exportStatus: $('#export-status'),
    download: $('#download'),
    undo: $('#btn-undo'),
    redo: $('#btn-redo'),
    tree: $('#tree'),
    treeFilter: $('#tree-filter'),
    treeStats: $('#tree-stats'),
    cues: $('#cues-body'),
    verify: $('#verify-body'),
    timeline: $('#timeline-body'),
    errors: $('#error-panel'),
    errorList: $('#error-list'),
    errorCount: $('#error-count'),
    toast: $('#toast'),
  };

  // ---------- 工具 ----------
  function fmtBytes(n) {
    if (!Number.isFinite(n)) return '—';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KiB';
    return (n / 1048576).toFixed(2) + ' MiB';
  }
  function fmtNs(ns) {
    if (!Number.isFinite(ns)) return '—';
    const ms = ns / 1e6;
    if (Math.abs(ms) >= 1000) return (ms / 1000).toFixed(3) + ' s';
    return ms.toFixed(3) + ' ms';
  }
  function hex(n, width) {
    let s = (n >>> 0).toString(16).toUpperCase();
    while (s.length < (width || 0)) s = '0' + s;
    return s;
  }
  function esc(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  let toastTimer = null;
  function toast(msg, bad) {
    ui.toast.textContent = msg;
    ui.toast.classList.toggle('bad', !!bad);
    ui.toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => ui.toast.classList.add('hidden'), 3200);
  }

  function showErrors(list) {
    if (!list || !list.length) {
      ui.errors.classList.add('hidden');
      return;
    }
    ui.errorList.innerHTML = list.slice(0, 80).map((e) => `
      <li>
        <span class="code">${esc(e.code)}</span>
        <span class="off">@${e.byteOffset != null ? e.byteOffset : '?'}</span>
        ${e.elementId ? `<span class="off">0x${esc(String(e.elementId).toUpperCase())}</span>` : ''}
        <span class="msg">${esc(e.message)}</span>
      </li>`).join('');
    ui.errorCount.textContent = list.length + ' 项';
    ui.errors.classList.remove('hidden');
  }

  // ---------- 状态同步 ----------
  function syncControlsFromState() {
    const s = state.history.get();
    ui.t0.value = s.t0Ns;
    ui.t1.value = s.t1Ns;
    ui.repackMode.value = s.repackMode;
    ui.repackFrames.value = s.framesPerBlock;
    ui.repackFrames.disabled = s.repackMode === 'none';
    ui.undo.disabled = !state.history.canUndo();
    ui.redo.disabled = !state.history.canRedo();
    for (const box of $$('.track input[data-track]')) {
      box.checked = s.selectedTracks.includes(Number(box.dataset.track));
      box.closest('.track').classList.toggle('sel', box.checked);
    }
    renderTimeline();
    updateRangeHint();
  }

  function pushPatch(patch) {
    const res = state.history.apply(patch);
    if (!res.changed && res.errors.length) {
      showErrors(res.errors);
      toast(res.errors[0].message, true);
      syncControlsFromState();
      return false;
    }
    showErrors([]);
    syncControlsFromState();
    return true;
  }

  function updateRangeHint() {
    const s = state.history.get();
    if (!state.doc) { ui.rangeHint.textContent = ''; return; }
    const dur = computeDurationNs(state.doc);
    ui.rangeHint.textContent = `文件时长约 ${fmtNs(dur)} · 输出区间 ${fmtNs(s.t0Ns)} → ${fmtNs(s.t1Ns)}`;
  }

  function computeDurationNs(doc) {
    let max = 0;
    for (const t of doc.tracks) {
      for (const f of t.frames) {
        const end = f.ptsNs + (f.durationNs || t.defaultDurationNs);
        if (end > max) max = end;
      }
    }
    return max;
  }

  // ---------- 文件载入 ----------
  async function loadFile(file) {
    if (!file) return;
    if (file.size > Matroska.MAX_FILE_BYTES) {
      showErrors([{ code: 'LIMIT_EXCEEDED', byteOffset: 0, elementId: null,
        message: `文件 ${fmtBytes(file.size)} 超过上限 128 MiB` }]);
      toast('文件超过 128 MiB', true);
      return;
    }
    const buffer = await file.arrayBuffer();
    loadBytes(new Uint8Array(buffer), file.name);
  }

  function loadBytes(bytes, name) {
    let doc;
    try {
      doc = Matroska.parse(bytes);
    } catch (e) {
      const list = e.errors || [e.toJSON ? e.toJSON() : { code: e.code, byteOffset: e.byteOffset, elementId: e.elementId, message: e.message }];
      showErrors(list);
      toast('导入失败，已保留原有状态', true);
      return false;
    }
    showErrors([]);
    state.doc = doc;
    state.fileName = name || 'input.mkv';
    state.lastExport = null;
    ui.download.classList.add('hidden');
    ui.exportStatus.textContent = '已载入，可调整参数后导出';
    ui.exportBtn.disabled = false;

    const dur = computeDurationNs(doc);
    state.autoT1 = dur;
    renderFileMeta(doc, name);
    renderTracks(doc);
    const defaults = {
      selectedTracks: doc.tracks.map((t) => t.number),
      t0Ns: 0,
      t1Ns: dur,
      repackMode: 'none',
      framesPerBlock: 1,
    };
    state.history.reset(defaults);
    syncControlsFromState();
    renderTree(doc);
    renderCues(doc);
    renderTimeline();
    ui.verify.innerHTML = '<p class="muted" style="padding:16px">导出后自动再导入，比对时间戳、载荷哈希与 Cues。</p>';
    return true;
  }

  function renderFileMeta(doc, name) {
    const seg = doc.segmentDataSize != null ? doc.segmentDataSize : doc.byteLength - doc.segmentDataStart;
    ui.fileMeta.innerHTML = `
      <div><b>${esc(name || '未命名')}</b></div>
      <div>${fmtBytes(doc.byteLength)} · ${doc.tracks.length} 轨 · ${doc.totalFrames.toLocaleString()} 帧 · ${doc.clusters.length} 簇</div>
      <div>TimestampScale ${doc.timestampScale} ns · Segment 载荷 ${fmtBytes(seg)}</div>`;
  }

  function renderTracks(doc) {
    ui.trackList.innerHTML = doc.tracks.map((t) => {
      const typeLabel = t.type === 1 ? '视频' : t.type === 2 ? '音频' : `类型 ${t.type}`;
      const cls = t.type === 1 ? 'video' : t.type === 2 ? 'audio' : '';
      const extra = [
        t.codecId || '未知编解码',
        `${t.frames.length} 帧`,
        t.defaultDurationNs ? `DD ${fmtNs(t.defaultDurationNs)}` : null,
        t.seekPreRollNs ? `预卷 ${fmtNs(t.seekPreRollNs)}` : null,
        t.codecDelayNs ? `CodecDelay ${fmtNs(t.codecDelayNs)}` : null,
      ].filter(Boolean).join(' · ');
      return `
        <label class="track">
          <input type="checkbox" data-track="${t.number}" checked>
          <span>
            <span class="track-name">轨道 ${t.number}</span>
            <span class="track-sub">${esc(extra)}</span>
          </span>
          <span class="track-badge ${cls}">${typeLabel}</span>
        </label>`;
    }).join('');
    for (const box of $$('.track input[data-track]')) {
      box.addEventListener('change', () => {
        const chosen = $$('.track input[data-track]').filter((b) => b.checked).map((b) => Number(b.dataset.track));
        pushPatch({ selectedTracks: chosen });
      });
    }
  }

  // ---------- 元素树 ----------
  const BLOCK_IDS = new Set(['a3', 'a1']);

  function elementOffsetMap(doc) {
    const map = new Map();
    for (const e of doc.errors || []) {
      if (e.elementId) map.set(e.elementId, (map.get(e.elementId) || 0) + 1);
    }
    return map;
  }

  const TREE_AUTO_EXPAND = 400;     // 元素总数低于此值时默认展开
  const TREE_SEARCH_LIMIT = 500;    // 筛选结果最多渲染多少行

  function renderTree(doc) {
    const filter = (ui.treeFilter.value || '').trim().toLowerCase();
    const childrenFor = (node) => {
      if (!node) return null;
      if (node.id === '1f43b675') {
        const cluster = node.lazyCluster != null
          ? doc.clusters[node.lazyCluster]
          : doc.clusters.find((c) => c.node === node);
        return cluster ? Matroska.clusterChildren(doc, cluster) : null;
      }
      return node.children && node.children.length ? node.children : null;
    };
    const roots = [];
    if (doc.tree.ebml) roots.push(doc.tree.ebml);
    roots.push(doc.tree.segment);

    const countTree = (list, depth) => {
      let n = 0;
      if (depth > 8) return n;
      for (const node of list) {
        if (!node) continue;
        n += 1;
        const kids = childrenFor(node);
        if (kids) n += countTree(kids, depth + 1);
      }
      return n;
    };
    const totalCount = countTree(roots, 0);

    if (filter) {
      renderTreeSearch(doc, roots, childrenFor, filter, totalCount);
      return;
    }

    const autoExpand = totalCount <= TREE_AUTO_EXPAND;
    const rootEl = document.createElement('div');
    for (const node of roots) rootEl.appendChild(buildLazyNode(node, autoExpand));
    ui.tree.replaceChildren(rootEl);
    ui.treeStats.textContent = `${totalCount} 个元素${autoExpand ? '' : ' · 点击 ▸ 展开'}`;

    function buildLazyNode(node, expanded) {
      const wrap = document.createElement('div');
      wrap.className = 'node';
      const row = document.createElement('div');
      row.className = 'row';
      const kids = childrenFor(node);
      const isMaster = !!kids && kids.length > 0;
      const name = node.name || ('0x' + String(node.id).toUpperCase());
      let nameCls = 'nm';
      if (isMaster) nameCls += ' master';
      if (BLOCK_IDS.has(node.id)) nameCls += ' blk';
      row.innerHTML = `
        <span class="caret">${isMaster ? (expanded ? '▾' : '▸') : ' '}</span>
        <span class="${nameCls}">${esc(name)}</span>
        <span class="off">off ${node.offset}</span>
        <span class="sz">${node.unknown ? 'size ?' : 'size ' + node.dataSize}</span>
        ${describeValue(node)}`;
      wrap.appendChild(row);
      let childWrap = null;
      const buildChildren = () => {
        if (childWrap) return;
        childWrap = document.createElement('div');
        childWrap.className = 'children';
        wrap.appendChild(childWrap);
        for (const c of kids) {
          const grand = childrenFor(c);
          childWrap.appendChild(buildLazyNode(c, false));
        }
      };
      if (isMaster) {
        if (expanded) buildChildren();
        row.addEventListener('click', (ev) => {
          if (ev.target.closest('.caret')) {
            if (!childWrap) {
              buildChildren();
              row.querySelector('.caret').textContent = '▾';
            } else {
              const collapsed = childWrap.classList.toggle('collapsed');
              row.querySelector('.caret').textContent = collapsed ? '▸' : '▾';
            }
            return;
          }
          selectNode(wrap, node);
        });
      } else {
        row.addEventListener('click', () => selectNode(wrap, node));
      }
      return wrap;
    }

    function selectNode(wrap, node) {
      for (const old of $$('.node.sel')) old.classList.remove('sel');
      wrap.classList.add('sel');
      state.selectedNode = node;
    }
  }

  /** 搜索模式：输出扁平匹配列表（避免展开整棵树）。 */
  function renderTreeSearch(doc, roots, childrenFor, filter, totalCount) {
    const matches = [];
    const stack = roots.map((n) => ({ node: n, path: [] }));
    while (stack.length && matches.length < TREE_SEARCH_LIMIT) {
      const { node, path } = stack.pop();
      if (!node) continue;
      const name = (node.name || ('0x' + String(node.id).toUpperCase())).toLowerCase();
      const text = name + ' off ' + node.offset + ' size ' + node.dataSize + ' ' +
        (node.value == null ? '' : node.value);
      if (text.toLowerCase().includes(filter)) matches.push({ node, path });
      const kids = childrenFor(node);
      if (kids) {
        for (let i = kids.length - 1; i >= 0; i--) stack.push({ node: kids[i], path: path.concat(node) });
      }
    }
    const rootEl = document.createElement('div');
    rootEl.className = 'search-results';
    if (!matches.length) {
      rootEl.innerHTML = '<p class="muted" style="padding:16px">没有匹配的元素。</p>';
    }
    for (const m of matches) {
      const wrap = document.createElement('div');
      wrap.className = 'node search-hit';
      const row = document.createElement('div');
      row.className = 'row';
      const name = m.node.name || ('0x' + String(m.node.id).toUpperCase());
      row.innerHTML = `
        <span class="caret"> </span>
        <span class="nm ${BLOCK_IDS.has(m.node.id) ? 'blk' : ''}">${esc(name)}</span>
        <span class="off">off ${m.node.offset}</span>
        <span class="sz">${m.node.unknown ? 'size ?' : 'size ' + m.node.dataSize}</span>
        ${describeValue(m.node)}`;
      wrap.appendChild(row);
      if (m.path.length) {
        const crumb = document.createElement('div');
        crumb.className = 'crumb';
        crumb.textContent = m.path.map((p) => p.name || ('0x' + String(p.id).toUpperCase())).join(' › ');
        wrap.appendChild(crumb);
      }
      row.addEventListener('click', () => {
        for (const old of $$('.node.sel')) old.classList.remove('sel');
        wrap.classList.add('sel');
        state.selectedNode = m.node;
      });
      rootEl.appendChild(wrap);
    }
    const more = matches.length >= TREE_SEARCH_LIMIT ? `（仅显示前 ${TREE_SEARCH_LIMIT} 条）` : '';
    ui.tree.replaceChildren(rootEl);
    ui.treeStats.textContent = `${totalCount} 个元素 · 匹配 ${matches.length}${more}`;
  }

  function describeValue(node) {
    if (node.unknown) return '<span class="val">未知长度</span>';
    if (node.value == null) return '';
    if (node.valueKind === 'hex') return `<span class="hex">${esc(node.value)}</span>`;
    if (node.valueKind === 'float') return `<span class="val">${Number(node.value).toFixed(3)}</span>`;
    return `<span class="val">${node.value}</span>`;
  }

  // ---------- Cues 核对 ----------
  const CUE_TABLE_LIMIT = 800;

  function renderCues(doc) {
    if (!doc.cues) {
      ui.cues.innerHTML = '<p class="muted" style="padding:16px">文件没有 Cues 元素。</p>';
      return;
    }
    const rows = [];
    let badCount = 0;
    let rendered = 0;
    doc.cues.points.forEach((p, i) => {
      p.trackPositions.forEach((tp) => {
        const seg = doc.segmentDataStart;
        const clusterAbs = tp.clusterPosition != null ? seg + tp.clusterPosition : null;
        const blockAbs = tp.cluster && tp.relativePosition != null ? tp.cluster.dataStart + tp.relativePosition : null;
        const expectedAbs = tp.block ? tp.block.elementOffset : null;
        const ok = tp.block && expectedAbs === blockAbs;
        if (!ok) badCount++;
        if (rendered >= CUE_TABLE_LIMIT) return;
        rendered++;
        rows.push(`
          <tr class="${ok ? '' : 'bad'}">
            <td class="num">${i}</td>
            <td class="num">${p.timeTicks}</td>
            <td class="num">${tp.track}</td>
            <td class="num">${tp.clusterPosition}</td>
            <td class="num">${clusterAbs ?? '—'}</td>
            <td class="num">${tp.relativePosition ?? '—'}</td>
            <td class="num">${blockAbs ?? '—'}</td>
            <td class="num">${expectedAbs ?? '—'}</td>
            <td class="${ok ? 'ok' : 'bad'}">${ok ? '✓' : '✗'}</td>
          </tr>`);
      });
    });
    const allOk = badCount === 0;
    const totalRel = doc.cues.points.reduce((a, p) => a + p.trackPositions.length, 0);
    const more = totalRel > rendered
      ? `<p class="muted small" style="margin-top:10px">仅显示前 ${rendered} 条（共 ${totalRel} 条 CueTrackPositions），核对统计覆盖全部。</p>`
      : '';
    ui.cues.innerHTML = `
      <div class="status small ${allOk ? 'ok' : 'bad'}">
        ${allOk ? '✓ CuePoint 全部指向正确簇/块字节偏移' : `✗ ${badCount} 条错位 Cues`} · ${doc.cues.points.length} 个 CuePoint
      </div>
      <table class="grid">
        <thead><tr>
          <th>#</th><th>CueTime</th><th>Track</th><th>ClusterPos</th><th>簇绝对偏移</th>
          <th>RelPos</th><th>块绝对偏移</th><th>实际块起点</th><th>核对</th>
        </tr></thead>
        <tbody>${rows.join('')}</tbody>
      </table>${more}`;
  }

  // ---------- 时间轴 ----------
  function renderTimeline() {
    if (!state.doc) return;
    const doc = state.doc;
    const s = state.history.get();
    const dur = Math.max(1, computeDurationNs(doc));
    const html = doc.tracks.map((t) => {
      const frames = t.frames;
      if (!frames.length) return '';
      const selLeft = Math.max(0, s.t0Ns / dur) * 100;
      const selRight = Math.min(1, s.t1Ns / dur) * 100;
      const pieces = [];
      const maxMarks = 900;
      const step = Math.max(1, Math.ceil(frames.length / maxMarks));
      for (let i = 0; i < frames.length; i += step) {
        const f = frames[i];
        const left = (f.ptsNs / dur) * 100;
        const w = Math.max(0.12, ((f.durationNs || t.defaultDurationNs) / dur) * 100);
        pieces.push(`<span class="tl-frame" style="left:${left.toFixed(3)}%;width:${w.toFixed(3)}%"></span>`);
      }
      for (const k of t.keyframes) {
        const left = (k.ptsNs / dur) * 100;
        pieces.push(`<span class="tl-key" style="left:${left.toFixed(3)}%"></span>`);
      }
      pieces.push(`<span class="tl-sel" style="left:${selLeft.toFixed(3)}%;width:${Math.max(0, selRight - selLeft).toFixed(3)}%"></span>`);
      return `
        <div class="tl-track">
          <div class="tl-label">
            <span>轨道 ${t.number} · ${t.type === 1 ? '视频' : '音频'}</span>
            <span class="muted">${frames.length} 帧 / ${t.keyframes.length} 关键帧</span>
          </div>
          <div class="tl-rail">${pieces.join('')}</div>
        </div>`;
    }).join('');
    ui.timeline.innerHTML = html || '<p class="muted" style="padding:16px">无轨道可显示。</p>';
  }

  // ---------- 导出 ----------
  function exportCut() {
    if (!state.doc) return;
    const s = state.history.get();
    if (!s.selectedTracks.length) { toast('至少勾选一条轨道', true); return; }
    const started = performance.now();
    let result;
    try {
      result = MkvExport.exportCut(state.doc, {
        selectedTracks: s.selectedTracks,
        t0Ns: s.t0Ns,
        t1Ns: s.t1Ns,
        repack: { mode: s.repackMode, framesPerBlock: s.framesPerBlock },
      });
    } catch (e) {
      showErrors(e.errors || [e.toJSON ? e.toJSON() : e]);
      toast('导出失败：' + (e.message || '未知错误'), true);
      return;
    }
    const elapsed = performance.now() - started;
    // 再导入核对
    let verify;
    try {
      verify = verifyRoundTrip(state.doc, result);
    } catch (e) {
      showErrors(e.errors || [e]);
      toast('导出后再导入失败', true);
      return;
    }
    showErrors(verify.errors.length ? verify.errors : []);
    state.lastExport = { ...result, verify };

    const blob = new Blob([result.bytes], { type: 'video/x-matroska' });
    const url = URL.createObjectURL(blob);
    ui.download.href = url;
    const base = (state.fileName || 'input.mkv').replace(/\.(mkv|mka|webm)$/i, '');
    ui.download.download = `${base}_cut.mkv`;
    ui.download.classList.remove('hidden');
    ui.exportStatus.innerHTML = `完成 · ${fmtBytes(result.bytes.length)} · ${result.plan.items.length} 块 · ${result.plan.clusters.length} 簇 · ${result.cueEntries.length} CuePoint · ${elapsed.toFixed(0)} ms`;
    renderVerify(verify, result);
    renderCues(Matroska.parse(result.bytes));
    renderTimeline();
    toast(verify.ok ? '导出并核对通过' : '导出完成，核对发现问题', !verify.ok);
  }

  // 载荷哈希：按 32 位字处理的 FNV-1a（双累加器），浏览器内 75 MiB 约 60ms
  function payloadHash(bytes) {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    const n = bytes.length;
    const words = n & ~3;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, n);
    for (let i = 0; i < words; i += 4) {
      const w = dv.getUint32(i, true);
      h1 ^= w; h1 = Math.imul(h1, 16777619) >>> 0;
      h2 ^= w; h2 = Math.imul(h2, 2246822519) >>> 0;
    }
    for (let i = words; i < n; i++) {
      h1 ^= bytes[i]; h1 = Math.imul(h1, 16777619) >>> 0;
      h2 ^= bytes[i]; h2 = Math.imul(h2, 2246822519) >>> 0;
    }
    return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
  }

  function verifyRoundTrip(original, result) {
    const outDoc = Matroska.parse(result.bytes);
    const basePts = result.plan.baseNs;
    const errors = [];
    const hash = payloadHash;
    // 原始载荷哈希：按轨道 + ptsNs 建索引（数值键，避免 20 万次字符串拼接）
    const expected = new Map();
    const expectedPts = new Map();
    for (const t of original.tracks) {
      const m = new Map();
      const pts = new Set();
      for (const f of t.frames) {
        m.set(f.ptsNs, hash(f.bytes));
        pts.add(f.ptsNs);
      }
      expected.set(t.number, m);
      expectedPts.set(t.number, pts);
    }
    let checkedFrames = 0;
    let mismatchedFrames = 0;
    const rows = [];
    for (const t of outDoc.tracks) {
      const wantMap = expected.get(t.number) || new Map();
      for (const f of t.frames) {
        checkedFrames++;
        const origPts = f.ptsNs + basePts;
        const want = wantMap.get(origPts);
        const got = hash(f.bytes);
        const ok = want === got;
        if (!ok) {
          mismatchedFrames++;
          if (rows.length < 40) rows.push({ track: t.number, ptsNs: origPts, want, got, ok });
        } else if (rows.length < 12) {
          rows.push({ track: t.number, ptsNs: origPts, want, got, ok });
        }
      }
    }
    const cuesOk = outDoc.cues ? outDoc.cues.points.every((p) => p.resolved) : false;
    if (!cuesOk) errors.push({ code: 'CUE_MISMATCH', byteOffset: outDoc.cues ? outDoc.cues.node.offset : 0, elementId: '1c53bb6b', message: '导出文件的 Cues 未能完全解析到关键帧块' });
    if (mismatchedFrames > 0) errors.push({ code: 'PAYLOAD_MISMATCH', byteOffset: 0, elementId: null, message: `${mismatchedFrames} 帧载荷哈希与源文件不一致` });
    const timestampsOk = (() => {
      for (const t of outDoc.tracks) {
        const pts = expectedPts.get(t.number);
        if (!pts) return false;
        for (const f of t.frames) if (!pts.has(f.ptsNs + basePts)) return false;
      }
      return true;
    })();
    if (!timestampsOk) errors.push({ code: 'TIMESTAMP_MISMATCH', byteOffset: 0, elementId: null, message: '输出时间戳无法映射回源文件' });
    return {
      ok: errors.length === 0 && timestampsOk && cuesOk && mismatchedFrames === 0,
      outDoc, checkedFrames, mismatchedFrames, cuesOk, timestampsOk, rows, errors, basePts,
      outCueCount: outDoc.cues ? outDoc.cues.points.length : 0,
      outClusters: outDoc.clusters.length,
      outFrames: outDoc.totalFrames,
    };
  }

  function renderVerify(v, result) {
    const kpi = (k, val, cls) => `<div class="kpi"><div class="k">${k}</div><div class="v ${cls || ''}">${val}</div></div>`;
    const rowsHtml = v.rows.map((r) => `
      <div class="verify-row">
        <span class="t">轨道 ${r.track} @ ${fmtNs(r.ptsNs)} · ${r.ok ? '✓ 一致' : '✗ 不一致'}</span>
        <span class="h">${r.want} → ${r.got}</span>
      </div>`).join('');
    ui.verify.innerHTML = `
      <div class="verify-grid">
        ${kpi('再导入帧数', v.outFrames.toLocaleString())}
        ${kpi('载荷哈希', v.mismatchedFrames === 0 ? '全部一致' : v.mismatchedFrames + ' 帧不一致', v.mismatchedFrames === 0 ? 'ok' : 'bad')}
        ${kpi('时间戳', v.timestampsOk ? '可映射' : '错位', v.timestampsOk ? 'ok' : 'bad')}
        ${kpi('Cues 解析', v.cuesOk ? v.outCueCount + ' 条 ✓' : '✗', v.cuesOk ? 'ok' : 'bad')}
        ${kpi('簇数', String(v.outClusters))}
        ${kpi('基准平移', fmtNs(v.basePts))}
      </div>
      <div class="verify-list">${rowsHtml || '<p class="muted">无帧可比对。</p>'}</div>`;
  }

  // ---------- 事件 ----------
  ui.drop.addEventListener('click', () => ui.fileInput.click());
  ui.drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); ui.fileInput.click(); } });
  ui.fileInput.addEventListener('change', () => { loadFile(ui.fileInput.files[0]); ui.fileInput.value = ''; });
  ['dragenter', 'dragover'].forEach((ev) => ui.drop.addEventListener(ev, (e) => { e.preventDefault(); ui.drop.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach((ev) => ui.drop.addEventListener(ev, (e) => { e.preventDefault(); ui.drop.classList.remove('drag'); }));
  ui.drop.addEventListener('drop', (e) => {
    const file = e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) loadFile(file);
  });

  ui.t0.addEventListener('change', () => pushPatch({ t0Ns: Math.max(0, Math.round(Number(ui.t0.value) || 0)) }));
  ui.t1.addEventListener('change', () => pushPatch({ t1Ns: Math.max(0, Math.round(Number(ui.t1.value) || 0)) }));
  ui.repackMode.addEventListener('change', () => pushPatch({ repackMode: ui.repackMode.value }));
  ui.repackFrames.addEventListener('change', () => pushPatch({ framesPerBlock: Math.round(Number(ui.repackFrames.value) || 1) }));
  ui.exportBtn.addEventListener('click', exportCut);
  ui.treeFilter.addEventListener('input', () => { if (state.doc) renderTree(state.doc); });

  for (const chip of $$('.chip[data-range]')) {
    chip.addEventListener('click', () => {
      if (!state.doc) return;
      const dur = computeDurationNs(state.doc);
      const mode = chip.dataset.range;
      if (mode === 'full') pushPatch({ t0Ns: 0, t1Ns: dur });
      else if (mode === 'first-half') pushPatch({ t0Ns: 0, t1Ns: Math.round(dur / 2) });
      else if (mode === 'middle') pushPatch({ t0Ns: Math.round(dur / 4), t1Ns: Math.round((dur * 3) / 4) });
    });
  }

  ui.undo.addEventListener('click', () => { if (state.history.undo()) { showErrors([]); syncControlsFromState(); } });
  ui.redo.addEventListener('click', () => { if (state.history.redo()) { showErrors([]); syncControlsFromState(); } });
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) state.history.redo(); else state.history.undo();
      syncControlsFromState();
    }
  });

  for (const tab of $$('.tab')) {
    tab.addEventListener('click', () => {
      for (const t of $$('.tab')) t.classList.toggle('active', t === tab);
      for (const body of $$('.tab-body')) body.classList.toggle('active', body.id === 'tab-' + tab.dataset.tab);
      if (tab.dataset.tab === 'timeline') renderTimeline();
    });
  }
  $('#error-close').addEventListener('click', () => ui.errors.classList.add('hidden'));

  // 暴露给自动化测试
  globalThis.__mkvApp = {
    loadBytes, exportCut, state, ui, pushPatch, verifyRoundTrip,
  };
})();
