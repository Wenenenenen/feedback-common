/* UI 控制器：文件 I/O、参数应用、撤销/重做、MSHL 往返、视口联动与结果呈现 */
(function () {
  'use strict';
  const MC = globalThis.MC;
  const $ = (id) => document.getElementById(id);

  const history = new MC.History(60);
  let renderer = null;
  let selectedCluster = 0;
  let rawSourceMesh = null; // 当前数据源（未受参数影响）
  let mshlRoundTripInfo = null;

  /* ---------------- Toast ---------------- */
  function toast(kind, title, body, location) {
    const host = $('toastHost');
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.innerHTML = `<div class="t-title"></div><div class="t-body"></div>` +
      (location ? `<div class="t-loc"></div>` : '');
    el.querySelector('.t-title').textContent = title;
    if (body) el.querySelector('.t-body').textContent = body;
    if (location) el.querySelector('.t-loc').textContent = '位置: ' + location;
    host.appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .3s'; }, 5200);
    setTimeout(() => el.remove(), 5600);
  }

  /* ---------------- 载入与提交 ---------------- */
  function loadDataJSON(data, sourceLabel) {
    try {
      const mesh = MC.loadMeshJSON(data);
      rawSourceMesh = mesh;
      const res = MC.commitChange(history, { mesh });
      if (!res.ok) throw res.error;
      afterCommit(sourceLabel || mesh.name);
      if (mesh.degenerate.length)
        toast('info', '检测到退化零面积面',
          `${mesh.degenerate.length} 个退化面已记录并跳过分簇（编号见控制台）`, null);
      return true;
    } catch (err) {
      handleError(err, '网格载入失败');
      return false;
    }
  }

  function applyParams() {
    if (!rawSourceMesh) { toast('error', '尚未载入网格', '请先选择样例或导入 JSON'); return; }
    const params = {
      maxVerts: parseInt($('inMaxVerts').value, 10),
      maxPrims: parseInt($('inMaxPrims').value, 10),
      coneWeight: parseFloat($('inConeWeight').value),
    };
    const res = MC.commitChange(history, { mesh: rawSourceMesh, params });
    if (!res.ok) { handleError(res.error, '参数应用失败'); return; }
    afterCommit('参数变更');
  }

  function afterCommit(label) {
    const snap = history.current;
    selectedCluster = Math.min(selectedCluster, snap.clusters.length - 1);
    syncParamInputs(snap);
    refreshAll();
    updateHistoryUI();
    $('statusText').textContent = `已更新：${label} · ${snap.clusters.length} 簇 · 全流程 ${snap.timings.totalMs.toFixed(1)} ms`;
    if (renderer) renderer.frameMesh(snap);
  }

  function handleError(err, title) {
    const loc = err.location !== undefined && err.location !== null ? err.location
      : (err.offset !== null && err.offset !== undefined ? `字节偏移 ${err.offset}` : null);
    toast('error', title, err.message, loc);
    $('statusText').textContent = `${title}：${err.message}（原状态已保留）`;
    console.error(title, err);
  }

  /* ---------------- 刷新 UI ---------------- */
  function syncParamInputs(snap) {
    $('inMaxVerts').value = snap.params.maxVerts;
    $('inMaxPrims').value = snap.params.maxPrims;
    $('inConeWeight').value = snap.params.coneWeight;
    $('valMaxVerts').textContent = snap.params.maxVerts;
    $('valMaxPrims').textContent = snap.params.maxPrims;
    $('valConeWeight').textContent = snap.params.coneWeight.toFixed(2);
  }

  function refreshAll() {
    const snap = history.current;
    if (!snap) return;
    const { mesh, clusters, cull, timings } = snap;

    $('meshName').textContent = mesh.name;
    $('meshCounts').textContent = `${mesh.vertices.length / 3} / ${mesh.triCount}`;
    $('degenerateCount').textContent = mesh.degenerate.length;
    $('clusterCount').textContent = `${clusters.length} / ${snap.mshlBytes.length} B`;

    // 实例/相机下拉
    fillSelect($('selInstance'), mesh.instances.map((i) => i.id));
    fillSelect($('selCamera'), mesh.cameras.map((c) => c.id));
    refreshMatrixDetail();

    // 当前实例×相机结果
    const instId = $('selInstance').value;
    const camId = $('selCamera').value;
    const r = cull.results.find((x) => x.instanceId === instId && x.cameraId === camId);

    // 结论
    const verdict = $('verdict');
    if (cull.totalFalseCulls === 0) {
      verdict.className = 'verdict ok';
      verdict.textContent = '✓ 零误剔：所有被剔除簇内无真实可见三角形';
    } else {
      verdict.className = 'verdict bad';
      verdict.textContent = `✗ 发现 ${cull.totalFalseCulls} 个误剔三角形`;
    }
    $('stFalseCulls').textContent = r ? r.falseCulls : 0;
    $('stFalseCulls').style.color = r && r.falseCulls ? 'var(--danger)' : 'var(--ok)';
    $('stVisible').textContent = r ? r.visibleTris : 0;
    $('stBackCull').textContent = r ? r.backCulledClusters : 0;
    $('stFrustCull').textContent = r ? r.frustumCulledClusters : 0;

    // 性能
    $('tmCluster').textContent = timings.clusterMs.toFixed(2) + ' ms';
    $('tmGeom').textContent = timings.geometryMs.toFixed(2) + ' ms';
    $('tmCull').textContent = timings.cullMs.toFixed(2) + ' ms';
    $('tmMshl').textContent = timings.mshlMs.toFixed(2) + ' ms';
    $('tmTotal').textContent = timings.totalMs.toFixed(2) + ' ms';
    const flag = $('perfFlag');
    if (timings.totalMs <= 2500) {
      flag.className = 'perf-flag good';
      flag.textContent = `满足 4 万面 ≤ 2.5s（预算余量 ${(2500 - timings.totalMs).toFixed(0)} ms）`;
    } else {
      flag.className = 'perf-flag slow';
      flag.textContent = '超出 2.5s 预算';
    }

    // 明细表
    const table = $('resultTable');
    table.innerHTML = '';
    for (const x of cull.results) {
      const cam = mesh.cameras.find((c) => c.id === x.cameraId);
      const row = document.createElement('div');
      row.className = 'result-row';
      row.innerHTML =
        `<span class="name" title="${x.instanceId} × ${x.cameraId}">${x.instanceId} × ${x.cameraId}</span>` +
        `<span class="tag ${cam.type === 'perspective' ? 'p' : 'o'}">${cam.type === 'perspective' ? '透视' : '正交'}</span>` +
        `<span class="cell">可见 ${x.visibleTris}</span>` +
        `<span class="cell ${x.falseCulls ? 'nonzero' : 'zero'}">误剔 ${x.falseCulls}</span>`;
      table.appendChild(row);
    }

    refreshClusterDetail();
    if (renderer) {
      renderer.options.instanceIndex = mesh.instances.findIndex((i) => i.id === instId);
      renderer._testCamId = camId;
      renderer.dirty = true;
    }
  }

  function refreshMatrixDetail() {
    const snap = history.current;
    if (!snap) return;
    const inst = snap.mesh.instances.find((i) => i.id === $('selInstance').value);
    if (!inst) return;
    const m = inst.matrix;
    const fmt = (x) => (x >= 0 ? ' ' : '') + x.toFixed(2).padStart(6);
    const rows = [];
    for (let r = 0; r < 4; r++)
      rows.push(m.slice(4 * r, 4 * r + 4).map(fmt).join('  '));
    const det = MC.det3(m);
    $('matrixDetail').textContent =
      rows.join('\n') + `\ndet(3x3)=${det.toFixed(3)}${det < 0 ? '  (镜像)' : ''}`;
  }

  function refreshClusterDetail() {
    const snap = history.current;
    if (!snap || !snap.clusters.length) return;
    selectedCluster = Math.max(0, Math.min(selectedCluster, snap.clusters.length - 1));
    const cl = snap.clusters[selectedCluster];
    $('clusterLabel').textContent = `${selectedCluster + 1} / ${snap.clusters.length}`;
    const q = cl.quant;
    const cone = cl.cone;
    const inst = snap.mesh.instances.find((i) => i.id === $('selInstance').value);
    const worldCone = MC.buildInstanceCone(snap.mesh, cl, inst.matrix);
    const lines = [
      `顶点数 ${cl.vertCount} (≤${snap.params.maxVerts})`,
      `面数   ${cl.primCount} (≤${snap.params.maxPrims})`,
      `包围球 c=(${cl.sphere.c.map((x) => x.toFixed(3)).join(', ')})`,
      `        R=${cl.sphere.r.toFixed(4)}`,
      cone.cullable
        ? `局域球冠 axis=(${cone.axis.map((x) => x.toFixed(3)).join(', ')})`
        : `局域球冠 不可剔除 (半角≥90°)`,
      cone.cullable ? `        halfAngle=${(cone.halfAngle * 180 / Math.PI).toFixed(2)}°` : '',
      `snorm8 轴 (${q.qx}, ${q.qy}, ${q.qz})`,
      `snorm8 cutoff=${q.cutoff}${q.cutoff >= 127 ? ' (不可剔除标记)' : ''}`,
      `解码轴 (${q.axisDec.map((x) => x.toFixed(3)).join(', ')})`,
      `量化保守角 θ=${(q.thetaCons * 180 / Math.PI).toFixed(2)}°`,
      `局部锥顶 A=(${cl.apexCons.map((x) => x.toFixed(3)).join(', ')})`,
      worldCone.cullable
        ? `世界锥角 θ'=${(worldCone.theta * 180 / Math.PI).toFixed(2)}° sin=${worldCone.sinTheta.toFixed(4)}`
        : '世界锥：该实例下不可剔除',
    ].filter(Boolean);
    $('clusterDetail').textContent = lines.join('\n');
    if (renderer) renderer.options.highlightCluster = selectedCluster;
  }

  function fillSelect(sel, values) {
    const keep = sel.value;
    sel.innerHTML = '';
    for (const v of values) {
      const opt = document.createElement('option');
      opt.value = v; opt.textContent = v;
      sel.appendChild(opt);
    }
    if (values.includes(keep)) sel.value = keep;
  }

  function updateHistoryUI() {
    $('btnUndo').disabled = !history.canUndo;
    $('btnRedo').disabled = !history.canRedo;
    $('historyPos').textContent = `历史 ${history.index + 1}/${history.stack.length}`;
  }

  /* ---------------- 撤销/重做 ---------------- */
  function undo() {
    const s = history.undo();
    if (!s) return;
    rawSourceMesh = s.mesh;
    syncParamInputs(s);
    refreshAll(); updateHistoryUI();
    renderer.frameMesh(s);
    $('statusText').textContent = '撤销';
  }
  function redo() {
    const s = history.redo();
    if (!s) return;
    rawSourceMesh = s.mesh;
    syncParamInputs(s);
    refreshAll(); updateHistoryUI();
    renderer.frameMesh(s);
    $('statusText').textContent = '重做';
  }

  /* ---------------- MSHL 导出/导入 ---------------- */
  function exportMSHL() {
    const snap = history.current;
    if (!snap) { toast('error', '无数据可导出'); return; }
    const blob = new Blob([snap.mshlBytes], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${snap.mesh.name}.mshl`;
    a.click();
    URL.revokeObjectURL(url);
    toast('success', 'MSHL 已导出', `${snap.mshlBytes.length} 字节，含覆盖全文的 CRC-32`);
  }

  function importMSHL(file) {
    const snap = history.current;
    if (!snap) { toast('error', '请先载入网格 JSON 再导入 MSHL 做一致性核对'); return; }
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const bytes = new Uint8Array(reader.result);
        const parsed = MC.parseMSHL(bytes, snap.mesh); // 坏 CRC/越界在此抛错，原状态保留
        // 重新编码并字节级比对
        const reBytes = MC.buildMSHL(snap.mesh, parsed.clusters, snap.params);
        const identical = reBytes.length === bytes.length &&
          reBytes.every((b, i) => b === bytes[i]);
        mshlRoundTripInfo = { identical, parsed };
        if (identical)
          toast('success', 'MSHL 导入并往返一致',
            `${parsed.meshletCount} 个 meshlet，重新编码字节级相同，CRC-32 校验通过`);
        else
          toast('error', 'MSHL 往返不一致', '重新编码与原文件存在字节差异');
        $('statusText').textContent = `MSHL 导入：${parsed.meshletCount} 簇，往返${identical ? '一致' : '不一致'}`;
      } catch (err) {
        handleError(err, 'MSHL 导入失败');
      }
    };
    reader.readAsArrayBuffer(file);
  }

  function importJSON(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = JSON.parse(reader.result);
        loadDataJSON(data, file.name);
      } catch (err) {
        if (err instanceof MC.MeshError) handleError(err, '网格载入失败');
        else handleError(err, 'JSON 解析失败');
      }
    };
    reader.readAsText(file);
  }

  /* ---------------- 样例与压力网格 ---------------- */
  const SAMPLES = [
    { file: 'icosphere_sub2.json', label: 'icosphere_sub2（镜像拉伸实例）' },
    { file: 'subdivided_housing.json', label: 'subdivided_housing' },
  ];

  async function loadSample(file) {
    try {
      const resp = await fetch('samples/extracted/' + file);
      if (!resp.ok) throw new Error('样例 fetch 失败：' + resp.status);
      const data = await resp.json();
      loadDataJSON(data, file);
    } catch (err) {
      toast('error', '样例载入失败', err.message + '（可用“导入网格 JSON”手动选择 samples/extracted 下文件）');
    }
  }

  function genStress() {
    const target = parseInt($('stressSize').value, 10);
    const n = Math.max(2, Math.round(Math.sqrt(target / 2)));
    const data = MC.generateStressMesh(n, {
      maxVerts: parseInt($('inMaxVerts').value, 10),
      maxPrims: parseInt($('inMaxPrims').value, 10),
      coneWeight: parseFloat($('inConeWeight').value),
      injectDegenerate: true,
    });
    const ok = loadDataJSON(data, 'stress');
    if (ok) toast('info', '压力网格已生成',
      `${data.indices.length / 3} 三角形，含 1 个注入退化面与 1 个镜像非均匀实例`);
  }

  /* ---------------- 渲染循环 ---------------- */
  function loop() {
    const snap = history.current;
    if (renderer && snap) {
      const cam = snap.mesh.cameras.find((c) => c.id === $('selCamera').value) || snap.mesh.cameras[0];
      renderer.render(snap, cam);
    } else if (renderer) {
      renderer.render(null);
    }
    requestAnimationFrame(loop);
  }

  /* ---------------- 事件绑定 ---------------- */
  function bind() {
    const canvas = $('scene');
    renderer = new MC.SceneRenderer(canvas);

    SAMPLES.forEach((s) => {
      const b = document.createElement('button');
      b.className = 'btn'; b.textContent = s.label;
      b.onclick = () => loadSample(s.file);
      $('sampleBtns').appendChild(b);
    });
    $('btnStress').onclick = genStress;

    $('inMaxVerts').oninput = (e) => { $('valMaxVerts').textContent = e.target.value; };
    $('inMaxPrims').oninput = (e) => { $('valMaxPrims').textContent = e.target.value; };
    $('inConeWeight').oninput = (e) => { $('valConeWeight').textContent = parseFloat(e.target.value).toFixed(2); };
    $('btnApply').onclick = applyParams;

    $('btnUndo').onclick = undo;
    $('btnRedo').onclick = redo;
    $('btnExport').onclick = exportMSHL;
    $('fileMshl').onchange = (e) => { if (e.target.files[0]) importMSHL(e.target.files[0]); e.target.value = ''; };
    $('fileJson').onchange = (e) => { if (e.target.files[0]) importJSON(e.target.files[0]); e.target.value = ''; };

    $('selInstance').onchange = () => { refreshMatrixDetail(); refreshClusterDetail(); refreshAll(); renderer.frameMesh(history.current); };
    $('selCamera').onchange = () => { refreshAll(); };
    $('chkLockCam').onchange = (e) => {
      // 锁定测试相机：观察相机保持独立；锁定时屏蔽视口对测试相机的影响（本就是两套相机，此处仅标记）
      renderer.lockedTestCam = e.target.checked;
      toast('info', e.target.checked ? '测试相机已锁定' : '测试相机已解锁',
        e.target.checked ? '观察相机仍可自由轨道，剔除结果基于锁定的测试相机' : null);
    };

    const tg = (id, key) => $(id).onchange = (e) => { renderer.options[key] = e.target.checked; renderer.dirty = true; };
    tg('tgWire', 'showWireframe');
    tg('tgSpheres', 'showSpheres');
    tg('tgCones', 'showCones');
    tg('tgApex', 'showApex');
    tg('tgFrustum', 'showFrustum');
    tg('tgCamMark', 'showTestCameras');
    tg('tgCullColor', 'cullColor');
    $('selViewMode').onchange = (e) => { renderer.view.mode = e.target.value; renderer.dirty = true; };
    $('btnFrame').onclick = () => { const s = history.current; if (s) renderer.frameMesh(s); };

    $('btnPrevCl').onclick = () => { selectedCluster--; refreshClusterDetail(); };
    $('btnNextCl').onclick = () => { selectedCluster++; refreshClusterDetail(); };

    window.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
    });

    updateHistoryUI();
  }

  window.addEventListener('DOMContentLoaded', () => {
    bind();
    loop();
    // 自动载入第一个样例
    loadSample(SAMPLES[0].file);
  });
})();
