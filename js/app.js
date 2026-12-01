/* 社团联赛轮次排桌台 —— 页面交互（求解逻辑全部在 js/solver.js） */
(function () {
  'use strict';

  var S = window.ClubRoundSolver;
  if (!S) {
    document.addEventListener('DOMContentLoaded', function () {
      var a = document.getElementById('global-alert');
      a.hidden = false;
      a.textContent = '求解器 js/solver.js 未能加载，请通过静态服务器或正常目录打开页面。';
    });
    return;
  }

  var $ = function (sel) { return document.querySelector(sel); };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmtBal(v) { return v > 0 ? '+' + v : String(v); }
  function fmtMs(ms) { return ms < 10 ? ms.toFixed(2) + ' ms' : ms.toFixed(1) + ' ms'; }

  var state = {
    raw: null,          // 导入的原始 JSON 包
    fileName: '',
    lockEntries: [],    // 当前锁桌条目（含可能的坏锁，交给求解器逐条校验）
    prep: null,
    out: null,
    result: null
  };

  var playerById = new Map();

  /* ---------------- 致命错误条 ---------------- */
  function showFatal(errors) {
    var a = $('#global-alert');
    a.hidden = false;
    var list = Array.isArray(errors) ? errors : [String(errors)];
    a.innerHTML = '<strong>数据无法载入：</strong>' +
      (list.length === 1 ? esc(list[0]) : '<ul>' + list.map(function (e) { return '<li>' + esc(e) + '</li>'; }).join('') + '</ul>');
  }
  function hideFatal() { $('#global-alert').hidden = true; $('#global-alert').innerHTML = ''; }

  /* ---------------- 载入数据 ---------------- */
  function loadRaw(raw, fileName) {
    var prep = S.preparePackage(raw);
    if (!prep.ok) { showFatal(prep.errors); return false; }
    hideFatal();
    state.raw = raw;
    state.prep = prep.pkg;
    state.fileName = fileName || '';
    playerById = new Map((raw.players || []).map(function (p) { return [p.id, p]; }));
    state.lockEntries = Array.isArray(raw.locked)
      ? raw.locked.map(function (e) { return Array.isArray(e) ? [e[0], e[1]] : e; })
      : [];
    populateLockSelects();
    solveAndRender();
    return true;
  }

  var solveToken = 0;
  function renderSolving() {
    var el = $('#status-banner');
    el.className = 'status-banner is-empty';
    el.innerHTML = '<span class="solve-spinner" aria-hidden="true"></span> 正在精确求解（子集 DP + 编号规范回溯，上限 24 人）…';
  }

  // 求解器为同步精确算法；先让浏览器绘制“求解中”，再执行（满员最坏约数秒，预算 8 秒）。
  async function solveAndRender() {
    var token = ++solveToken;
    renderSolving();
    await new Promise(function (resolve) { setTimeout(resolve, 24); });
    var out;
    try {
      out = S.solve(state.raw, state.lockEntries);
    } catch (err) {
      showFatal(['求解过程中发生异常：' + (err && err.message ? err.message : String(err))]);
      return;
    }
    if (token !== solveToken) return; // 已有更新的一次求解发起
    state.out = out;
    state.result = out.result;
    renderAll();
  }

  /* ---------------- 渲染：状态横幅 ---------------- */
  function renderBanner() {
    var el = $('#status-banner');
    var r = state.result;
    if (!r) {
      el.className = 'status-banner is-empty';
      el.innerHTML = '尚未载入数据包。点击右上角「载入示例」或「导入 JSON」开始排桌。';
      return;
    }
    if (r.status === 'optimal') {
      var byeTxt;
      if (r.byeId === null || r.byeId === undefined) {
        byeTxt = '偶数 ' + state.raw.players.length + ' 人，<b>全部上桌、无人轮空</b>';
      } else {
        var bp = playerById.get(r.byeId);
        byeTxt = '轮空选手 <b>#' + r.byeId + '</b>' +
          (bp ? '（' + esc(bp.club) + ' · ' + bp.score + ' 分 · 历史轮空 ' + bp.byes + ' 次）' : '');
      }
      el.className = 'status-banner is-optimal';
      el.innerHTML =
        '<p class="banner-title"><span class="dot"></span>已求得字典序最优完整排程</p>' +
        '<div class="banner-meta">' +
          '<span>共 <b>' + r.tables.length + '</b> 桌</span>' +
          '<span>' + byeTxt + '</span>' +
          '<span>求解耗时 <b>' + fmtMs(r.ms) + '</b></span>' +
          (r.lockErrors && r.lockErrors.length ? '<span style="color:var(--bad-strong)">另有 ' + r.lockErrors.length + ' 张坏锁桌未生效，见下方</span>' : '') +
        '</div>';
    } else {
      var leftover = (r.leftoverIds || []).map(function (id) { return '#' + id; }).join('、') || '无';
      el.className = 'status-banner is-witness';
      el.innerHTML =
        '<p class="banner-title"><span class="dot"></span>无完整排法 —— 保留锁桌的最大合法桌数见证</p>' +
        '<div class="banner-meta">' +
          '<span>最多可排 <b>' + r.maxLegalTables + '</b> 张合法桌（当前展示 ' + r.tables.length + ' 桌）</span>' +
          '<span>未配对选手：<b>' + esc(leftover) + '</b></span>' +
          '<span>求解耗时 <b>' + fmtMs(r.ms) + '</b></span>' +
        '</div>' +
        '<div class="banner-disclaimer">⚠ 本结果是无解见证：仅最大化合法桌数并保留全部有效锁桌，用于排查约束冲突，<b>不能当作正式排程</b>。</div>';
    }
  }

  /* ---------------- 渲染：坏锁面板 ---------------- */
  function renderLockErrorPanel() {
    var panel = $('#lock-error-panel');
    var errs = state.result && state.result.lockErrors ? state.result.lockErrors : [];
    if (!errs.length) { panel.hidden = true; panel.innerHTML = ''; return; }
    panel.hidden = false;
    panel.innerHTML =
      '<h3>⚠ ' + errs.length + ' 张锁桌校验失败（已单独列出，未参与排程）</h3>' +
      errs.map(function (e) {
        var rawTxt;
        try { rawTxt = JSON.stringify(e.raw); } catch (_) { rawTxt = String(e.raw); }
        return '<div class="lock-error-item"><span class="le-raw">锁桌 ' + (e.index + 1) + ' ' +
          esc(rawTxt) + '</span> —— <span class="le-reason">' + esc(e.reason) + '</span></div>';
      }).join('');
  }

  /* ---------------- 渲染：代价卡 ---------------- */
  function renderCostCards() {
    var c = state.result ? state.result.costs : null;
    var r = state.result;
    var cards = $('#cost-cards');
    if (!c) { cards.innerHTML = ''; return; }
    var seqHtml;
    if (c.seq && c.seq.length) {
      seqHtml = c.seq.map(function (n) { return '<span class="seq-n">' + n + '</span>'; }).join(' ');
    } else {
      seqHtml = '<span style="font-family:inherit;font-size:12.5px;color:var(--text-3)">见证只优化合法桌数，不产生破平序列</span>';
    }
    cards.innerHTML =
      costCard('① 轮空者历史轮空数',
        r && r.byeId != null ? '#' + r.byeId : (r && r.status === 'witness' ? '—' : '无轮空'),
        c.c1 == null ? '见证不优化此项' : 'c1 = ' + c.c1 + '（越小越优）',
        r && r.byeId != null ? 'cc-bye-value' : '') +
      costCard('② 积分差总和', c.c2 == null ? '—' : String(c.c2),
        '每桌 |积分差| 累加') +
      costCard('③ 同社团桌数', c.c3 == null ? '—' : String(c.c3),
        '共 ' + (r ? r.tables.length : 0) + ' 桌') +
      costCard('④ 赛后席差绝对值之和', c.c4 == null ? '—' : String(c.c4),
        '主席 +1 · 客席 −1 · 轮空不变') +
      '<div class="cost-card cc-seq"><div class="cc-label">⑤ 编号破平整数序列</div>' +
        '<div class="cc-value">' + seqHtml + '</div>' +
        '<div class="cc-sub">轮空编号(无记0) + 排序后的 (小编号, 大编号, 主席编号) 三元组</div></div>';
  }
  function costCard(label, value, sub, valueClass) {
    return '<div class="cost-card"><div class="cc-label">' + esc(label) + '</div>' +
      '<div class="cc-value ' + (valueClass || '') + '">' + esc(String(value)) + '</div>' +
      '<div class="cc-sub">' + esc(sub) + '</div></div>';
  }

  /* ---------------- 渲染：桌卡 ---------------- */
  function renderTables() {
    var wrap = $('#tables');
    var empty = $('#tables-empty');
    var r = state.result;
    $('#tables-count').textContent = r ? r.tables.length : 0;
    if (!r || !r.tables.length) {
      wrap.innerHTML = '';
      empty.hidden = false;
      empty.textContent = r && r.status === 'witness' ? '没有任何合法桌可展示。' : '暂无排程，请导入数据。';
      return;
    }
    empty.hidden = true;
    var isWitness = r.status === 'witness';
    wrap.innerHTML = r.tables.map(function (t, i) {
      var hp = playerById.get(t.homeId) || {};
      var ap = playerById.get(t.awayId) || {};
      var lo = Math.min(t.homeId, t.awayId), hi = Math.max(t.homeId, t.awayId);
      var lockBtn = t.locked
        ? '<button class="btn btn-lock is-locked" type="button" data-action="unlock" data-home="' + t.homeId + '" data-away="' + t.awayId + '">🔓 解除锁定</button>'
        : '<button class="btn btn-lock" type="button" data-action="lock" data-home="' + t.homeId + '" data-away="' + t.awayId + '">🔒 锁定此桌</button>';
      return '' +
      '<article class="table-card' + (t.locked ? ' is-locked' : '') + (isWitness ? ' is-witness' : '') + '">' +
        '<div class="tc-head">' +
          '<span class="tc-no">桌 ' + (i + 1) + '</span>' +
          '<div class="tc-badges">' +
            (t.locked ? '<span class="tag tag-lock">🔒 已锁定</span>' : '') +
            (isWitness ? '<span class="tag tag-witness">无解见证</span>' : '') +
            (t.same ? '<span class="tag tag-sameclub">同社团 · ' + esc(hp.club || '') + '</span>' : '') +
            '<span class="tag tag-diff">积分差 ' + t.w2 + '</span>' +
          '</div>' +
        '</div>' +
        '<div class="tc-players">' +
          playerSeatHtml('home', '主 席', t.homeId, hp, t.homeBefore, t.homePost) +
          '<div class="tc-vs">VS</div>' +
          playerSeatHtml('away', '客 席', t.awayId, ap, t.awayBefore, t.awayPost) +
        '</div>' +
        '<div class="tc-foot">' +
          '<div class="tc-costs">' +
            '<span class="chip">席差代价 ' + t.q4 + '</span>' +
            '<span class="chip" title="破平三元组">( ' + lo + ', ' + hi + ', 主席 ' + t.homeId + ' )</span>' +
          '</div>' +
          '<div class="tc-actions">' + lockBtn + '</div>' +
        '</div>' +
      '</article>';
    }).join('');
  }

  function playerSeatHtml(role, roleText, id, p, before, after) {
    return '' +
    '<div class="player-seat seat-' + role + '">' +
      '<span class="seat-role">' + roleText + '</span>' +
      '<div class="player-id">#' + id + '</div>' +
      '<div class="player-meta">' +
        '<span class="club-tag">' + esc(p.club || '?') + '</span>' +
        '<span class="score-num">' + (p.score != null ? p.score : '?') + ' 分</span>' +
      '</div>' +
      '<div class="bal-line">席差 ' + fmtBal(before) + ' → <span class="post">' + fmtBal(after) + '</span></div>' +
    '</div>';
  }

  /* ---------------- 渲染：名册 ---------------- */
  function renderRoster() {
    var body = $('#roster-body');
    var players = (state.raw && state.raw.players ? state.raw.players.slice() : []);
    players.sort(function (a, b) { return a.id - b.id; });
    $('#roster-count').textContent = players.length;

    var assignment = new Map(); // id -> 'home'|'away'|'bye'|'leftover'
    var r = state.result;
    if (r) {
      r.tables.forEach(function (t) {
        assignment.set(t.homeId, 'home');
        assignment.set(t.awayId, 'away');
      });
      if (r.byeId != null) assignment.set(r.byeId, 'bye');
      (r.leftoverIds || []).forEach(function (id) { if (!assignment.has(id)) assignment.set(id, 'leftover'); });
    }

    body.innerHTML = players.map(function (p) {
      var role = assignment.get(p.id);
      var rowCls = role === 'home' ? 'row-home' : role === 'away' ? 'row-away' : role === 'bye' ? 'row-bye' : '';
      var seatNow = role === 'home' ? '<span class="seat-mini s-home">主</span>'
        : role === 'away' ? '<span class="seat-mini s-away">客</span>'
        : role === 'bye' ? '<span class="seat-mini s-bye">轮空</span>'
        : role === 'leftover' ? '<span class="seat-mini s-none">未配</span>'
        : '<span class="seat-mini s-none">—</span>';
      var seats = (p.seats || []).map(function (s) {
        return '<span class="seat-mini ' + (s === '主' ? 's-home' : 's-away') + '">' + s + '</span>';
      }).join('/');
      return '<tr class="' + rowCls + '">' +
        '<td class="num"><b>#' + p.id + '</b></td>' +
        '<td>' + esc(p.club) + '</td>' +
        '<td class="num">' + p.score + '</td>' +
        '<td class="num">' + p.byes + '</td>' +
        '<td class="num">' + fmtBal(p.balance) + '</td>' +
        '<td>' + seats + '</td>' +
        '<td>' + seatNow + '</td>' +
      '</tr>';
    }).join('');
  }

  /* ---------------- 渲染：限制 chips ---------------- */
  function renderConstraints() {
    var prep = state.prep;
    function chips(list, cls, empty) {
      if (!list || !list.length) return '<span class="chip chip-empty">' + empty + '</span>';
      return list.map(function (pair) {
        return '<span class="chip ' + cls + '">#' + pair[0] + ' · #' + pair[1] + '</span>';
      }).join('');
    }
    $('#played-chips').innerHTML = chips(prep ? prep.playedList : [], 'played', '无已交手记录');
    $('#blocked-chips').innerHTML = chips(prep ? prep.blockedList : [], 'blocked', '无禁配记录');
  }

  /* ---------------- 渲染：锁桌列表 ---------------- */
  function renderLockList() {
    var ul = $('#lock-list');
    var errsByIndex = new Map();
    (state.result && state.result.lockErrors || []).forEach(function (e) { errsByIndex.set(e.index, e); });
    if (!state.lockEntries.length) {
      ul.innerHTML = '<li class="lock-empty">暂无锁桌。可在下方按方向添加，或直接锁定上方任一桌卡。</li>';
      return;
    }
    ul.innerHTML = state.lockEntries.map(function (entry, idx) {
      var e = errsByIndex.get(idx);
      var rawTxt;
      try { rawTxt = JSON.stringify(entry); } catch (_) { rawTxt = String(entry); }
      if (e) {
        return '<li class="lock-item is-bad">' +
          '<div class="lock-row">' +
            '<span class="lock-dir">' + esc(rawTxt) + '</span>' +
            '<span class="lock-status err">坏锁</span>' +
            '<button class="btn btn-unlock" type="button" data-lock-remove="' + idx + '" title="删除这条锁桌">删除</button>' +
          '</div>' +
          '<p class="lock-reason">' + esc(e.reason) + '</p>' +
        '</li>';
      }
      var h = Array.isArray(entry) ? entry[0] : '?';
      var a = Array.isArray(entry) ? entry[1] : '?';
      return '<li class="lock-item is-valid">' +
        '<div class="lock-row">' +
          '<span class="lock-dir">主席 #' + esc(String(h)) + ' → 客席 #' + esc(String(a)) + '</span>' +
          '<span class="lock-status ok">已锁定</span>' +
          '<button class="btn btn-unlock" type="button" data-lock-remove="' + idx + '" title="解除这张锁桌">解除</button>' +
        '</div>' +
      '</li>';
    }).join('');
  }

  function populateLockSelects() {
    var players = (state.raw && state.raw.players ? state.raw.players.slice() : []).sort(function (a, b) { return a.id - b.id; });
    var opts = players.map(function (p) {
      return '<option value="' + p.id + '">#' + p.id + ' · ' + esc(p.club) + ' · ' + p.score + '分 · 可坐' + esc((p.seats || []).join('/')) + '</option>';
    }).join('');
    $('#lock-home').innerHTML = opts;
    $('#lock-away').innerHTML = opts;
    var msg = $('#lock-form-msg');
    msg.textContent = '';
    msg.className = 'form-msg';
  }

  function renderAll() {
    renderBanner();
    renderLockErrorPanel();
    renderCostCards();
    renderTables();
    renderRoster();
    renderConstraints();
    renderLockList();
    $('#btn-download').disabled = !state.result;
  }

  /* ---------------- 下载 JSON ---------------- */
  function buildDownloadPayload() {
    var r = state.result;
    var tables = r.tables.map(function (t, i) {
      var hp = playerById.get(t.homeId) || {};
      var ap = playerById.get(t.awayId) || {};
      return {
        tableNo: i + 1,
        homeId: t.homeId,
        awayId: t.awayId,
        locked: !!t.locked,
        scoreDiff: t.w2,
        sameClub: !!t.same,
        seatCost: t.q4,
        home: { id: t.homeId, club: hp.club || null, score: hp.score != null ? hp.score : null,
                balanceBefore: t.homeBefore, balanceAfter: t.homePost },
        away: { id: t.awayId, club: ap.club || null, score: ap.score != null ? ap.score : null,
                balanceBefore: t.awayBefore, balanceAfter: t.awayPost }
      };
    });
    return {
      schema: 'club-round-plan/v1',
      exportedAt: new Date().toISOString(),
      sourceFile: state.fileName || null,
      status: r.status,
      officialSchedule: r.official !== false,
      disclaimer: r.status === 'witness' ? '无解见证：仅最大化保留锁桌的合法桌数，不是正式排程。' : null,
      playerCount: state.raw.players.length,
      lockEntries: state.lockEntries,
      lockErrors: (r.lockErrors || []).map(function (e) {
        return { index: e.index, raw: e.raw, reason: e.reason };
      }),
      byeId: r.byeId,
      costs: r.costs,
      maxLegalTables: r.maxLegalTables,
      leftoverIds: r.leftoverIds,
      tables: tables,
      solveMs: Math.round(r.ms * 100) / 100
    };
  }

  function downloadJson() {
    if (!state.result) return;
    var payload = buildDownloadPayload();
    var blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    var stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    a.href = url;
    a.download = 'club-round-plan-' + stamp + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
  }

  /* ---------------- 文件读取 ---------------- */
  function readFile(file) {
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      var raw;
      try { raw = JSON.parse(String(reader.result)); }
      catch (e) { showFatal(['JSON 解析失败：' + e.message]); return; }
      loadRaw(raw, file.name);
    };
    reader.onerror = function () { showFatal(['文件读取失败：' + (reader.error ? reader.error.code : '未知错误')]); };
    reader.readAsText(file, 'utf-8');
  }

  /* ---------------- 事件绑定 ---------------- */
  function bindEvents() {
    $('#btn-sample').addEventListener('click', function () {
      if (window.CLUB_ROUND_SAMPLE) loadRaw(window.CLUB_ROUND_SAMPLE, 'samples/club-round.json');
      else showFatal(['内置示例数据 js/sample-data.js 未加载。']);
    });

    $('#file-input').addEventListener('change', function (e) {
      readFile(e.target.files && e.target.files[0]);
      e.target.value = '';
    });

    $('#btn-download').addEventListener('click', downloadJson);

    $('#btn-clear-locks').addEventListener('click', function () {
      if (!state.lockEntries.length) return;
      state.lockEntries = [];
      var msg = $('#lock-form-msg');
      msg.textContent = '已解除全部锁桌，正在重新排整轮…';
      msg.className = 'form-msg ok';
      solveAndRender();
    });

    // 桌卡：锁定 / 解锁（事件委托）
    $('#tables').addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('button[data-action]') : null;
      if (!btn) return;
      var action = btn.getAttribute('data-action');
      var h = Number(btn.getAttribute('data-home'));
      var a = Number(btn.getAttribute('data-away'));
      if (action === 'lock') {
        var exists = state.lockEntries.some(function (en) { return Array.isArray(en) && en[0] === h && en[1] === a; });
        if (!exists) state.lockEntries.push([h, a]);
      } else if (action === 'unlock') {
        state.lockEntries = state.lockEntries.filter(function (en) {
          return !(Array.isArray(en) && en[0] === h && en[1] === a);
        });
      }
      solveAndRender();
    });

    // 锁桌列表：删除 / 解除（按条目下标）
    $('#lock-list').addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('button[data-lock-remove]') : null;
      if (!btn) return;
      var idx = Number(btn.getAttribute('data-lock-remove'));
      state.lockEntries.splice(idx, 1);
      solveAndRender();
    });

    // 手动加锁
    $('#lock-form').addEventListener('submit', function (e) {
      e.preventDefault();
      var msg = $('#lock-form-msg');
      var h = Number($('#lock-home').value);
      var a = Number($('#lock-away').value);
      if (!Number.isInteger(h) || !Number.isInteger(a)) {
        msg.textContent = '请选择主席与客席选手。'; msg.className = 'form-msg'; return;
      }
      if (h === a) { msg.textContent = '主席与客席不能是同一名选手。'; msg.className = 'form-msg'; return; }
      var dup = state.lockEntries.some(function (en) { return Array.isArray(en) && en[0] === h && en[1] === a; });
      if (dup) { msg.textContent = '锁桌 [' + h + ', ' + a + '] 已存在。'; msg.className = 'form-msg'; return; }
      state.lockEntries.push([h, a]);
      msg.textContent = '已添加锁桌 [' + h + ', ' + a + ']，正在重新排整轮…';
      msg.className = 'form-msg ok';
      solveAndRender();
    });

    // 拖拽导入
    var dragDepth = 0;
    window.addEventListener('dragenter', function (e) {
      e.preventDefault(); dragDepth++; document.body.classList.add('dragging');
    });
    window.addEventListener('dragover', function (e) { e.preventDefault(); });
    window.addEventListener('dragleave', function (e) {
      e.preventDefault(); dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) document.body.classList.remove('dragging');
    });
    window.addEventListener('drop', function (e) {
      e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragging');
      var file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) readFile(file);
    });
  }

  /* ---------------- 启动：自动载入内置示例 ---------------- */
  function init() {
    bindEvents();
    if (window.CLUB_ROUND_SAMPLE) {
      loadRaw(window.CLUB_ROUND_SAMPLE, 'samples/club-round.json');
    } else {
      renderAll();
      showFatal(['内置示例数据 js/sample-data.js 未加载，可使用「导入 JSON」选择 samples/club-round.json。']);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
