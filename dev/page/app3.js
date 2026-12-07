/* ---------------- 导出 ---------------- */
function buildPGM(bytes, W, H) {
  const header = `P5\n${W} ${H}\n255\n`;
  const out = new Uint8Array(header.length + bytes.length);
  for (let i = 0; i < header.length; i++) out[i] = header.charCodeAt(i);
  out.set(bytes, header.length);
  return { bytes: out, header };
}

function bytesToBase64(bytes) {
  let s = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(bytes.length, i + step)));
  }
  return btoa(s);
}

let exportPayloadText = '';

function renderExport() {
  const d = state.doc;
  const res = state.result;
  if (!d || !res) return;
  const expName = $('expName');
  if (expName.dataset.target !== String(state.target)) {
    expName.dataset.target = String(state.target);
    expName.value = `frame-${String(state.target).padStart(3, '0')}-patched.pgm`;
  }
  const { bytes, header } = buildPGM(res.corrected, d.width, d.height);
  exportPayloadText = bytesToBase64(bytes);
  const headEl = $('expHead');
  headEl.innerHTML = '';
  const lines = header.split('\n').filter(Boolean);
  lines.forEach((line, i) => {
    const span = document.createElement('span');
    span.textContent = line;
    if (i === 0) span.className = 'magic';
    headEl.appendChild(span);
    if (i < lines.length - 1) headEl.appendChild(document.createElement('br'));
  });
  $('expBytes').textContent = `${bytes.length} 字节 · ${d.width}×${d.height} · 未补 ${res.stats.unresolvedPixels} 点保留原码`;
  drawExportPreview(res.corrected, d);
  $('expPayload').value = exportPayloadText;
}

function drawExportPreview(bytes, d) {
  const pre = $('expPreview');
  if (!pre) return;
  const cell = Math.max(2, Math.min(56, Math.floor(Math.min(150 / d.width, 110 / d.height))));
  pre.width = d.width * cell;
  pre.height = d.height * cell;
  pre.style.width = Math.min(d.width * cell, 520) + 'px';
  pre.style.height = 'auto';
  const g = pre.getContext('2d');
  g.imageSmoothingEnabled = false;
  const img = g.createImageData(d.width, d.height);
  for (let p = 0, q = 0; p < d.width * d.height; p++, q += 4) {
    const v = bytes[p];
    img.data[q] = v; img.data[q + 1] = v; img.data[q + 2] = v; img.data[q + 3] = 255;
  }
  const off = document.createElement('canvas');
  off.width = d.width; off.height = d.height;
  off.getContext('2d').putImageData(img, 0, 0);
  g.drawImage(off, 0, 0, pre.width, pre.height);
}

function say(msg, kind) {
  const el = $('expMsg');
  el.className = 'expMsg' + (kind ? ' ' + kind : '');
  el.textContent = msg;
}

function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    return navigator.clipboard.writeText(text);
  }
  return Promise.reject(new Error('no clipboard'));
}

function setupExport() {
  $('btnCopyB64').addEventListener('click', () => {
    const name = $('expName').value.trim() || 'frame.pgm';
    copyText(exportPayloadText).then(() => {
      $('expCmdWrap').hidden = false;
      $('expCmd').textContent = `base64 -d > ${name}`;
      say(`已复制 ${exportPayloadText.length} 字符的 Base64。`, 'ok');
      $('expPayloadWrap').hidden = true;
    }).catch(() => {
      $('expPayloadWrap').hidden = false;
      const ta = $('expPayload');
      ta.focus();
      ta.select();
      $('expCmdWrap').hidden = false;
      $('expCmd').textContent = `base64 -d > ${name}`;
      say('剪贴板被拒绝。下面文本已选中，请手动复制。', 'err');
    });
  });
  $('btnShowB64').addEventListener('click', () => {
    const wrap = $('expPayloadWrap');
    wrap.hidden = !wrap.hidden;
    $('btnShowB64').textContent = wrap.hidden ? '显示 Base64' : '收起 Base64';
    if (!wrap.hidden) {
      const ta = $('expPayload');
      ta.value = exportPayloadText;
      ta.select();
    }
  });
  $('btnCopyCmd').addEventListener('click', () => {
    const cmd = $('expCmd').textContent;
    copyText(cmd).then(() => say('命令已复制。', 'ok')).catch(() => {
      say('剪贴板被拒绝，请手动选中命令复制。', 'err');
    });
  });
}

