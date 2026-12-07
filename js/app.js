/*!
 * venue-page-reel 界面控制器：加载 / 时间轴 / 频道页选择 / 网格渲染 /
 * 格子包号核查 / 丢包与纠错列表 / 下载导出。
 * 仅依赖 js/engine.js 暴露的 window.VenueReel，无外部库。
 */
(function () {
  'use strict';
  var E = window.VenueReel;
  if (!E) { document.body.innerHTML = '<p style="padding:40px;color:#f87171">引擎 js/engine.js 未加载。</p>'; return; }

  var ROWS = E.ROWS, COLS = E.COLS, CH = E.CHANNEL_COUNT, CELL_COUNT = E.CELL_COUNT;
  var $ = function (id) { return document.getElementById(id); };

  // ---------------- 运行时状态 ----------------
  var app = {
    ds: null,
    session: null,
    sourceName: '',
    time: 0,
    playing: false,
    rafId: 0,
    lastTs: 0,
    speed: 1,
    channel: 0,
    viewPages: new Array(CH).fill(null), // 每频道固定查看的页号；null = 跟随当前页
    selected: null,                      // {r,c}
    seekRaf: 0,
    // 列表分页
    dropLimit: 200,
    corrLimit: 200,
    dropFilter: '',
    dropPktQuery: ''
  };

  var els = {};
  var cellEls = []; // 960 个按钮，按 r*40+c

  // ---------------- 小工具 ----------------
  function toast(msg, ms) {
    var t = els.toast;
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(function () { t.classList.remove('show'); }, ms || 2200);
  }

  function showBanner(msg, kind) {
    els.banner.hidden = false;
    els.banner.className = 'banner ' + (kind || 'warn');
    els.bannerText.textContent = msg;
  }
  function hideBanner() { els.banner.hidden = true; }

  function fmtInt(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }

  function currentView() {
    if (!app.session) return E.resolveView(E.createState(), 0, null);
    return E.resolveView(app.session.state, app.channel, app.viewPages[app.channel]);
  }

  // ---------------- 构建静态网格 ----------------
  function buildGrid() {
    var grid = els.grid;
    grid.innerHTML = '';
    cellEls = [];
    var frag = document.createDocumentFragment();

    var corner = document.createElement('div');
    corner.className = 'corner';
    frag.appendChild(corner);

    for (var c = 0; c < COLS; c++) {
      var hc = document.createElement('div');
      hc.className = 'col-head';
      hc.textContent = c;
      hc.setAttribute('aria-hidden', 'true');
      frag.appendChild(hc);
    }

    for (var r = 0; r < ROWS; r++) {
      var rh = document.createElement('div');
      rh.className = 'row-head';
      rh.textContent = r;
      rh.setAttribute('aria-hidden', 'true');
      frag.appendChild(rh);
      for (var cc = 0; cc < COLS; cc++) {
        (function (r, c) {
          var b = document.createElement('button');
          b.type = 'button';
          b.className = 'cell';
          b.dataset.r = r;
          b.dataset.c = c;
          b.dataset.pkt = '';
          b.setAttribute('role', 'gridcell');
          b.addEventListener('click', function () { selectCell(r, c); });
          frag.appendChild(b);
          cellEls[r * COLS + c] = b;
        })(r, cc);
      }
    }
    grid.appendChild(frag);

    // 方向键移动选中格；空格播放/暂停
    grid.addEventListener('keydown', function (ev) {
      if (!app.selected) {
        if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') { ev.preventDefault(); selectCell(0, 0); }
        return;
      }
      var r = app.selected.r, c = app.selected.c;
      var moved = true;
      if (ev.key === 'ArrowLeft') c = Math.max(0, c - 1);
      else if (ev.key === 'ArrowRight') c = Math.min(COLS - 1, c + 1);
      else if (ev.key === 'ArrowUp') r = Math.max(0, r - 1);
      else if (ev.key === 'ArrowDown') r = Math.min(ROWS - 1, r + 1);
      else if (ev.key === ' ') { ev.preventDefault(); togglePlay(); }
      else moved = false;
      if (moved) { ev.preventDefault(); selectCell(r, c, true); }
    });
  }

  function buildChannelTabs() {
    var wrap = els.channelTabs;
    wrap.innerHTML = '';
    for (var m = 0; m < CH; m++) {
      (function (m) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'ch-btn';
        b.dataset.channel = m;
        b.setAttribute('role', 'tab');
        b.innerHTML = '<span>频道 ' + m + '</span><span class="ch-page" data-role="page">—</span>' +
          '<span class="ch-badge" data-role="badge">0</span>';
        b.addEventListener('click', function () { setChannel(m); });
        wrap.appendChild(b);
      })(m);
    }
  }

  // ---------------- 数据加载 ----------------
  function loadData(data, name) {
    var ds;
    try {
      ds = E.prepareDataset(data);
    } catch (err) {
      showBanner('导入失败：' + (err && err.message ? err.message : err) + '。当前页面保留已加载的数据。', 'error');
      toast('JSON 解析/编译失败');
      return false;
    }
    app.ds = ds;
    app.session = E.createSession(ds);
    app.sourceName = name || '内存数据';
    app.channel = 0;
    app.viewPages = new Array(CH).fill(null);
    app.selected = null;
    app.dropLimit = 200;
    app.corrLimit = 200;
    app.dropFilter = '';
    app.dropPktQuery = '';
    app._pageSelSig = null;
    stopPlay();

    // 打开即演算到最晚时刻，直接呈现完整回放画面
    app.time = ds.uniqueMs.length ? ds.uniqueMs[ds.uniqueMs.length - 1] : 0;
    app.session.seekTime(app.time);

    els.sourceName.textContent = '数据：' + app.sourceName + ' · codebook ' + ds.codebook.length + ' 项';
    els.fileInput.value = '';
    buildDropFilterOptions();
    renderAll();
    toast('已载入 ' + fmtInt(ds.count) + ' 条记录');
    return true;
  }

  function loadFile(file) {
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      var data;
      try { data = JSON.parse(String(reader.result)); }
      catch (err) { showBanner('文件 ' + file.name + ' 不是合法 JSON：' + err.message, 'error'); return; }
      hideBanner();
      loadData(data, file.name);
    };
    reader.onerror = function () { showBanner('读取文件失败：' + file.name, 'error'); };
    reader.readAsText(file, 'utf-8');
  }

  async function autoLoadSample() {
    try {
      var resp = await fetch('samples/venue-pages.json', { cache: 'no-store' });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      var data = await resp.json();
      hideBanner();
      loadData(data, 'samples/venue-pages.json');
    } catch (err) {
      els.chipLoaded.innerHTML = '未自动加载样例（' + (err.message || err) + '）';
      showBanner('无法自动读取 samples/venue-pages.json（通过 file:// 直接打开时浏览器会拦截本地 fetch）。请点击「导入 venue-pages.json」选择文件，或将 JSON 拖入页面；用 <code>npm run serve</code> 经 http 打开可自动加载。', 'warn');
    }
  }

  // ---------------- 渲染 ----------------
  function renderAll() {
    renderStatus();
    renderChannelTabs();
    renderPageSelect();
    renderGrid();
    renderInspector();
    renderDropList();
    renderCorrList();
    renderStats();
    syncTimeControls();
  }

  function renderStatus() {
    var ds = app.ds;
    if (!ds) return;
    els.chipLoaded.hidden = false;
    els.chipLoaded.innerHTML = '已载入 <b>' + fmtInt(ds.count) + '</b> 条记录';
    els.chipTime.hidden = false;
    els.chipPos.hidden = false;
    els.chipCorr.hidden = false;
    els.chipDrop.hidden = false;
    els.chipTimeVal.textContent = String(Math.round(app.time));
    els.chipPosVal.textContent = fmtInt(app.session.k) + '/' + fmtInt(ds.count);
    els.chipCorrVal.textContent = String(ds.stats.correctedNibbles);
    els.chipDropVal.textContent = String(ds.stats.dropped);
    els.dropBadge.textContent = String(ds.stats.dropped);
    els.dropBadge.classList.toggle('has-drops', ds.stats.dropped > 0);
    els.corrBadge.textContent = String(ds.stats.correctedPackets);
  }

  function renderChannelTabs() {
    var ds = app.ds;
    var btns = els.channelTabs.querySelectorAll('.ch-btn');
    for (var m = 0; m < CH; m++) {
      var b = btns[m];
      if (!b) continue;
      b.classList.toggle('active', m === app.channel);
      b.setAttribute('aria-selected', m === app.channel ? 'true' : 'false');
      var pageEl = b.querySelector('[data-role=page]');
      var badgeEl = b.querySelector('[data-role=badge]');
      badgeEl.textContent = fmtInt(ds.stats.channelCounts[m] || 0);
      var chState = app.session.state.channels[m];
      var cur = chState.currentPage;
      pageEl.textContent = cur == null ? '无页' : 'P' + E.formatPageHex(cur);
      b.classList.toggle('ch-empty', (ds.stats.channelCounts[m] || 0) === 0);
    }
  }

  function renderPageSelect() {
    var sel = els.pageSelect;
    var m = app.channel;
    var pinned = app.viewPages[m];
    var view = currentView();
    var ids = E.listPages(app.session.state, m);

    // 签名不变（播放中多数帧）则跳过重build，避免每帧重建选项
    var sig = m + '|' + (pinned == null ? 'auto' : pinned) + '|' + view.id + '|' + ids.join(',');
    if (app._pageSelSig === sig) return;
    app._pageSelSig = sig;

    sel.innerHTML = '';
    var autoOpt = document.createElement('option');
    autoOpt.value = 'auto';
    autoOpt.textContent = '跟随当前页' + (view.id != null ? '（P' + E.formatPageHex(view.id) + ' / ' + view.id + '）' : '（暂无页）');
    sel.appendChild(autoOpt);

    ids.forEach(function (id) {
      var o = document.createElement('option');
      o.value = String(id);
      var isCurrent = app.session.state.channels[m].currentPage === id;
      o.textContent = '页 P' + E.formatPageHex(id) + '（十进制 ' + id + '）' + (isCurrent ? ' · 当前' : '');
      sel.appendChild(o);
    });
    if (pinned != null && ids.indexOf(pinned) < 0) {
      var o2 = document.createElement('option');
      o2.value = String(pinned);
      o2.textContent = '页 P' + E.formatPageHex(pinned) + '（十进制 ' + pinned + '）· 未写入';
      sel.appendChild(o2);
    }
    sel.value = pinned == null ? 'auto' : String(pinned);

    els.pageMeta.textContent = '频道 ' + m + ' · 显示页 ' +
      (view.id == null ? '—（该频道此刻无页）' : 'P' + E.formatPageHex(view.id) + ' / ' + view.id) +
      (pinned != null ? ' · 固定选择' : ' · 跟随');
  }

  function renderGrid() {
    var view = currentView();
    var selIdx = app.selected ? app.selected.r * COLS + app.selected.c : -1;
    for (var i = 0; i < CELL_COUNT; i++) {
      var b = cellEls[i];
      var code = view.chars[i] & 0xff;
      var pkt = view.pkts[i] | 0;
      var isSel = i === selIdx;
      // 签名不变则跳过该格所有 DOM 写入（播放/拖看高频渲染的关键优化）
      var sig = code + ':' + pkt + ':' + (pkt < 0 ? 1 : 0) + ':' + (isSel ? 1 : 0);
      if (b._sig === sig) continue;
      b._sig = sig;
      var ch = code >= 32 && code <= 126 ? String.fromCharCode(code) : ' ';
      if (b._ch !== ch) { b.textContent = ch; b._ch = ch; }
      var pktStr = pkt >= 0 ? String(pkt) : '';
      if (b.dataset.pkt !== pktStr) b.dataset.pkt = pktStr;
      b.classList.toggle('selected', isSel);
      b.classList.toggle('dim-empty', pkt < 0);
      var r = (i / COLS) | 0, c = i % COLS;
      b.setAttribute('aria-label', '第' + r + '行第' + c + '列，字符 ' + (ch === ' ' ? '空格' : ch) +
        '，最后写入包号 ' + (pkt >= 0 ? '#' + pkt : '空'));
    }
    var title = '频道 ' + app.channel + ' · 页 ' +
      (view.id == null ? '—' : 'P' + E.formatPageHex(view.id) + '（' + view.id + '）');
    els.screenTitle.firstChild.nodeValue = title + ' ';
    els.screenTag.textContent = app.viewPages[app.channel] == null ? '跟随当前页' : '固定页号';
  }

  function selectCell(r, c, focusEl) {
    app.selected = { r: r, c: c };
    renderGrid();
    renderInspector();
    if (focusEl) cellEls[r * COLS + c].focus();
  }

  function renderInspector() {
    var sel = app.selected;
    if (!sel) return;
    var view = currentView();
    var info = E.cellInfo(view, sel.r, sel.c);
    els.insIcon.textContent = info.ch === ' ' ? '␠' : info.ch;
    els.locatePktBtn.hidden = info.pkt == null;
    if (info.pkt == null) {
      els.insText.innerHTML =
        '第 <b>' + sel.r + '</b> 行 · 第 <b>' + sel.c + '</b> 列　字符 <b>' +
        (info.ch === ' ' ? '空格 U+0020' : info.ch + ' U+' + info.code.toString(16).toUpperCase().padStart(4, '0')) +
        '</b>　最后写入包号：<span class="pkt-empty">空</span>' +
        '（空页或清页之后尚无通过奇校验的写入）';
    } else {
      var ev = app.ds.events[info.pkt];
      var meta = ev ? ('ms=' + ev.ms + ' · 频道 ' + ev.m + (ev.row != null ? ' · 行 ' + ev.row : '')) : '';
      els.insText.innerHTML =
        '第 <b>' + sel.r + '</b> 行 · 第 <b>' + sel.c + '</b> 列　字符 <b>' +
        (info.ch === ' ' ? '空格 U+0020' : info.ch + ' U+' + info.code.toString(16).toUpperCase().padStart(4, '0')) +
        '</b>　最后写入包号：<span class="pkt">#' + info.pkt + '</span>' +
        '（' + meta + '）';
      els.locatePktBtn.dataset.pkt = String(info.pkt);
    }
  }

  // ---------------- 时间控制 ----------------
  function syncTimeControls() {
    var ds = app.ds;
    if (!ds) return;
    var tMin = ds.uniqueMs[0], tMax = ds.uniqueMs[ds.uniqueMs.length - 1];
    els.timeSlider.min = String(tMin);
    els.timeSlider.max = String(tMax);
    els.timeSlider.value = String(Math.round(app.time));
    els.timeInput.min = String(tMin);
    els.timeInput.max = String(tMax);
    if (document.activeElement !== els.timeInput) els.timeInput.value = String(Math.round(app.time));
    var pct = tMax > tMin ? ((app.time - tMin) / (tMax - tMin)) * 100 : 100;
    els.timeSlider.style.setProperty('--fill', pct.toFixed(2) + '%');
    els.playBtn.textContent = app.playing ? '⏸' : '▶';
    els.playBtn.setAttribute('aria-label', app.playing ? '暂停' : '播放');
  }

  function seekTime(t, immediate) {
    var ds = app.ds;
    if (!ds) return;
    t = Number(t);
    if (!Number.isFinite(t)) t = app.time;
    var tMin = ds.uniqueMs[0], tMax = ds.uniqueMs[ds.uniqueMs.length - 1];
    t = Math.max(tMin, Math.min(tMax, t));
    app.time = t;
    app.session.seekTime(t);
    renderStatus();
    renderChannelTabs();
    renderPageSelect();
    renderGrid();
    renderInspector();
    syncTimeControls();
    if (immediate !== false) { /* 同步路径已渲染 */ }
  }

  function scheduleSliderSeek() {
    if (app.seekRaf) cancelAnimationFrame(app.seekRaf);
    app.seekRaf = requestAnimationFrame(function () {
      app.seekRaf = 0;
      seekTime(Number(els.timeSlider.value));
    });
  }

  function togglePlay() {
    if (!app.ds) { showBanner('请先导入 venue-pages.json。', 'warn'); return; }
    if (app.playing) { stopPlay(); return; }
    // 已在末尾再按播放 -> 从头开始
    var tMax = app.ds.uniqueMs[app.ds.uniqueMs.length - 1];
    if (app.time >= tMax) seekTime(app.ds.uniqueMs[0]);
    app.playing = true;
    app.lastTs = performance.now();
    els.playBtn.textContent = '⏸';
    els.playBtn.setAttribute('aria-label', '暂停');
    app.rafId = requestAnimationFrame(playTick);
  }

  function stopPlay() {
    app.playing = false;
    if (app.rafId) cancelAnimationFrame(app.rafId);
    app.rafId = 0;
    if (els.playBtn) { els.playBtn.textContent = '▶'; els.playBtn.setAttribute('aria-label', '播放'); }
  }

  function playTick(ts) {
    if (!app.playing) return;
    var dt = ts - app.lastTs;
    app.lastTs = ts;
    // 限制单帧步长，避免后台切回时大跳
    dt = Math.min(dt, 100);
    var tMax = app.ds.uniqueMs[app.ds.uniqueMs.length - 1];
    var t = app.time + dt * app.speed;
    if (t >= tMax) {
      seekTime(tMax);
      stopPlay();
      return;
    }
    app.time = t;
    app.session.seekTime(t);
    // 播放时只刷新受时间影响的部分（网格 diff 成本低）
    renderStatus();
    renderChannelTabs();
    renderPageSelect();
    renderGrid();
    renderInspector();
    syncTimeControls();
    app.rafId = requestAnimationFrame(playTick);
  }

  function stepTime(dir) {
    var ds = app.ds;
    if (!ds) return;
    var u = ds.uniqueMs;
    var idx = 0;
    for (var i = 0; i < u.length; i++) if (u[i] <= app.time) idx = i;
    var next = idx + dir;
    next = Math.max(0, Math.min(u.length - 1, next));
    seekTime(u[next]);
  }

  // ---------------- 频道 / 页选择 ----------------
  function setChannel(m) {
    if (m < 0 || m >= CH) return;
    app.channel = m;
    renderAll();
  }

  function parsePageInput(raw) {
    var s = String(raw || '').trim();
    if (!s) return null;
    var v;
    if (/^0x[0-9a-fA-F]+$/.test(s)) v = parseInt(s, 16);
    else if (/^[0-9]+$/.test(s)) v = parseInt(s, 10);
    else if (/^[0-9a-fA-F]{1,2}$/.test(s)) v = parseInt(s, 16); // 如 41 -> P41
    else return NaN;
    return (Number.isInteger(v) && v >= 0 && v <= 255) ? v : NaN;
  }

  function goPageInput() {
    var v = parsePageInput(els.pageInput.value);
    if (Number.isNaN(v)) { toast('页号需为 0–255 的十进制数，或 0x41 形式'); return; }
    app.viewPages[app.channel] = v;
    els.pageInput.value = '';
    renderPageSelect();
    renderGrid();
    renderInspector();
    toast('频道 ' + app.channel + ' 固定查看页 P' + E.formatPageHex(v) + '（' + v + '）');
  }

  // ---------------- 丢包 / 纠错列表 ----------------
  function buildDropFilterOptions() {
    var sel = els.dropFilter;
    sel.innerHTML = '<option value="">全部原因</option>';
    var counts = {};
    E.allDrops(app.ds).forEach(function (d) { counts[d.reason] = (counts[d.reason] || 0) + 1; });
    Object.keys(counts).sort().forEach(function (code) {
      var o = document.createElement('option');
      o.value = code;
      o.textContent = (E.DROP_REASONS[code] || code) + '（' + counts[code] + '）';
      sel.appendChild(o);
    });
  }

  function filteredDrops() {
    var q = app.dropPktQuery.trim();
    return E.allDrops(app.ds).filter(function (d) {
      if (app.dropFilter && d.reason !== app.dropFilter) return false;
      if (q && String(d.pkt) !== q) return false;
      return true;
    });
  }

  function renderDropList() {
    var list = els.dropList;
    var drops = filteredDrops();
    var shown = drops.slice(0, app.dropLimit);
    list.innerHTML = '';
    if (!drops.length) {
      list.innerHTML = '<div class="empty-note"><span class="big">✓</span>没有符合条件的丢包。<br>地址不可纠正、频道/行号越界、hex 结构错误等会列在这里。</div>';
    } else {
      var frag = document.createDocumentFragment();
      shown.forEach(function (d) {
        var row = document.createElement('button');
        row.type = 'button';
        row.className = 'drop-row';
        row.dataset.pkt = d.pkt;
        row.innerHTML =
          '<div class="drop-top">' +
          '<span class="drop-pkt">#' + d.pkt + '</span>' +
          '<span class="drop-ms">t=' + d.ms + 'ms</span>' +
          '<span class="drop-ch">m=' + (d.m == null ? '?' : d.m) + '</span>' +
          '<span class="drop-reason-chip">' + escapeHtml(d.label) + '</span>' +
          '</div>' +
          (d.detail ? '<div class="drop-detail">' + escapeHtml(formatDetail(d.detail)) + '</div>' : '') +
          '<div class="drop-locate">点击定位到该包时刻 →</div>';
        row.addEventListener('click', function () { locatePacket(d.pkt); });
        frag.appendChild(row);
      });
      list.appendChild(frag);
    }
    els.dropFoot.textContent = drops.length > shown.length
      ? '共 ' + fmtInt(drops.length) + ' 条，当前显示前 ' + shown.length + ' 条'
      : (drops.length ? '共 ' + fmtInt(drops.length) + ' 条丢包' : '');
    var more = document.getElementById('dropMore');
    if (drops.length > shown.length) {
      if (!more) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn btn-small load-more';
        b.id = 'dropMore';
        b.textContent = '显示更多';
        b.addEventListener('click', function () { app.dropLimit += 300; renderDropList(); });
        els.dropFoot.appendChild(b);
      }
    } else if (more) { more.remove(); }
  }

  function renderCorrList() {
    var list = els.corrList;
    var corr = app.ds.corrected;
    var shown = corr.slice(0, app.corrLimit);
    list.innerHTML = '';
    if (!corr.length) {
      list.innerHTML = '<div class="empty-note"><span class="big">≈</span>本数据集没有触发单比特纠错的地址包。</div>';
    } else {
      var frag = document.createDocumentFragment();
      shown.forEach(function (c) {
        var row = document.createElement('button');
        row.type = 'button';
        row.className = 'corr-row';
        row.dataset.pkt = c.pkt;
        var detail = c.items.map(function (it) {
          return it.where + '/' + it.part + ' 码字 ' + it.word + ' → 半字节 ' + it.nibble +
            '（码表 ' + it.tableValue + '）';
        }).join('；');
        row.innerHTML =
          '<div class="drop-top"><span class="drop-pkt">#' + c.pkt + '</span>' +
          '<span class="drop-ms">t=' + c.ms + 'ms</span><span class="drop-ch">m=' + c.m + '</span>' +
          '<span class="drop-reason-chip">单比特纠正</span></div>' +
          '<div class="corr-detail">' + escapeHtml(detail) + '</div>' +
          '<div class="drop-locate">点击定位到该包时刻 →</div>';
        row.addEventListener('click', function () { locatePacket(c.pkt); });
        frag.appendChild(row);
      });
      list.appendChild(frag);
    }
    els.corrFoot.textContent = corr.length > shown.length
      ? '共 ' + corr.length + ' 包，显示前 ' + shown.length + ' 包'
      : (corr.length ? '共 ' + corr.length + ' 个包发生地址单比特纠正' : '');
    var more = document.getElementById('corrMore');
    if (corr.length > shown.length) {
      if (!more) {
        var b = document.createElement('button');
        b.type = 'button'; b.className = 'btn btn-small load-more'; b.id = 'corrMore';
        b.textContent = '显示更多';
        b.addEventListener('click', function () { app.corrLimit += 300; renderCorrList(); });
        els.corrFoot.appendChild(b);
      }
    } else if (more) { more.remove(); }
  }

  function formatDetail(d) {
    try { return JSON.stringify(d); } catch (e) { return String(d); }
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function locatePacket(pkt) {
    var ev = app.ds.events[pkt];
    if (!ev) return;
    stopPlay();
    if (Number.isInteger(ev.m) && ev.m >= 0 && ev.m < CH) app.channel = ev.m;
    app.viewPages[app.channel] = null; // 定位时跟随该频道当时的页
    seekTime(ev.ms == null ? 0 : ev.ms);
    toast('已定位到包 #' + pkt + '（t=' + ev.ms + 'ms，频道 ' + (ev.m == null ? '?' : ev.m) + '）');
  }

  // ---------------- 统计面板 ----------------
  function renderStats() {
    var ds = app.ds;
    var st = ds.stats;
    var tMin = ds.uniqueMs[0], tMax = ds.uniqueMs[ds.uniqueMs.length - 1];
    var cards = [
      { k: '记录总数（包号 0 起）', v: fmtInt(st.total), cls: '' },
      { k: '时间跨度', v: fmtInt(tMin) + '–' + fmtInt(tMax), cls: 'cyan' },
      { k: '成功演算包', v: fmtInt(st.applied), cls: 'ok' },
      { k: '丢弃包', v: fmtInt(st.dropped), cls: st.dropped ? 'warn' : '' },
      { k: '单比特纠正（码字/包）', v: st.correctedNibbles + ' / ' + st.correctedPackets, cls: 'accent' },
      { k: '奇校验失败跳过字节', v: fmtInt(st.parityFailedBytes), cls: st.parityFailedBytes ? 'warn' : '' },
      { k: '通过校验写入字节', v: fmtInt(st.acceptedBytes), cls: 'ok' },
      { k: '码表项 / 网格', v: ds.codebook.length + ' / 24×40', cls: '' }
    ];
    els.statsGrid.innerHTML = cards.map(function (c) {
      return '<div class="stat-card ' + c.cls + '"><div class="k">' + c.k + '</div><div class="v">' + c.v + '</div></div>';
    }).join('');

    var counts = {};
    E.allDrops(ds).forEach(function (d) { counts[d.reason] = (counts[d.reason] || 0) + 1; });
    var codes = Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a]; });
    els.reasonTable.innerHTML = codes.length
      ? codes.map(function (code) {
        return '<tr><td>' + escapeHtml(E.DROP_REASONS[code] || code) +
          '<br><code>' + code + '</code></td><td>' + counts[code] + '</td></tr>';
      }).join('')
      : '<tr><td style="color:var(--text-faint)">无丢包</td><td>0</td></tr>';
  }

  // ---------------- 下载 / 复制 ----------------
  function currentPageText() {
    var view = currentView();
    return { text: E.pageToText(view.chars), view: view };
  }

  function downloadCurrentPage() {
    if (!app.ds) { showBanner('请先导入 venue-pages.json。', 'warn'); return null; }
    var got = currentPageText();
    var view = got.view;
    var idLabel = view.id == null ? 'none' : E.formatPageHex(view.id);
    var filename = 'venue-m' + app.channel + '-p' + idLabel + '-t' + Math.round(app.time) + '.txt';
    var blob = new Blob([got.text], { type: 'text/plain;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
    toast('已下载 ' + filename);
    return { filename: filename, text: got.text };
  }

  function copyCurrentPage() {
    if (!app.ds) { showBanner('请先导入 venue-pages.json。', 'warn'); return; }
    var text = currentPageText().text;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { toast('本页 24×40 字符已复制'); },
        function () { fallbackCopy(text); });
    } else fallbackCopy(text);
  }
  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); toast('本页字符已复制'); }
    catch (e) { toast('复制失败，请用下载'); }
    ta.remove();
  }

  // ---------------- 标签页 ----------------
  function switchPane(name) {
    document.querySelectorAll('.tab-btn').forEach(function (b) {
      var on = b.dataset.pane === name;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    ['drops', 'corr', 'stats'].forEach(function (p) {
      $('pane-' + p).hidden = (p !== name);
    });
  }

  // ---------------- 拖拽导入 ----------------
  function initDragDrop() {
    var depth = 0;
    window.addEventListener('dragenter', function (e) {
      e.preventDefault(); depth++;
      if (e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types, 'Files') >= 0) {
        document.body.classList.add('dragging');
      }
    });
    window.addEventListener('dragover', function (e) { e.preventDefault(); });
    window.addEventListener('dragleave', function (e) {
      e.preventDefault(); depth = Math.max(0, depth - 1);
      if (depth === 0) document.body.classList.remove('dragging');
    });
    window.addEventListener('drop', function (e) {
      e.preventDefault(); depth = 0;
      document.body.classList.remove('dragging');
      var file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) loadFile(file);
    });
  }

  // ---------------- 事件绑定与初始化 ----------------
  function cacheEls() {
    ['fileInput', 'loadBtn', 'downloadBtn', 'banner', 'bannerText', 'bannerClose',
     'channelTabs', 'pageSelect', 'pageInput', 'pageGoBtn', 'pageFollowBtn', 'pageMeta',
     'firstBtn', 'prevBtn', 'playBtn', 'nextBtn', 'lastBtn', 'timeSlider', 'timeInput',
     'speedSelect', 'chipLoaded', 'chipTime', 'chipTimeVal', 'chipPos', 'chipPosVal',
     'chipCorr', 'chipCorrVal', 'chipDrop', 'chipDropVal',
     'grid', 'screenTitle', 'screenTag', 'gridScroll',
     'inspector', 'insIcon', 'insText', 'locatePktBtn', 'copyBtn',
     'dropBadge', 'corrBadge', 'dropFilter', 'dropPktFilter', 'dropList', 'dropFoot',
     'corrList', 'corrFoot', 'statsGrid', 'reasonTable',
     'toast', 'sourceName', 'dropOverlay'].forEach(function (id) { els[id] = $(id); });
  }

  function bindEvents() {
    els.loadBtn.addEventListener('click', function () { els.fileInput.click(); });
    els.fileInput.addEventListener('change', function () { loadFile(els.fileInput.files[0]); });
    els.bannerClose.addEventListener('click', hideBanner);
    els.downloadBtn.addEventListener('click', downloadCurrentPage);
    els.copyBtn.addEventListener('click', copyCurrentPage);

    els.playBtn.addEventListener('click', togglePlay);
    els.firstBtn.addEventListener('click', function () { stopPlay(); stepTime(-Infinity); });
    els.lastBtn.addEventListener('click', function () {
      stopPlay();
      var tMax = app.ds.uniqueMs[app.ds.uniqueMs.length - 1];
      seekTime(tMax);
    });
    els.prevBtn.addEventListener('click', function () { stopPlay(); stepTime(-1); });
    els.nextBtn.addEventListener('click', function () { stopPlay(); stepTime(1); });
    els.speedSelect.addEventListener('change', function () { app.speed = Number(els.speedSelect.value) || 1; });

    els.timeSlider.addEventListener('input', scheduleSliderSeek);
    els.timeInput.addEventListener('change', function () {
      stopPlay();
      seekTime(Number(els.timeInput.value));
    });
    els.timeInput.addEventListener('keydown', function (e) { if (e.key === 'Enter') { els.timeInput.blur(); } });

    els.pageSelect.addEventListener('change', function () {
      if (els.pageSelect.value === 'auto') app.viewPages[app.channel] = null;
      else app.viewPages[app.channel] = Number(els.pageSelect.value);
      renderPageSelect(); renderGrid(); renderInspector();
    });
    els.pageGoBtn.addEventListener('click', goPageInput);
    els.pageInput.addEventListener('keydown', function (e) { if (e.key === 'Enter') goPageInput(); });
    els.pageFollowBtn.addEventListener('click', function () {
      app.viewPages[app.channel] = null;
      renderPageSelect(); renderGrid(); renderInspector();
      toast('频道 ' + app.channel + ' 恢复跟随当前页');
    });

    els.locatePktBtn.addEventListener('click', function () {
      var p = Number(els.locatePktBtn.dataset.pkt);
      if (Number.isInteger(p)) locatePacket(p);
    });

    document.querySelectorAll('.tab-btn').forEach(function (b) {
      b.addEventListener('click', function () { switchPane(b.dataset.pane); });
    });
    els.dropFilter.addEventListener('change', function () {
      app.dropFilter = els.dropFilter.value; app.dropLimit = 200; renderDropList();
    });
    els.dropPktFilter.addEventListener('input', function () {
      app.dropPktQuery = els.dropPktFilter.value; app.dropLimit = 200; renderDropList();
    });

    document.addEventListener('keydown', function (e) {
      var tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      if (e.code === 'Space' && tag !== 'BUTTON') { e.preventDefault(); togglePlay(); }
    });
  }

  function init() {
    cacheEls();
    buildGrid();
    buildChannelTabs();
    bindEvents();
    initDragDrop();
    renderGrid(); // 空网格
    renderInspectorPlaceholder();
    switchPane('drops');
    autoLoadSample();

    // 供自动化核查 / 评测脚本使用的稳定 API
    window.VenueReelApp = {
      engine: E,
      loadData: function (data, name) { return loadData(data, name || 'api-data'); },
      loadJsonText: function (text, name) { return loadData(JSON.parse(text), name || 'api-text.json'); },
      seekTime: function (t) { stopPlay(); seekTime(t); return this.getSnapshot(); },
      setChannel: setChannel,
      selectPage: function (id) {
        app.viewPages[app.channel] = (id == null) ? null : Number(id);
        renderAll();
        return this.getSnapshot();
      },
      setPageForChannel: function (m, id) {
        app.channel = m;
        app.viewPages[m] = (id == null) ? null : Number(id);
        renderAll();
        return this.getSnapshot();
      },
      clickCell: function (r, c) { selectCell(r, c); return this.getCellInspector(); },
      play: togglePlay,
      pause: stopPlay,
      downloadCurrentPage: downloadCurrentPage,
      locatePacket: locatePacket,
      getTime: function () { return app.time; },
      getChannel: function () { return app.channel; },
      getDataset: function () { return app.ds; },
      getDrops: function () { return app.ds ? E.allDrops(app.ds) : []; },
      getCorrections: function () { return app.ds ? app.ds.corrected : []; },
      getStats: function () { return app.ds ? app.ds.stats : null; },
      getCellInspector: function () {
        if (!app.selected) return null;
        var v = currentView();
        return E.cellInfo(v, app.selected.r, app.selected.c);
      },
      getSnapshot: function () {
        if (!app.ds) return { loaded: false };
        var view = currentView();
        var rows = [], lastPkt = [];
        for (var r = 0; r < ROWS; r++) {
          var s = '', pr = [];
          for (var c = 0; c < COLS; c++) {
            var idx = r * COLS + c;
            s += String.fromCharCode(view.chars[idx] & 0xff);
            var p = view.pkts[idx] | 0;
            pr.push(p >= 0 ? p : null);
          }
          rows.push(s); lastPkt.push(pr);
        }
        return {
          loaded: true,
          sourceName: app.sourceName,
          time: app.time,
          k: app.session.k,
          total: app.ds.count,
          channel: app.channel,
          viewPagePinned: app.viewPages[app.channel],
          currentPage: view.id,
          rows: rows,
          lastPkt: lastPkt,
          stats: app.ds.stats,
          drops: E.allDrops(app.ds),
          corrections: app.ds.corrected
        };
      }
    };
  }

  function renderInspectorPlaceholder() {
    els.insText.innerHTML = '点击左侧任意格子，查询它<b>最后写入的包号</b>；坏字节未通过奇校验时不会覆盖旧字。';
    els.insIcon.textContent = '?';
    els.locatePktBtn.hidden = true;
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
