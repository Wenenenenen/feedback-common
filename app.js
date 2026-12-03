/*
 * 接力占区判分台 —— 页面交互与渲染（依赖 scoring.js 的全局 RelayHoldZones）
 */
(function () {
  'use strict';
  var S = window.RelayHoldZones;
  if (!S) { document.body.innerHTML = '<p style="padding:24px">scoring.js 未加载。</p>'; return; }

  var $ = function (id) { return document.getElementById(id); };
  var el = {
    dataName: $('dataName'), statZones: $('statZones'), statSegs: $('statSegs'),
    statTeams: $('statTeams'), statMs: $('statMs'), statRange: $('statRange'),
    msgBar: $('msgBar'), importBtn: $('importBtn'), fileInput: $('fileInput'),
    caseSel: $('caseSel'), exportResult: $('exportResult'), themeBtn: $('themeBtn'),
    jsonEdit: $('jsonEdit'), applyJson: $('applyJson'), fillCurrent: $('fillCurrent'),
    toStart: $('toStart'), prevMarker: $('prevMarker'), playBtn: $('playBtn'),
    nextMarker: $('nextMarker'), toEnd: $('toEnd'),
    timeRange: $('timeRange'), timeInput: $('timeInput'), timeExact: $('timeExact'),
    timeBig: $('timeBig'), markerInfo: $('markerInfo'),
    cv: $('cv'), mapWrap: $('mapWrap'), mapTip: $('mapTip'), mapLegend: $('mapLegend'),
    scoreBoard: $('scoreBoard'), zoneList: $('zoneList'),
    runZoneFilter: $('runZoneFilter'), runTeamFilter: $('runTeamFilter'), runSearch: $('runSearch'),
    runBody: $('runBody'), runCount: $('runCount'), runPageInfo: $('runPageInfo'),
    runPrev: $('runPrev'), runNext: $('runNext'),
    segZoneFilter: $('segZoneFilter'), segTeamFilter: $('segTeamFilter'), segSearch: $('segSearch'),
    segBody: $('segBody'), segCount: $('segCount'), segPageInfo: $('segPageInfo'),
    segPrev: $('segPrev'), segNext: $('segNext'),
    dropOverlay: $('dropOverlay')
  };

  // -------------------------------------------------------------------------
  // 颜色（dataviz 校验色板；颜色词映射到同名槽位，其余按队伍首次出现固定分配）
  // -------------------------------------------------------------------------
  var TEAM_PAL = {
    light: ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647',
            '#0ea5e9', '#7c3aed', '#b54708', '#0f766e', '#db2777', '#65a30d', '#0369a1', '#9333ea'],
    dark:  ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263',
            '#38bdf8', '#a78bfa', '#f59e0b', '#2dd4bf', '#f472b6', '#84cc16', '#38bdf8', '#c4b5fd']
  };
  var COLOR_WORD_SLOT = [
    [['红', '赤', 'red'], 7], [['蓝', 'blue'], 0], [['橙', 'orange'], 1],
    [['青', 'aqua', 'teal', 'cyan'], 2], [['绿', 'green'], 5], [['黄', 'yellow'], 3],
    [['粉', 'magenta', 'pink'], 4], [['紫', 'violet', 'purple'], 6]
  ];
  var teamSlot = {};   // team -> palette slot（loadData 时按队伍名单统一分配）
  var teamColorCache = {};

  function theme() { return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light'; }

  // 颜色词队伍（红/蓝/…）固定映射到校验色板同名槽位；其余队伍按名单顺序
  // 领取尚未占用的槽位，保证同一队伍颜色稳定且不与颜色词队伍撞色。
  function assignTeamSlots(teams) {
    teamSlot = {};
    var used = {};
    teams.forEach(function (team) {
      var lower = String(team).toLowerCase();
      var mapped = null;
      for (var i = 0; i < COLOR_WORD_SLOT.length; i++) {
        var words = COLOR_WORD_SLOT[i][0], s = COLOR_WORD_SLOT[i][1];
        for (var w = 0; w < words.length; w++) {
          if (String(team).indexOf(words[w]) >= 0 || lower.indexOf(words[w].toLowerCase()) >= 0) { mapped = s; break; }
        }
        if (mapped != null) break;
      }
      if (mapped != null && !used[mapped]) { teamSlot[team] = mapped; used[mapped] = true; }
    });
    var next = 0;
    teams.forEach(function (team) {
      if (teamSlot[team] != null) return;
      while (used[next]) next++;
      teamSlot[team] = next; used[next] = true;
    });
    teamColorCache = {};
  }

  function teamColor(team) {
    var th = theme();
    if (teamColorCache[team] && teamColorCache[team][th]) return teamColorCache[team][th];
    var slot = teamSlot[team] == null ? 0 : teamSlot[team];
    var pal = TEAM_PAL[th];
    var c = pal[slot % pal.length];
    teamColorCache[team] = teamColorCache[team] || {};
    teamColorCache[team][th] = c;
    return c;
  }

  function zoneColors() {
    var raw = getComputedStyle(document.documentElement).getPropertyValue('--zone-palette') || '';
    return raw.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
  }
  function zoneColor(z) { var cs = zoneColors(); return cs[z.index % cs.length] || '#257de0'; }

  function cssVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }

  // -------------------------------------------------------------------------
  // 内置场景（与 test/run-tests.js 的验收点一致，便于页面内核对）
  // -------------------------------------------------------------------------
  var SAMPLE = {
    zones: [{ id: '门厅', bounds: [0, 0, 4, 4], hold: 2, rate: 3 }],
    segments: [
      { runner: '甲', team: '红', start: 0, end: 4, from: [-1, 1], to: [3, 1] },
      { runner: '乙', team: '蓝', start: 3, end: 6, from: [2, 2], to: [5, 2] }
    ]
  };
  var BUILTIN = {
    sample: function () { return JSON.parse(JSON.stringify(SAMPLE)); },
    ap2: function () {
      return { zones: [{ id: '精确区', bounds: [0, 0, 1, 4], hold: 1, rate: 3 }],
        segments: [{ runner: '甲', team: '红', start: 0, end: 4, from: [-1, 1], to: [2, 1] }] };
    },
    ap3: function () {
      return { zones: [
        { id: '边', bounds: [1, 0, 4, 4], hold: 1, rate: 2 },
        { id: '左沿', bounds: [0, 0, 4, 4], hold: 1, rate: 2 } ],
        segments: [
          { runner: '丁', team: 'A', start: 0, end: 2, from: [-2, 1], to: [-0.5, 1] },
          { runner: '丁', team: 'A', start: 2, end: 4, from: [4.5, 1], to: [6, 1] },
          { runner: '丁', team: 'A', start: 7, end: 10, from: [4, 0.5], to: [4, 3.5] },
          { runner: '戊', team: 'B', start: 7, end: 10, from: [0, 0.5], to: [0, 3.5] } ] };
    },
    ap4: function () {
      return { zones: [{ id: '争夺区', bounds: [0, 0, 10, 10], hold: 3, rate: 1 }],
        segments: [
          { runner: 'A1', team: 'A', start: 0, end: 2, from: [1, 1], to: [1, 1] },
          { runner: 'A2', team: 'A', start: 2, end: 8, from: [2, 2], to: [2, 2] },
          { runner: 'B1', team: 'B', start: 4, end: 5, from: [3, 3], to: [3, 3] } ] };
    },
    ap5: function () {
      return { zones: [
        { id: 'Z1', bounds: [0, 0, 10, 10], hold: 2, rate: 5 },
        { id: 'Z2', bounds: [1, 1, 9, 9], hold: 1, rate: 3 } ],
        segments: [
          { runner: 'A1', team: 'A', start: 0, end: 2, from: [5, 5], to: [5, 5] },
          { runner: 'A1', team: 'A', start: 2, end: 3, from: [20, 20], to: [20, 20] } ] };
    },
    handoff: function () {
      return { zones: [{ id: '边线区', bounds: [0, 0, 10, 10], hold: 2, rate: 2 }],
        segments: [
          { runner: '甲', team: '红', start: 0, end: 3, from: [1, 5], to: [5, 5] },
          { runner: '乙', team: '红', start: 3, end: 7, from: [5, 5], to: [9, 5] } ] };
    },
    big: function () {
      var zones = [];
      for (var i = 0; i < 32; i++) {
        var col = i % 8, row = Math.floor(i / 8);
        zones.push({ id: 'Z' + i, bounds: [col * 20, row * 20, col * 20 + 8, row * 20 + 8], hold: 2, rate: 3 });
      }
      zones[0] = { id: 'Z0', bounds: [0, 0, 8, 8], hold: 3, rate: 1 };
      zones[31] = { id: 'TAILZ', bounds: [0, 0, 1, 4], hold: 1, rate: 3 };
      var segments = [];
      for (var k = 0; k < 59996; k++) {
        var t0 = k * 10;
        segments.push({ runner: 'F' + (k % 300), team: 'T' + (k % 6), start: t0, end: t0 + 5,
          from: [-200 + (k % 40), -160 + (k % 20)], to: [-180 + (k % 40), -150 + (k % 20)] });
      }
      var TAIL = 600000;
      segments.push({ runner: '尾甲', team: '红', start: TAIL, end: TAIL + 4, from: [-1, 1], to: [2, 1] });
      segments.push({ runner: '尾A1', team: 'A', start: TAIL + 10, end: TAIL + 12, from: [1, 1], to: [1, 1] });
      segments.push({ runner: '尾A2', team: 'A', start: TAIL + 12, end: TAIL + 18, from: [2, 2], to: [2, 2] });
      segments.push({ runner: '尾B1', team: 'B', start: TAIL + 14, end: TAIL + 15, from: [3, 3], to: [3, 3] });
      return { zones: zones, segments: segments };
    }
  };

  // -------------------------------------------------------------------------
  // 应用状态
  // -------------------------------------------------------------------------
  var app = {
    result: null,
    q: null,
    T: S.R(0),
    name: '',
    playing: false,
    raf: 0,
    lastTs: 0,
    playRate: 4,          // 每秒推进的时间单位
    view: null,           // 画布坐标变换
    activeDots: [],
    cardRefs: [],
    runPage: 0, segPage: 0,
    runFiltered: [], segFiltered: []
  };
  window.__relayApp = {
    ready: false,
    loadData: function (data, name) { return loadData(data, name || '外部数据'); },
    setTime: function (t) { setTime(t); return snapshot(); },
    seekTo: function (t) { setTime(t); return snapshot(); },
    getResult: function () { return app.result; },
    getQuery: function () { return app.q; },
    getSnapshot: function () { return snapshot(); },
    exportJSON: function () { return S.serializeResult(app.result); },
    scenarios: BUILTIN
  };
  // 供无头检查使用的 JSON 安全快照（BigInt 分数转分数字符串）
  function snapshot() {
    if (!app.q) return null;
    return {
      t: S.ratFrac(app.T),
      teams: app.q.teams.map(function (tv) { return { team: tv.team, points: tv.text, decimal: tv.num }; }),
      zones: app.q.zones.map(function (qz) {
        return {
          zoneIndex: qz.zoneIndex, zoneId: qz.zoneId, kind: qz.kind, uniqueTeam: qz.uniqueTeam,
          presentTeams: qz.presentTeams.map(function (t) { return { team: t.team, runners: t.runners }; }),
          streak: qz.streak ? { team: qz.streak.team, acc: S.ratFrac(qz.streak.acc), hold: S.ratFrac(app.result.zones[qz.zoneIndex].hold), reached: qz.streak.reached } : null,
          scoresByTeam: Object.keys(qz.scoresByTeam).map(function (team) { return { team: team, points: S.ratFrac(qz.scoresByTeam[team]) }; }),
          zoneTotalAtT: S.ratFrac(qz.zoneTotalAtT),
          currentPiece: qz.currentPiece ? { team: qz.currentPiece.team, start: S.ratFrac(qz.currentPiece.start), end: S.ratFrac(qz.currentPiece.end), accrued: S.ratFrac(qz.currentPiece.accrued) } : null,
          finalTotal: S.ratFrac(qz.finalTotal)
        };
      })
    };
  }

  function showMessages(messages, kind) {
    if (!messages || !messages.length) { el.msgBar.className = ''; el.msgBar.innerHTML = ''; return; }
    el.msgBar.className = 'show';
    el.msgBar.innerHTML = messages.map(function (m) {
      return '<div class="msg ' + (kind || 'warn') + '"></div>';
    }).join('');
    var nodes = el.msgBar.querySelectorAll('.msg');
    messages.forEach(function (m, i) { nodes[i].textContent = m; });
  }

  // -------------------------------------------------------------------------
  // 载入数据并构建静态面板
  // -------------------------------------------------------------------------
  function loadData(data, name) {
    var result;
    try {
      result = S.computeScenario(data);
    } catch (e) {
      showMessages(['计算异常：' + (e && e.message ? e.message : e)], 'error');
      throw e;
    }
    app.result = result;
    app.name = name || '未命名数据';
    stopPlay();
    assignTeamSlots(result.teams);  // 颜色按新数据队伍名单重新分配

    el.dataName.textContent = app.name;
    el.statZones.textContent = result.source.zoneCount;
    el.statSegs.textContent = result.source.segmentCount;
    el.statTeams.textContent = result.source.teamCount;
    el.statMs.textContent = result.source.computeMs;
    el.statRange.textContent = S.ratFrac(result.tMinRat) + ' ~ ' + S.ratFrac(result.tMaxRat);
    var msgs = result.errors.slice();
    result.warnings.forEach(function (w) { msgs.push(w); });
    showMessages(msgs, result.ok ? 'warn' : 'error');
    el.jsonEdit.value = JSON.stringify(data, null, 2);

    if (!result.ok) {
      el.zoneList.innerHTML = '';
      el.scoreBoard.innerHTML = '';
      return;
    }

    buildScoreboard(result);
    buildZoneCards(result);
    buildLegend(result);
    buildFilters(result);
    buildTables();

    el.timeRange.min = String(result.tMin);
    el.timeRange.max = String(result.tMax);
    el.timeRange.step = 'any';
    setTime(result.tMinRat);
    resizeCanvas();
    drawMap();

    document.body.setAttribute('data-loaded', '1');
    window.__relayApp.ready = true;
  }

  function buildScoreboard(result) {
    el.scoreBoard.innerHTML = '';
    result.teams.forEach(function (team) {
      var tile = document.createElement('div');
      tile.className = 'team-tile';
      tile.dataset.team = team;
      tile.style.setProperty('--team-color', teamColor(team));
      tile.innerHTML =
        '<span class="t-name"><span class="dot" style="background:' + teamColor(team) + '"></span></span>' +
        '<span class="t-score" data-role="score">0</span>' +
        '<span class="t-final" data-role="final">全场最终 0</span>';
      tile.querySelector('.t-name').appendChild(document.createTextNode(team));
      el.scoreBoard.appendChild(tile);
    });
  }

  function buildLegend(result) {
    el.mapLegend.innerHTML = '';
    result.teams.forEach(function (team) {
      var item = document.createElement('span');
      item.className = 'legend-item';
      item.innerHTML = '<span class="dot" style="background:' + teamColor(team) + '"></span>';
      item.appendChild(document.createTextNode(team));
      el.mapLegend.appendChild(item);
    });
    var z = document.createElement('span');
    z.className = 'legend-item';
    z.innerHTML = '<span class="dot sq" style="background:transparent;border:2px solid var(--accent)"></span>判分区（半开）';
    el.mapLegend.appendChild(z);
  }

  function buildZoneCards(result) {
    el.zoneList.innerHTML = '';
    app.cardRefs = [];
    result.zones.forEach(function (z) {
      var card = document.createElement('article');
      card.className = 'zone-card';
      card.dataset.zoneIndex = z.index;
      card.dataset.zoneId = z.id;
      card.style.setProperty('--zone-color', zoneColor(z));
      card.innerHTML =
        '<div class="zone-head">' +
          '<span class="zone-id"></span>' +
          '<span class="zone-cfg"></span>' +
          '<span class="badge empty" data-role="badge">空区</span>' +
        '</div>' +
        '<div class="presence" data-role="presence"></div>' +
        '<div class="prog-row">' +
          '<div class="prog-bar"><div class="prog-fill" data-role="bar"></div><div class="prog-threshold"></div></div>' +
          '<div class="prog-text"><span data-role="prog"></span><span class="state-word" data-role="word"></span></div>' +
        '</div>' +
        '<div class="zone-score" data-role="zscore"></div>' +
        '<div class="zcur" data-role="zcur"></div>';
      card.querySelector('.zone-id').textContent = z.id;
      card.querySelector('.zone-cfg').textContent =
        'bounds [' + S.ratFrac(z.bounds.x0) + ',' + S.ratFrac(z.bounds.y0) + ',' +
        S.ratFrac(z.bounds.x1) + ',' + S.ratFrac(z.bounds.y1) + '] · 门槛 ' +
        S.ratFrac(z.hold) + ' · 速率 ' + S.ratFrac(z.rate);
      el.zoneList.appendChild(card);
      app.cardRefs.push({
        card: card,
        badge: card.querySelector('[data-role=badge]'),
        presence: card.querySelector('[data-role=presence]'),
        bar: card.querySelector('[data-role=bar]'),
        prog: card.querySelector('[data-role=prog]'),
        word: card.querySelector('[data-role=word]'),
        zscore: card.querySelector('[data-role=zscore]'),
        zcur: card.querySelector('[data-role=zcur]')
      });
    });
  }

  function fillSelect(sel, values, allLabel) {
    sel.innerHTML = '<option value="">' + allLabel + '</option>' +
      values.map(function (v) { return '<option value="' + escapeAttr(v) + '">' + escapeHtml(v) + '</option>'; }).join('');
  }
  function buildFilters(result) {
    var zoneIds = result.zones.map(function (z) { return z.id; });
    fillSelect(el.runZoneFilter, zoneIds, '全部区');
    fillSelect(el.segZoneFilter, zoneIds, '全部区');
    fillSelect(el.runTeamFilter, result.teams, '全部队');
    fillSelect(el.segTeamFilter, result.teams, '全部队');
    el.runSearch.value = ''; el.segSearch.value = '';
    app.runPage = 0; app.segPage = 0;
  }

  // -------------------------------------------------------------------------
  // 表格
  // -------------------------------------------------------------------------
  var PAGE_SIZE = 50;

  function buildTables() {
    applyRunFilter();
    applySegFilter();
  }

  function filteredRows(rows, zoneSel, teamSel, search) {
    var q = (search || '').trim().toLowerCase();
    return rows.filter(function (r) {
      if (zoneSel && r.zoneId !== zoneSel) return false;
      if (teamSel && r.team !== teamSel) return false;
      if (q) {
        var hay = [r.zoneId, r.team, r.runner || '', (r.runners || []).join(' ')].join(' ').toLowerCase();
        if (hay.indexOf(q) < 0) return false;
      }
      return true;
    });
  }

  function applyRunFilter() {
    var runs = [];
    app.result.zones.forEach(function (z) {
      z.scoreIntervals.forEach(function (run) {
        var runners = [];
        run.pieces.forEach(function (p) {
          var st = z.states.find(function (s) { return S.eqRat(s.t0, p.stateT0) && S.eqRat(s.t1, p.stateT1); });
          if (st) st.teams.forEach(function (tm) {
            if (tm.team === run.team) tm.runners.forEach(function (rn) { if (runners.indexOf(rn) < 0) runners.push(rn); });
          });
        });
        runs.push({ zoneId: z.id, team: run.team, start: run.start, end: run.end, duration: run.duration, points: run.points, runners: runners });
      });
    });
    app.runFiltered = filteredRows(runs, el.runZoneFilter.value, el.runTeamFilter.value, el.runSearch.value)
      .sort(function (a, b) {
        var c = S.cmpRat(a.start, b.start);
        if (c !== 0) return c;
        return a.zoneId < b.zoneId ? -1 : (a.zoneId > b.zoneId ? 1 : 0);
      });
    app.runPage = 0;
    renderRunPage();
  }

  function applySegFilter() {
    app.segFiltered = filteredRows(app.result.segmentRows, el.segZoneFilter.value, el.segTeamFilter.value, el.segSearch.value)
      .slice().sort(function (a, b) {
        var c = S.cmpRat(a.start, b.start);
        if (c !== 0) return c;
        if (a.zoneIndex !== b.zoneIndex) return a.zoneIndex - b.zoneIndex;
        return a.seg - b.seg;
      });
    app.segPage = 0;
    renderSegPage();
  }

  function fracCell(r) {
    var f = S.ratFrac(r);
    if (r.d === 1n) return '<span class="frac">' + escapeHtml(f) + '</span>';
    return '<span class="frac">' + escapeHtml(f) + '</span><br><span class="dec">≈' + S.ratDec(r, 6) + '</span>';
  }
  function ptsCell(r) {
    var f = S.ratFrac(r);
    return '<span class="pts">' + escapeHtml(f) + '</span>' + (r.d === 1n ? '' : ' <span class="dec">≈' + S.ratDec(r, 4) + '</span>');
  }
  function teamCell(team) {
    return '<span class="team-tag"><span class="dot" style="background:' + teamColor(team) + '"></span>' + escapeHtml(team) + '</span>';
  }

  function renderRunPage() {
    var rows = app.runFiltered;
    var pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    app.runPage = Math.min(app.runPage, pages - 1);
    var start = app.runPage * PAGE_SIZE;
    var slice = rows.slice(start, start + PAGE_SIZE);
    el.runCount.textContent = rows.length + ' 个连续得分区间';
    el.runPageInfo.textContent = (app.runPage + 1) + ' / ' + pages;
    el.runPrev.disabled = app.runPage === 0;
    el.runNext.disabled = app.runPage >= pages - 1;
    if (!slice.length) {
      el.runBody.innerHTML = '<tr class="empty-row"><td colspan="8">当前筛选下没有得分区间（未达门槛 / 被争夺或换队清零）</td></tr>';
      return;
    }
    el.runBody.innerHTML = slice.map(function (r, i) {
      var idx = start + i;
      return '<tr data-kind="run" data-idx="' + idx + '" data-start="' + S.ratFrac(r.start) + '" title="点击定位到 ' + S.fmtTime(r.start) + '">' +
        '<td class="dec">' + (idx + 1) + '</td>' +
        '<td>' + escapeHtml(r.zoneId) + '</td>' +
        '<td>' + teamCell(r.team) + '</td>' +
        '<td>' + fracCell(r.start) + '</td>' +
        '<td>' + fracCell(r.end) + '</td>' +
        '<td>' + fracCell(r.duration) + '</td>' +
        '<td>' + ptsCell(r.points) + '</td>' +
        '<td>' + escapeHtml(r.runners.join('、') || '—') + '</td></tr>';
    }).join('');
    markActiveRows();
  }

  function renderSegPage() {
    var rows = app.segFiltered;
    var pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    app.segPage = Math.min(app.segPage, pages - 1);
    var start = app.segPage * PAGE_SIZE;
    var slice = rows.slice(start, start + PAGE_SIZE);
    el.segCount.textContent = rows.length + ' 条段级得分归属';
    el.segPageInfo.textContent = (app.segPage + 1) + ' / ' + pages;
    el.segPrev.disabled = app.segPage === 0;
    el.segNext.disabled = app.segPage >= pages - 1;
    if (!slice.length) {
      el.segBody.innerHTML = '<tr class="empty-row"><td colspan="7">当前筛选下没有段级得分</td></tr>';
      return;
    }
    el.segBody.innerHTML = slice.map(function (r, i) {
      var idx = start + i;
      return '<tr data-kind="seg" data-idx="' + idx + '" data-start="' + S.ratFrac(r.start) + '" title="点击定位到 ' + S.fmtTime(r.start) + '">' +
        '<td><b>' + escapeHtml(r.runner) + '</b></td>' +
        '<td>' + teamCell(r.team) + '</td>' +
        '<td><span class="dec">' + S.ratFrac(r.segStart) + ' ~ ' + S.ratFrac(r.segEnd) + '</span></td>' +
        '<td>' + escapeHtml(r.zoneId) + '</td>' +
        '<td>' + fracCell(r.start) + '</td>' +
        '<td>' + fracCell(r.end) + '</td>' +
        '<td>' + ptsCell(r.points) + (r.shared ? ' <span class="dec" title="同时有多名同队选手在场，均分">均分</span>' : '') + '</td></tr>';
    }).join('');
    markActiveRows();
  }

  function markActiveRows() {
    if (!app.q) return;
    var tStr = S.ratFrac(app.T);
    Array.prototype.forEach.call(el.runBody.querySelectorAll('tr[data-start]'), function (tr) {
      var r = app.runFiltered[Number(tr.dataset.idx)];
      tr.classList.toggle('row-active', !!r && S.cmpRat(app.T, r.start) >= 0 && S.cmpRat(app.T, r.end) < 0);
    });
    Array.prototype.forEach.call(el.segBody.querySelectorAll('tr[data-start]'), function (tr) {
      var r = app.segFiltered[Number(tr.dataset.idx)];
      tr.classList.toggle('row-active', !!r && S.cmpRat(app.T, r.start) >= 0 && S.cmpRat(app.T, r.end) < 0);
    });
  }

  // -------------------------------------------------------------------------
  // 时间设置与面板刷新
  // -------------------------------------------------------------------------
  var renderScheduled = false;
  function scheduleRender() {
    if (renderScheduled) return;
    renderScheduled = true;
    requestAnimationFrame(function () { renderScheduled = false; render(); });
  }

  function setTime(t) {
    var T = S.R(t);
    if (app.result && app.result.tMinRat) {
      if (S.cmpRat(T, app.result.tMinRat) < 0) T = app.result.tMinRat;
      if (S.cmpRat(T, app.result.tMaxRat) > 0) T = app.result.tMaxRat;
    }
    app.T = T;
    if (el.timeRange) {
      var nv = String(S.ratNum(T));
      if (el.timeRange.value !== nv) el.timeRange.value = nv;
    }
    if (document.activeElement !== el.timeInput) el.timeInput.value = String(S.ratNum(T));
    el.timeExact.textContent = '精确时刻 ' + S.ratFrac(T) + (T.d === 1n ? '' : '（≈' + S.ratDec(T, 6) + '）');
    el.timeBig.textContent = S.ratFrac(T);
    updateMarkerInfo();
    scheduleRender();
  }

  function markerIndexAt(T) {
    var ms = app.result.markers, lo = 0, hi = ms.length - 1, idx = -1;
    while (lo <= hi) { var mid = (lo + hi) >> 1; if (S.cmpRat(ms[mid], T) <= 0) { idx = mid; lo = mid + 1; } else hi = mid - 1; }
    return idx;
  }
  function updateMarkerInfo() {
    if (!app.result) return;
    var i = markerIndexAt(app.T);
    el.markerInfo.textContent = '事件/比分标记 ' + (i + 1) + ' / ' + app.result.markers.length;
  }

  function render() {
    if (!app.result) return;
    var q = S.queryAt(app.result, app.T);
    app.q = q;
    renderScoreboard(q);
    renderZoneCards(q);
    markActiveRows();
    drawMap();
  }

  function renderScoreboard(q) {
    q.teams.forEach(function (tv) {
      var tile = el.scoreBoard.querySelector('.team-tile[data-team="' + cssEscape(tv.team) + '"]');
      if (!tile) return;
      tile.querySelector('[data-role=score]').innerHTML = escapeHtml(tv.text) +
        (tv.points.d === 1n ? '' : '<small>≈' + S.ratDec(tv.points, 3) + '</small>');
      var fin = app.result.teamTotalsView.find(function (v) { return v.team === tv.team; });
      tile.querySelector('[data-role=final]').textContent = '全场最终 ' + (fin ? fin.text : tv.text);
    });
  }

  function renderZoneCards(q) {
    q.zones.forEach(function (qz) {
      var refs = app.cardRefs[qz.zoneIndex];
      if (!refs) return;
      var z = app.result.zones[qz.zoneIndex];
      refs.card.dataset.kind = qz.kind;
      var badge = refs.badge;
      badge.className = 'badge ' + qz.kind;
      if (qz.kind === 'unique') {
        var uc = teamColor(qz.uniqueTeam);
        badge.textContent = '独占 · ' + qz.uniqueTeam;
        badge.style.background = uc;
        badge.style.color = inkOn(uc);
        badge.style.borderColor = 'transparent';
      } else if (qz.kind === 'contested') {
        badge.textContent = '争夺 · ' + qz.presentTeams.map(function (t) { return t.team; }).join('×');
        badge.style.background = ''; badge.style.color = ''; badge.style.borderColor = '';
      } else {
        badge.textContent = '空区';
        badge.style.background = ''; badge.style.color = ''; badge.style.borderColor = '';
      }

      // 在场队伍/选手 chips
      refs.presence.innerHTML = qz.presentTeams.map(function (t) {
        return '<span class="chip"><span class="dot" style="background:' + teamColor(t.team) + '"></span>' +
          escapeHtml(t.team) + (t.runners.length ? '·' + escapeHtml(t.runners.join('/')) : '') + '</span>';
      }).join('') || '<span class="dec">无选手在场</span>';

      // 进度条
      var acc = qz.streak ? qz.streak.acc : S.R(0);
      var progRatio = qz.streak ? S.ratNum(qz.streak.progress) : 0;
      refs.bar.style.width = Math.max(0, Math.min(1, progRatio)) * 100 + '%';
      if (qz.streak) refs.bar.style.background = teamColor(qz.streak.team);
      else refs.bar.style.background = cssVar('--empty');

      if (qz.streak) {
        refs.prog.textContent = '连续独占 ' + S.ratFrac(acc) + ' / 门槛 ' + S.ratFrac(z.hold) +
          (z.hold.d === 1n && acc.d === 1n ? '' : '（≈' + S.ratDec(acc, 3) + '）');
        if (qz.streak.reached) {
          refs.word.textContent = '已达门槛 · 计分中 +' + S.ratFrac(z.rate) + '/单位时';
          refs.word.className = 'state-word scoring';
        } else {
          refs.word.textContent = '还差 ' + S.ratFrac(qz.streak.remaining);
          refs.word.className = 'state-word wait';
        }
      } else {
        refs.prog.textContent = '连续独占 0 / 门槛 ' + S.ratFrac(z.hold);
        refs.word.textContent = qz.kind === 'contested' ? '争夺清零' : (qz.kind === 'empty' ? '空区清零' : '换队清零');
        refs.word.className = 'state-word reset';
      }

      // 截至 T 的分区分数
      var teams = Object.keys(qz.scoresByTeam);
      refs.zscore.innerHTML = teams.length ? teams.map(function (team) {
        var p = qz.scoresByTeam[team];
        return '<span class="zscore-line"><span class="team-tag"><span class="dot" style="background:' + teamColor(team) + '"></span>' +
          escapeHtml(team) + '</span><span class="zv">' + escapeHtml(S.ratFrac(p)) + '</span></span>';
      }).join('') : '<span class="dec">截至 T 本区暂无得分</span>';

      // 当前计分区间
      if (qz.currentPiece) {
        var cp = qz.currentPiece;
        refs.zcur.innerHTML = '计分中 <b>' + escapeHtml(cp.team) + '</b> 区间 ' + S.ratFrac(cp.start) + '~' + S.ratFrac(cp.end) +
          '，本区间已得 <b>' + S.ratFrac(cp.accrued) + '</b>';
      } else if (z.pieces.length) {
        var last = z.pieces[z.pieces.length - 1];
        refs.zcur.textContent = '本区全场共 ' + z.pieces.length + ' 个得分片，最终 ' + S.ratFrac(qz.finalTotal) + ' 分';
      } else {
        refs.zcur.textContent = '本区暂无得分片';
      }
    });
  }

  function cssEscape(s) { return String(s).replace(/"/g, '\\"'); }
  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function escapeAttr(s) { return escapeHtml(s); }

  // -------------------------------------------------------------------------
  // Canvas 地图
  // -------------------------------------------------------------------------
  var ctx = el.cv.getContext('2d');
  var resizeObs = null;

  function resizeCanvas() {
    var wrapW = el.mapWrap.clientWidth || 800;
    var h = Math.max(340, Math.min(560, Math.round(wrapW * 0.52)));
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    el.cv.style.height = h + 'px';
    el.cv.width = Math.round(wrapW * dpr);
    el.cv.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawMap();
  }
  if (window.ResizeObserver) {
    resizeObs = new ResizeObserver(function () { resizeCanvas(); });
    resizeObs.observe(el.mapWrap);
  }
  window.addEventListener('resize', function () { resizeCanvas(); });

  function computeView() {
    var r = app.result;
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    function acc(x, y) { if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
    r.zones.forEach(function (z) { acc(z.bounds.x0n, z.bounds.y0n); acc(z.bounds.x1n, z.bounds.y1n); });
    // 轨迹范围取最近一次载入的原始数据坐标
    var data = app.rawData;
    if (data && data.segments) data.segments.forEach(function (sg) {
      acc(sg.from[0], sg.from[1]); acc(sg.to[0], sg.to[1]);
    });
    if (!isFinite(minX)) { minX = 0; minY = 0; maxX = 10; maxY = 10; }
    var padX = (maxX - minX) * 0.06 || 1;
    var padY = (maxY - minY) * 0.06 || 1;
    minX -= padX; maxX += padX; minY -= padY; maxY += padY;
    var W = el.cv.clientWidth || el.mapWrap.clientWidth;
    var H = el.cv.clientHeight || 520;
    // 预留刻度文字边距，避免小数/两位数刻度被画布裁剪
    var padL = 42, padR = 14, padT = 12, padB = 26;
    var iw = Math.max(10, W - padL - padR), ih = Math.max(10, H - padT - padB);
    return { minX: minX, minY: minY, maxX: maxX, maxY: maxY, W: W, H: H,
      padL: padL, padR: padR, padT: padT, padB: padB, iw: iw, ih: ih,
      sx: function (x) { return padL + (x - minX) / (maxX - minX) * iw; },
      sy: function (y) { return padT + (1 - (y - minY) / (maxY - minY)) * ih; },
      invX: function (px) { return minX + (px - padL) / iw * (maxX - minX); },
      invY: function (py) { return minY + (1 - (py - padT) / ih) * (maxY - minY); } };
  }

  function niceStep(range, targetTicks) {
    var raw = range / targetTicks;
    var mag = Math.pow(10, Math.floor(Math.log10(raw)));
    var norm = raw / mag;
    var step = norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10;
    return step * mag;
  }

  function drawMap() {
    if (!app.result) return;
    var W = el.cv.clientWidth, H = el.cv.clientHeight;
    if (!W || !H) return;
    var v = computeView();
    app.view = v;
    var dark = theme() === 'dark';
    var surface2 = cssVar('--surface-2') || (dark ? '#1d2027' : '#f7f8fa');
    var grid = cssVar('--grid') || '#e8eaee';
    var ink2 = cssVar('--ink-2') || '#5c6470';
    var ink3 = cssVar('--ink-3') || '#8a929e';
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = surface2;
    ctx.fillRect(0, 0, W, H);

    // 坐标网格 + 刻度（绘制在留边后的绘图区内）
    var step = niceStep(v.maxX - v.minX, 8);
    ctx.strokeStyle = grid; ctx.lineWidth = 1; ctx.fillStyle = ink3;
    ctx.font = '10px system-ui, sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    for (var gx = Math.ceil(v.minX / step) * step; gx <= v.maxX; gx += step) {
      var px = v.sx(gx);
      ctx.beginPath(); ctx.moveTo(px, v.padT); ctx.lineTo(px, H - v.padB); ctx.stroke();
      ctx.fillText(formatTick(gx), px, H - v.padB + 7);
    }
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    for (var gy = Math.ceil(v.minY / step) * step; gy <= v.maxY; gy += step) {
      var py = v.sy(gy);
      ctx.beginPath(); ctx.moveTo(v.padL, py); ctx.lineTo(W - v.padR, py); ctx.stroke();
      ctx.fillText(formatTick(gy), v.padL - 7, py);
    }

    var qzByIndex = {};
    (app.q ? app.q.zones : []).forEach(function (qz) { qzByIndex[qz.zoneIndex] = qz; });

    // 分区矩形
    app.result.zones.forEach(function (z) {
      var x = v.sx(z.bounds.x0n), y = v.sy(z.bounds.y1n);
      var w = v.sx(z.bounds.x1n) - x, h = v.sy(z.bounds.y0n) - y;
      var col = zoneColor(z);
      var qz = qzByIndex[z.index];
      ctx.save();
      ctx.beginPath(); ctx.rect(x, y, w, h);
      ctx.fillStyle = hexAlpha(col, dark ? 0.10 : 0.07);
      ctx.fill();
      if (qz && qz.kind === 'unique') {
        ctx.fillStyle = hexAlpha(teamColor(qz.uniqueTeam), dark ? 0.16 : 0.12);
        ctx.fill();
      } else if (qz && qz.kind === 'contested') {
        ctx.fillStyle = hexAlpha(cssVar('--critical') || '#dc3c3d', 0.14);
        ctx.fill();
      }
      ctx.lineWidth = 1.8;
      ctx.strokeStyle = col;
      ctx.stroke();
      // 区标签
      var label = z.id;
      ctx.font = '700 12px system-ui, sans-serif';
      var tw = ctx.measureText(label).width;
      var lx = x + 5, ly = y + 4;
      if (w < tw + 14 || h < 26) { lx = x + 2; ly = Math.max(2, y - 16); }
      ctx.fillStyle = hexAlpha(surface2, 0.85);
      ctx.fillRect(lx - 3, ly - 1, tw + 8, 16);
      ctx.fillStyle = col;
      ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      ctx.fillText(label, lx + 1, ly + 1);
      ctx.restore();
    });

    // 全部轨迹（按队伍分批 path）
    var data = app.rawData;
    if (data && data.segments) {
      var byTeam = {};
      data.segments.forEach(function (sg) { (byTeam[sg.team] = byTeam[sg.team] || []).push(sg); });
      Object.keys(byTeam).forEach(function (team) {
        ctx.beginPath();
        byTeam[team].forEach(function (sg) {
          ctx.moveTo(v.sx(sg.from[0]), v.sy(sg.from[1]));
          ctx.lineTo(v.sx(sg.to[0]), v.sy(sg.to[1]));
        });
        ctx.strokeStyle = hexAlpha(teamColor(team), dark ? 0.30 : 0.22);
        ctx.lineWidth = 1.2;
        ctx.stroke();
      });
    }

    // T 时刻在场选手
    app.activeDots = [];
    if (data && data.segments && app.T) {
      var T = app.T;
      data.segments.forEach(function (sg, i) {
        var sR = S.R(sg.start), eR = S.R(sg.end);
        if (S.cmpRat(T, sR) < 0 || S.cmpRat(T, eR) >= 0) return; // 右侧区间 [start,end)
        var dt = S.sub(eR, sR);
        var u = S.ratNum(S.div(S.sub(T, sR), dt));
        var x = sg.from[0] + (sg.to[0] - sg.from[0]) * u;
        var y = sg.from[1] + (sg.to[1] - sg.from[1]) * u;
        var px = v.sx(x), py = v.sy(y);
        var col = teamColor(sg.team);
        app.activeDots.push({ px: px, py: py, runner: sg.runner, team: sg.team, x: x, y: y });
        ctx.beginPath(); ctx.arc(px, py, 6.5, 0, Math.PI * 2);
        ctx.fillStyle = col; ctx.fill();
        ctx.lineWidth = 2.5; ctx.strokeStyle = cssVar('--surface') || '#fff'; ctx.stroke();
        // 名字标签
        ctx.font = '700 11px system-ui, sans-serif';
        var name = String(sg.runner);
        var nw = ctx.measureText(name).width;
        var tx = px + 9, ty = py - 9;
        if (tx + nw + 8 > W) tx = px - nw - 12;
        if (ty < 2) ty = py + 10;
        ctx.fillStyle = hexAlpha(cssVar('--surface') || '#fff', 0.82);
        ctx.fillRect(tx - 3, ty - 2, nw + 6, 15);
        ctx.fillStyle = cssVar('--ink') || '#191919';
        ctx.textAlign = 'left'; ctx.textBaseline = 'top';
        ctx.fillText(name, tx, ty);
      });
    }
  }

  function formatTick(x) {
    if (Math.abs(x) < 1e-9) return '0';
    if (Math.abs(x) >= 1000 || (Math.abs(x) < 0.01)) return x.toExponential(0);
    return String(Math.round(x * 100) / 100);
  }

  // #rrggbb + alpha -> rgba()
  function hexAlpha(hex, a) {
    var h = String(hex).replace('#', '');
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    var r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
    if (!isFinite(r)) return hex;
    return 'rgba(' + r + ',' + g + ',' + b + ',' + a + ')';
  }

  // 填充色上的可读文字色（黄/浅橙等亮色用深墨，其余用白）
  function inkOn(hex) {
    var h = String(hex).replace('#', '');
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    var r = parseInt(h.slice(0, 2), 16) / 255, g = parseInt(h.slice(2, 4), 16) / 255, b = parseInt(h.slice(4, 6), 16) / 255;
    function lin(c) { return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
    var L = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    return L > 0.42 ? '#14161a' : '#ffffff';
  }

  // 地图悬停 tooltip
  el.cv.addEventListener('mousemove', function (e) {
    var rect = el.cv.getBoundingClientRect();
    var px = e.clientX - rect.left, py = e.clientY - rect.top;
    var tip = el.mapTip;
    // 优先命中选手点
    for (var i = app.activeDots.length - 1; i >= 0; i--) {
      var d = app.activeDots[i];
      if (Math.hypot(d.px - px, d.py - py) <= 11) {
        tip.style.display = 'block';
        tip.innerHTML = '<div class="tt-title">' + escapeHtml(d.runner) + ' · ' + escapeHtml(d.team) + '</div>' +
          'T=' + S.ratFrac(app.T) + ' 位置 (' + fmtNum(d.x) + ', ' + fmtNum(d.y) + ')';
        positionTip(tip, px, py);
        return;
      }
    }
    // 命中分区（半开）
    if (app.view && app.rawData) {
      var wx = app.view.invX(px), wy = app.view.invY(py);
      var hit = null;
      app.result.zones.forEach(function (z) {
        if (wx >= z.bounds.x0n && wx < z.bounds.x1n && wy >= z.bounds.y0n && wy < z.bounds.y1n) hit = z;
      });
      if (hit) {
        var qz = app.q.zones[hit.index];
        var stateTxt = qz.kind === 'unique' ? '独占：' + qz.uniqueTeam : qz.kind === 'contested' ? '争夺：' + qz.presentTeams.map(function (t) { return t.team; }).join('×') : '空区';
        tip.style.display = 'block';
        tip.innerHTML = '<div class="tt-title">' + escapeHtml(hit.id) + '</div>' +
          'bounds [' + [hit.bounds.x0n, hit.bounds.y0n, hit.bounds.x1n, hit.bounds.y1n].map(fmtNum).join(', ') + ')<br>' +
          '门槛 ' + S.ratFrac(hit.hold) + ' · 速率 ' + S.ratFrac(hit.rate) + '<br>' +
          '当前：' + escapeHtml(stateTxt) + (qz.streak ? '；连续 ' + S.ratFrac(qz.streak.acc) : '') +
          '<br>截至 T 本区 ' + S.ratFrac(qz.zoneTotalAtT) + ' 分';
        positionTip(tip, px, py);
        return;
      }
    }
    tip.style.display = 'none';
  });
  el.cv.addEventListener('mouseleave', function () { el.mapTip.style.display = 'none'; });

  function positionTip(tip, px, py) {
    var wrapW = el.mapWrap.clientWidth, wrapH = el.mapWrap.clientHeight;
    var tw = tip.offsetWidth || 220, th = tip.offsetHeight || 80;
    var x = px + 14, y = py + 14;
    if (x + tw > wrapW - 4) x = px - tw - 10;
    if (y + th > wrapH - 4) y = py - th - 10;
    tip.style.left = Math.max(2, x) + 'px';
    tip.style.top = Math.max(2, y) + 'px';
  }
  function fmtNum(x) { return String(Math.round(x * 1000) / 1000); }

  // -------------------------------------------------------------------------
  // 播放 / 标记导航
  // -------------------------------------------------------------------------
  function startPlay() {
    if (app.playing) return;
    app.playing = true; app.lastTs = 0;
    el.playBtn.textContent = '⏸'; el.playBtn.setAttribute('aria-pressed', 'true');
    function frame(ts) {
      if (!app.playing) return;
      if (!app.lastTs) app.lastTs = ts;
      var dt = Math.min(0.1, (ts - app.lastTs) / 1000);
      app.lastTs = ts;
      var nt = S.add(app.T, S.R(dt * app.playRate));
      if (S.cmpRat(nt, app.result.tMaxRat) >= 0) { setTime(app.result.tMaxRat); stopPlay(); return; }
      setTime(nt);
      app.raf = requestAnimationFrame(frame);
    }
    app.raf = requestAnimationFrame(frame);
  }
  function stopPlay() {
    app.playing = false;
    if (app.raf) cancelAnimationFrame(app.raf);
    app.raf = 0;
    el.playBtn.textContent = '▶'; el.playBtn.setAttribute('aria-pressed', 'false');
  }
  el.playBtn.addEventListener('click', function () { app.playing ? stopPlay() : startPlay(); });

  function seekMarker(dir) {
    if (!app.result) return;
    var ms = app.result.markers, i = markerIndexAt(app.T);
    if (dir < 0) {
      var j = i;
      if (j >= 0 && S.eqRat(ms[j], app.T)) j -= 1;
      if (j >= 0) setTime(ms[j]); else setTime(app.result.tMinRat);
    } else {
      var k = i + 1;
      if (k < ms.length) setTime(ms[k]); else setTime(app.result.tMaxRat);
    }
  }
  el.prevMarker.addEventListener('click', function () { seekMarker(-1); });
  el.nextMarker.addEventListener('click', function () { seekMarker(1); });
  el.toStart.addEventListener('click', function () { if (app.result) setTime(app.result.tMinRat); });
  el.toEnd.addEventListener('click', function () { if (app.result) setTime(app.result.tMaxRat); });

  el.timeRange.addEventListener('input', function () { setTime(Number(el.timeRange.value)); });
  function applyTimeInput() {
    try { setTime(S.R(el.timeInput.value)); }
    catch (e) { showMessages(['时间格式无法解析：' + el.timeInput.value + '（可填小数或 4/3 分数）'], 'error'); }
  }
  el.timeInput.addEventListener('change', applyTimeInput);
  el.timeInput.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); applyTimeInput(); } });

  // 表格行点击定位（事件委托，分页重绘后仍有效）
  el.runBody.addEventListener('click', function (e) {
    var tr = e.target.closest('tr[data-start]');
    if (!tr) return;
    var r = app.runFiltered[Number(tr.dataset.idx)];
    if (r) setTime(r.start);
  });
  el.segBody.addEventListener('click', function (e) {
    var tr = e.target.closest('tr[data-start]');
    if (!tr) return;
    var r = app.segFiltered[Number(tr.dataset.idx)];
    if (r) setTime(r.start);
  });
  el.runPrev.addEventListener('click', function () { app.runPage--; renderRunPage(); });
  el.runNext.addEventListener('click', function () { app.runPage++; renderRunPage(); });
  el.segPrev.addEventListener('click', function () { app.segPage--; renderSegPage(); });
  el.segNext.addEventListener('click', function () { app.segPage++; renderSegPage(); });
  [el.runZoneFilter, el.runTeamFilter].forEach(function (sel) { sel.addEventListener('change', applyRunFilter); });
  el.runSearch.addEventListener('input', function () { app.runPage = 0; applyRunFilter(); });
  [el.segZoneFilter, el.segTeamFilter].forEach(function (sel) { sel.addEventListener('change', applySegFilter); });
  el.segSearch.addEventListener('input', function () { app.segPage = 0; applySegFilter(); });

  // -------------------------------------------------------------------------
  // 导入 / 拖放 / 粘贴 / 导出 / 内置场景 / 主题
  // -------------------------------------------------------------------------
  el.importBtn.addEventListener('click', function () { el.fileInput.click(); });
  el.fileInput.addEventListener('change', function () {
    var f = el.fileInput.files && el.fileInput.files[0];
    if (f) readFileAndLoad(f);
    el.fileInput.value = '';
  });

  function readFileAndLoad(file) {
    var reader = new FileReader();
    reader.onload = function () {
      var text = String(reader.result || '');
      try {
        var data = JSON.parse(text);
        app.rawData = data;
        markCustomCase();
        loadData(data, file.name);
      } catch (e) {
        showMessages(['JSON 解析失败：' + (e.message || e)], 'error');
      }
    };
    reader.onerror = function () { showMessages(['文件读取失败'], 'error'); };
    reader.readAsText(file, 'utf-8');
  }

  var dragDepth = 0;
  window.addEventListener('dragenter', function (e) { e.preventDefault(); dragDepth++; el.dropOverlay.classList.add('show'); });
  window.addEventListener('dragover', function (e) { e.preventDefault(); });
  window.addEventListener('dragleave', function (e) { e.preventDefault(); dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) el.dropOverlay.classList.remove('show'); });
  window.addEventListener('drop', function (e) {
    e.preventDefault(); dragDepth = 0; el.dropOverlay.classList.remove('show');
    var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) readFileAndLoad(f);
  });

  el.applyJson.addEventListener('click', function () {
    try {
      var data = JSON.parse(el.jsonEdit.value);
      app.rawData = data;
      markCustomCase();
      loadData(data, '粘贴的 JSON');
    } catch (e) { showMessages(['JSON 解析失败：' + (e.message || e)], 'error'); }
  });
  el.fillCurrent.addEventListener('click', function () {
    if (app.rawData) el.jsonEdit.value = JSON.stringify(app.rawData, null, 2);
  });

  var customOpt = document.createElement('option');
  customOpt.value = 'custom'; customOpt.textContent = '自定义数据（文件 / 粘贴）';
  el.caseSel.insertBefore(customOpt, el.caseSel.firstChild);
  el.caseSel.value = 'sample';
  function markCustomCase() { el.caseSel.value = 'custom'; }

  el.caseSel.addEventListener('change', function () {
    var key = el.caseSel.value;
    var builder = BUILTIN[key];
    if (!builder) return;
    var data = builder();
    app.rawData = data;
    var labels = { sample: '仓库样例', ap2: '验收点2 精确穿越', ap3: '验收点3 跳位/排除边', ap4: '验收点4 争夺清零', ap5: '验收点5 重叠独立', handoff: '同队交接回归', big: '满额演示 32区/6万段' };
    loadData(data, '内置场景 · ' + (labels[key] || key));
  });

  el.exportResult.addEventListener('click', function () {
    if (!app.result) return;
    var payload = S.serializeResult(app.result);
    var blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = 'relay-hold-zones-result.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
  });

  // 主题
  function initTheme() {
    var saved = null;
    try { saved = localStorage.getItem('rhz-theme'); } catch (e) {}
    var dark = saved ? saved === 'dark' : window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
    el.themeBtn.textContent = dark ? '☀️' : '🌙';
  }
  el.themeBtn.addEventListener('click', function () {
    var next = theme() === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem('rhz-theme', next); } catch (e) {}
    el.themeBtn.textContent = next === 'dark' ? '☀️' : '🌙';
    teamColorCache = {};
    buildLegend(app.result);
    buildScoreboard(app.result);
    buildZoneCards(app.result);
    // 重建卡片后恢复当前查询渲染
    render();
  });

  // -------------------------------------------------------------------------
  // 启动：优先 fetch 仓库样例（http 服务下）；file:// 直开时用内置副本兜底
  // -------------------------------------------------------------------------
  initTheme();
  app.rawData = SAMPLE;
  function bootSample() {
    app.rawData = SAMPLE;
    loadData(SAMPLE, '内置样例副本（samples/relay-hold-zones.json）');
  }
  // file:// 直开时浏览器禁止 fetch 本地 JSON，直接用内置样例副本；
  // http(s) 服务下优先加载仓库里的 samples/relay-hold-zones.json。
  if (location.protocol === 'file:') {
    bootSample();
  } else {
    fetch('samples/relay-hold-zones.json', { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (data) { app.rawData = data; loadData(data, 'samples/relay-hold-zones.json'); })
      .catch(function () { bootSample(); });
  }
})();