/* ---------------- 样本与启动 ---------------- */
function setupSamples() {
  const load = (raw, name, target) => {
    loadDoc(raw, name, { target });
  };
  $('loadDemo').addEventListener('click', () => load(SAMPLE_DOCS.demo, 'scratch-quorum-demo.json', SAMPLE_DOCS.demo.__target));
  $('loadOriginal').addEventListener('click', () => load(SAMPLE_DOCS.original, 'scratch-quorum.json', SAMPLE_DOCS.original.__target));
  $('fileInput').addEventListener('change', (ev) => {
    const file = ev.target.files && ev.target.files[0];
    ev.target.value = '';
    if (file) readFile(file);
  });
  document.body.addEventListener('dragover', (ev) => { ev.preventDefault(); });
  document.body.addEventListener('drop', (ev) => {
    ev.preventDefault();
    const file = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
    if (!file) return;
    if (!/\.json$/i.test(file.name)) { showAlert(['请拖入 .json 文件']); return; }
    readFile(file);
  });
}

function readFile(file) {
  const reader = new FileReader();
  reader.onload = () => {
    let raw;
    try { raw = JSON.parse(reader.result); }
    catch (e) { showAlert(['不是合法 JSON：' + e.message]); return; }
    loadDoc(raw, file.name, {});
  };
  reader.onerror = () => showAlert(['读文件失败']);
  reader.readAsText(file);
}

function boot() {
  bindTolerance();
  setupViewport();
  setupExport();
  setupSamples();
  for (const btn of document.querySelectorAll('#modeSeg button')) {
    btn.addEventListener('click', () => {
      state.mode = btn.dataset.mode;
      for (const b of document.querySelectorAll('#modeSeg button')) b.classList.toggle('on', b.dataset.mode === state.mode);
      renderLegend();
      draw();
    });
  }
  for (const btn of document.querySelectorAll('[data-z]')) {
    btn.addEventListener('click', () => {
      if (btn.dataset.z === 'in') setZoom(state.zoomFactor * 1.3);
      else if (btn.dataset.z === 'out') setZoom(state.zoomFactor / 1.3);
      else { state.zoomFactor = 1; draw(); }
    });
  }
  $('chkBlocks').addEventListener('change', () => { state.showBlocks = $('chkBlocks').checked; draw(); });
  $('chkRing').addEventListener('change', () => {
    state.showRing = $('chkRing').checked;
    buildHitMaps();
    draw();
  });
  let rz = 0;
  window.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(draw, 120); });
  document.addEventListener('keydown', (ev) => {
    if (ev.target && /^(INPUT|TEXTAREA|SELECT)$/.test(ev.target.tagName)) return;
    if (!state.result) return;
    if (ev.key === ']' || ev.key === '.') {
      ev.preventDefault();
      focusBlock(Math.min(state.result.results.length - 1, state.focus + 1));
    }
    if (ev.key === '[' || ev.key === ',') {
      ev.preventDefault();
      focusBlock(Math.max(0, state.focus - 1));
    }
    if (ev.key === '=' || ev.key === '+') { ev.preventDefault(); setZoom(state.zoomFactor * 1.3); }
    if (ev.key === '-') { ev.preventDefault(); setZoom(state.zoomFactor / 1.3); }
  });
  loadDoc(SAMPLE_DOCS.demo, 'scratch-quorum-demo.json', { target: SAMPLE_DOCS.demo.__target });
}

boot();
