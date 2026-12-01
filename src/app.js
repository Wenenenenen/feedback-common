(function () {
  'use strict';

  var E = window.Engine;

  var SAMPLES = {
    raid: {
      players: ['青', '白', '金', '蓝'],
      goals: [
        { id: '闸门', requires: [], slots: [['青', '白'], ['金']], score: 8 },
        { id: '升台', requires: ['闸门'], slots: [['金', '蓝']], score: 5 },
      ],
    },
    demo: {
      players: ['青', '白', '金', '蓝', '墨', '绯', '岚', '砚'],
      goals: [
        { id: '闸门', requires: [], slots: [['青', '白'], ['金']], score: 8 },
        { id: '引潮', requires: [], slots: [['蓝', '绯'], ['白']], score: -3 },
        { id: '升台', requires: ['闸门'], slots: [['金', '蓝'], ['墨']], score: 5 },
        { id: '锁桥', requires: ['闸门'], slots: [['青'], ['白'], ['绯']], score: 4 },
        { id: '双生', requires: ['引潮', '升台'], slots: [['金', '墨'], ['蓝', '绯'], ['青', '白', '墨', '绯']], score: 12 },
        { id: '破晓', requires: ['锁桥', '双生'], slots: [['金'], ['蓝'], ['墨'], ['绯']], score: 10 },
        { id: '收尾', requires: [], slots: [['岚'], ['砚']], score: 2 },
        { id: '误伤', requires: [], slots: [['岚']], score: -4 },
        { id: '试炼', requires: ['闸门', '引潮'], slots: [['金', '蓝'], ['青', '白']], score: 3 },
        { id: '守夜', requires: ['锁桥'], slots: [['墨'], ['岚'], ['砚']], score: 6 },
      ],
    },
  };

  var state = {
    raw: clone(SAMPLES.raid),
    game: null,
    topo: null,
    slotBits: null,
    comp: null,
    v: null,
    selected: [],
    mode: { kind: 'total' },
    filter: 'all',
    expanded: new Set(),
    editing: new Set(),
    lastComputeMs: 0,
    sampleLabel: 'samples/raid-credit.json',
    busy: false,
  };

  function clone(x) { return JSON.parse(JSON.stringify(x)); }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function $(id) { return document.getElementById(id); }

  function num(f) { return Number(f.num) / Number(f.den); }
  function signedNum(v) { return v > 0 ? '+' + v : String(v); }
  function addFrac(a, b) {
    var n = a.num * b.den + b.num * a.den;
    var d = a.den * b.den;
    return E.fraction(n, d);
  }
  function sumFracs(list) {
    var acc = { num: 0n, den: 1n };
    for (var i = 0; i < list.length; i++) acc = addFrac(acc, list[i]);
    return acc;
  }
  function decStr(f) {
    var x = num(f);
    if (x === 0) return '0';
    if (f.den === 1n) return String(x);
    var abs = Math.abs(x);
    var digits = abs >= 100 ? 1 : abs >= 10 ? 2 : 3;
    return x.toFixed(digits);
  }

  /* ---------------- 计算 ---------------- */

  function rebuild() {
    var game = E.parseGame(state.raw);
    var topo = E.topoOrder(game);
    if (topo.cycle) throw cycleError(topo.cycle);
    game.requiresCycle = null;
    var built = E.buildCompletion(game, topo.order);
    var v = E.valueTable(game, built.comp);
    state.game = game;
    state.topo = topo;
    state.slotBits = built.slotBits;
    state.comp = built.comp;
    state.v = v;
  }

  function cycleError(cycle) {
    var err = new Error('前置目标成环');
    err.cycle = cycle;
    err.isCycle = true;
    return err;
  }

  function selectedMask() {
    var m = 0;
    for (var i = 0; i < state.selected.length; i++) m |= 1 << state.selected[i];
    return m;
  }

  function selectedInOrder() { return state.selected.slice().sort(function (a, b) { return a - b; }); }

  function goalStates() {
    var mask = selectedMask();
    return state.game.goals.map(function (g, gi) {
      var st = E.goalState(state.game, state.comp, gi, mask);
      if (st.state === 'done') st.assignment = assignSlots(g, mask);
      return st;
    });
  }

  function assignSlots(goal, mask) {
    var m = goal.slots.length;
    var used = new Set();
    var out = new Array(m).fill(-1);
    function dfs(j) {
      if (j === m) return true;
      var cand = goal.slots[j];
      for (var k = 0; k < cand.length; k++) {
        var p = cand[k];
        if ((mask & (1 << p)) && !used.has(p)) {
          used.add(p);
          out[j] = p;
          if (dfs(j + 1)) return true;
          used.delete(p);
          out[j] = -1;
        }
      }
      return false;
    }
    return dfs(0) ? out : null;
  }

  function computeContributions() {
    var mask = selectedMask();
    var sel = selectedInOrder();
    if (!sel.length) return { rows: [], total: { num: 0n, den: 1n }, empty: true };
    var t0 = performance.now();
    var fracs;
    if (state.mode.kind === 'goal') {
      var gi = state.mode.index;
      fracs = E.shapleyForGoal(state.comp[gi], state.game.goals[gi].score, sel);
    } else {
      fracs = E.shapleyForSubset(state.v, sel);
    }
    state.lastComputeMs = performance.now() - t0;
    var rows = sel.map(function (p, i) { return { p: p, frac: fracs[i] }; });
    return { rows: rows, total: sumFracs(fracs), empty: false };
  }

  /* ---------------- 渲染：摘要 ---------------- */

  function renderSummary(states) {
    var mask = selectedMask();
    var total = state.v[mask];
    var doneCount = states.filter(function (s) { return s.state === 'done'; }).length;
    var goalTotal = state.game.goals.length;
    var k = state.selected.length;

    var totalEl = $('sumTotal');
    totalEl.textContent = signedNum(total);
    totalEl.className = 'tile-value ' + (total < 0 ? 'neg' : total > 0 ? 'pos' : '');

    $('sumGoals').textContent = doneCount + ' / ' + goalTotal;
    $('sumGoalsSub').textContent = doneCount === goalTotal ? '全部目标已通过' : (goalTotal - doneCount) + ' 个目标未通过';
    $('sumPlayers').textContent = k + ' / ' + state.game.n;
    $('sumPlayersSub').textContent = k === 0 ? '尚未选择参战玩家' : '可重复用于不同目标';

    var modeLabel, modeSub;
    if (state.mode.kind === 'goal') {
      var g = state.game.goals[state.mode.index];
      modeLabel = '单目标';
      modeSub = '只核算「' + g.id + '」' + (g.score >= 0 ? ' +' : ' ') + g.score + ' 分';
    } else {
      modeLabel = '总贡献';
      modeSub = '全部目标分数合计';
    }
    $('sumMode').textContent = modeLabel;
    $('sumModeSub').textContent = modeSub;
  }

  /* ---------------- 渲染：名单 ---------------- */

  function renderRoster() {
    var html = state.game.players.map(function (name, i) {
      var on = state.selected.indexOf(i) >= 0;
      return '<button class="pchip" type="button" data-player="' + i + '" aria-pressed="' + on + '">' +
        esc(name) + '</button>';
    }).join('');
    $('rosterChips').innerHTML = html;
    $('selCount').textContent = state.selected.length + ' / ' + state.game.n;
  }

  /* ---------------- 渲染：目标板 ---------------- */

  function goalCardHTML(gi, st) {
    var g = state.game.goals[gi];
    var nameOf = function (p) { return state.game.players[p]; };
    var stateName = st.state === 'done' ? 'done' : st.state === 'prereq' ? 'prereq' : 'slot';
    var pillText = st.state === 'done' ? '已通过' : st.state === 'prereq' ? '卡前置' : '卡槽位';
    var expanded = state.expanded.has(gi);
    var editing = state.editing.has(gi);
    var single = state.mode.kind === 'goal' && state.mode.index === gi;

    var reqHTML = '';
    if (g.requires.length) {
      var chips = g.requires.map(function (r) {
        var ok = E.bitSet(state.comp[r], selectedMask());
        return '<span class="req-chip ' + (ok ? 'ok' : 'no') + '">' + esc(state.game.goals[r].id) + '</span>';
      }).join('');
      reqHTML = '<span class="req-list">前置 ' + chips + '</span>';
    }

    // slots
    var slotsHTML = g.slots.map(function (cand, si) {
      var assigned = st.state === 'done' && st.assignment ? st.assignment[si] : -1;
      var avail = cand.filter(function (p) { return selectedMask() & (1 << p); });
      var short = st.state === 'slot' && st.conflict;
      var shortHere = false;
      if (short) {
        if (st.conflict.kind === 'empty') shortHere = st.conflict.slots.indexOf(si) >= 0;
        else shortHere = st.conflict.slots.indexOf(si) >= 0;
      }
      var ordered = cand.slice().sort(function (a, b) {
        function rank(p) {
          if (p === assigned) return 0;
          if (selectedMask() & (1 << p)) return 1;
          return 2;
        }
        return rank(a) - rank(b);
      });
      var LIMIT = 6;
      var shown = expanded ? ordered : ordered.slice(0, LIMIT);
      var chips = shown.map(function (p) {
        var cls = p === assigned ? 'assigned' : (selectedMask() & (1 << p)) ? 'in' : '';
        return '<span class="cand ' + cls + '">' + esc(nameOf(p)) + '</span>';
      }).join('');
      if (!cand.length) chips = '<span class="cand out" style="font-style:italic">无候选</span>';
      var more = ordered.length > LIMIT && !expanded
        ? '<button class="cand-more" type="button" data-act="expand" data-goal="' + gi + '">+' + (ordered.length - LIMIT) + '</button>'
        : '';
      var note;
      if (assigned >= 0) note = '▲ ' + esc(nameOf(assigned));
      else if (st.state === 'prereq') note = avail.length + ' 可用';
      else note = avail.length + ' / ' + cand.length + ' 可用';
      return '<div class="slot" data-short="' + shortHere + '">' +
        '<div class="slot-head"><span>槽 ' + (si + 1) + '</span><span class="slot-note">' + note + '</span></div>' +
        '<div class="cand-list">' + chips + more + '</div>' +
        '</div>';
    }).join('');

    var reasons = '';
    if (st.state === 'prereq') {
      var miss = st.missing.map(function (r) {
        return '<span class="req-chip no">' + esc(state.game.goals[r].id) + '</span>';
      }).join(' ');
      reasons += '<div class="reasons"><div class="reason-line"><span class="lead">未完成前置</span>' +
        '<span class="why">' + miss + '</span></div></div>';
    } else if (st.state === 'slot') {
      var c = st.conflict;
      var lines = [];
      if (c.kind === 'empty') {
        var slotNames = c.slots.map(function (si) { return '槽 ' + (si + 1); }).join('、');
        lines.push('<div class="reason-line"><span class="lead">无人可上</span><span class="why">' +
          esc(slotNames) + ' 在当前子集中没有可用玩家</span></div>');
      } else if (c.kind === 'hall') {
        var names = c.players.map(function (p) { return esc(nameOf(p)); }).join('、');
        var sl = c.slots.map(function (si) { return '槽 ' + (si + 1); }).join('、');
        lines.push('<div class="reason-line"><span class="lead">人数不足</span><span class="why">' +
          esc(sl) + ' 合计只有 ' + names + ' 可用，无法互异分配（缺 ' + c.deficit + ' 人）</span></div>');
      }
      reasons = '<div class="reasons">' + lines.join('') + '</div>';
    } else if (st.state === 'done') {
      reasons = '<div class="reasons"><div class="reason-line"><span class="lead">已分配</span><span class="why">' +
        (st.assignment || []).map(function (p, si) {
          return '槽 ' + (si + 1) + ' · ' + esc(nameOf(p));
        }).join('　') + '</span></div></div>';
    }

    var actions =
      '<button class="btn ghost" type="button" data-act="single" data-goal="' + gi + '">单独核算</button>' +
      '<button class="btn ghost" type="button" data-act="edit" data-goal="' + gi + '">' + (editing ? '收起编辑' : '编辑') + '</button>';

    var editor = editing ? editorHTML(gi) : '';

    return '<article class="goal" data-state="' + stateName + '" data-goal-card="' + gi + '" data-single="' + single + '">' +
      '<div class="goal-top">' +
        '<div class="goal-id"><span class="state-dot"></span><h3>' + esc(g.id) +
          '<span class="score ' + (g.score < 0 ? 'neg' : '') + '">' + signedNum(g.score) + '</span>' +
        '</h3></div>' +
        '<div class="goal-actions">' + actions + '</div>' +
      '</div>' +
      '<div class="goal-meta"><span class="pill ' + stateName + '">' + pillText + '</span>' + reqHTML + '</div>' +
      '<div class="slots">' + (g.slots.length ? slotsHTML : '<div class="empty-note">无槽位，任何子集都可直接完成</div>') + '</div>' +
      reasons +
      editor +
    '</article>';
  }

  function editorHTML(gi) {
    var g = state.game.goals[gi];
    var players = state.game.players;
    var slotsHTML = g.slots.map(function (cand, si) {
      var chips = cand.map(function (p) {
        return '<span class="ecand">' + esc(players[p]) +
          '<button class="rm" type="button" data-act="rm-cand" data-goal="' + gi + '" data-slot="' + si + '" data-player="' + p + '" aria-label="移除 ' + esc(players[p]) + '">×</button></span>';
      }).join('');
      var options = players.map(function (name, p) {
        if (cand.indexOf(p) >= 0) return '';
        return '<option value="' + p + '">' + esc(name) + '</option>';
      }).join('');
      var add = options
        ? '<select class="addsel" data-addsel-goal="' + gi + '" data-addsel-slot="' + si + '" aria-label="为槽 ' + (si + 1) + ' 添加候选">' + options + '</select>' +
          '<button class="btn ghost" type="button" data-act="add-cand" data-goal="' + gi + '" data-slot="' + si + '">添加</button>'
        : '<span class="slot-note">全部玩家已在候选中</span>';
      return '<div class="eslot">' +
        '<div class="eslot-head"><span class="name">槽 ' + (si + 1) + '</span>' +
          '<button class="btn ghost" type="button" data-act="rm-slot" data-goal="' + gi + '" data-slot="' + si + '">移除槽</button></div>' +
        '<div class="cand-list">' + (chips || '<span class="slot-note">还没有候选玩家</span>') + '</div>' +
        '<div class="cand-list">' + add + '</div>' +
      '</div>';
    }).join('');

    return '<div class="editor" data-editor="' + gi + '">' +
      '<div class="editor-row"><span class="editor-label">目标分数</span>' +
        '<input class="score-input" type="number" step="1" value="' + g.score + '" data-score-goal="' + gi + '" aria-label="目标 ' + esc(g.id) + ' 的分数">' +
        '<span class="slot-note">有符号整数，只计一次</span></div>' +
      slotsHTML +
      (g.slots.length < E.MAX_SLOTS
        ? '<div class="editor-foot"><button class="btn ghost" type="button" data-act="add-slot" data-goal="' + gi + '">+ 添加槽位</button></div>'
        : '<div class="editor-foot"><span class="slot-note">已达每目标 4 槽上限</span></div>') +
    '</div>';
  }

  function renderBoard(states) {
    var counts = { all: states.length, done: 0, prereq: 0, slot: 0 };
    states.forEach(function (s) { counts[s.state]++; });
    var btns = $('filterBar').querySelectorAll('[data-filter]');
    for (var i = 0; i < btns.length; i++) {
      var f = btns[i].getAttribute('data-filter');
      btns[i].setAttribute('aria-pressed', String(state.filter === f));
      var n = btns[i].querySelector('.n');
      if (n) n.textContent = counts[f];
    }

    var html = '';
    for (var gi = 0; gi < state.game.goals.length; gi++) {
      var st = states[gi];
      if (state.filter !== 'all' && st.state !== state.filter) continue;
      html += goalCardHTML(gi, st);
    }
    if (!html) {
      html = '<div class="card" style="padding:28px;text-align:center;color:var(--muted);font-size:13px">' +
        (state.filter === 'done' ? '当前子集没有已通过的目标。' : '当前子集没有卡在这一类的原因。') + '</div>';
    }
    $('goalsList').innerHTML = html;
  }

  /* ---------------- 渲染：贡献账 ---------------- */

  function renderLedger(data, states) {
    var segBtns = $('modeSeg').querySelectorAll('button');
    for (var i = 0; i < segBtns.length; i++) {
      segBtns[i].setAttribute('aria-pressed', String(segBtns[i].getAttribute('data-mode') === state.mode.kind));
    }
    var goalWrap = $('goalPickWrap');
    if (state.mode.kind === 'goal') {
      goalWrap.hidden = false;
      $('goalPick').value = String(state.mode.index);
    } else {
      goalWrap.hidden = true;
    }

    var body = $('ledgerBody');
    if (data.empty) {
      body.innerHTML = '<div class="ledger-empty">选择至少一名参战玩家，<br>贡献账会按全部加入顺序的边际平均实时核算。</div>';
      $('ledgerFoot').innerHTML = '';
      $('ledgerHeadSub').textContent = '尚未选择参战玩家';
      return;
    }

    var rows = data.rows.slice().sort(function (a, b) {
      var d = num(b.frac) - num(a.frac);
      return d !== 0 ? d : a.p - b.p;
    });
    var maxAbs = 0;
    rows.forEach(function (r) { maxAbs = Math.max(maxAbs, Math.abs(num(r.frac))); });
    if (maxAbs === 0) maxAbs = 1;

    body.innerHTML = '<div class="ledger-rows">' + rows.map(function (r, idx) {
      var x = num(r.frac);
      var w = Math.abs(x) / maxAbs * 50;
      var left = x >= 0 ? 50 : 50 - w;
      var fill = '<span class="fill ' + (x < 0 ? 'neg' : '') + '" style="left:' + left.toFixed(2) + '%;width:' + Math.max(w, 0.4).toFixed(2) + '%"></span>';
      return '<div class="ledger-row">' +
        '<div class="lr-top"><span class="lr-name"><span class="rank">' + (idx + 1) + '</span>' + esc(state.game.players[r.p]) + '</span>' +
        '<span class="lr-frac ' + (x < 0 ? 'neg' : '') + '">' + esc(E.fracStr(r.frac)) + '</span></div>' +
        '<div class="lr-bottom"><div class="bar">' + fill + '<span class="zero"></span></div>' +
        '<span class="lr-dec">' + esc(decStr(r.frac)) + '</span></div>' +
      '</div>';
    }).join('') + '</div>';

    var totalV = state.v[selectedMask()];
    var foot = '<div class="sumline"><span>贡献合计</span><strong>' + esc(E.fracStr(data.total)) +
      ' <span style="color:var(--muted);font-weight:400">≈ ' + esc(decStr(data.total)) + '</span></strong></div>' +
      '<div class="sumline" style="margin-top:2px"><span>当前子集总分</span><strong>' + signedNum(totalV) + '</strong></div>';
    if (state.mode.kind === 'goal') {
      var gm = state.game.goals[state.mode.index];
      foot += '<div class="footnote">单目标口径只核算「' + esc(gm.id) + '」的 ' + signedNum(gm.score) + ' 分，合计等于该目标分数乘以可完成方式下的边际平均。</div>';
    } else if (state.v[0] !== 0) {
      foot += '<div class="footnote">空集也有 ' + signedNum(state.v[0]) + ' 分（来自零槽目标），因此贡献合计 = 子集总分 − 空集分。</div>';
    } else {
      foot += '<div class="footnote">贡献合计等于当前子集总分；每个通过的目标只计一次其分数。</div>';
    }
    foot += '<div class="footnote">精确分数 = 边际之和 ÷ ' + state.selected.length + '!；本次核算 ' +
      state.lastComputeMs.toFixed(0) + ' ms。</div>';
    $('ledgerFoot').innerHTML = foot;

    $('ledgerHeadSub').textContent = state.mode.kind === 'goal'
      ? '只取「' + state.game.goals[state.mode.index].id + '」的分，同样对全部顺序取边际平均'
      : '对 ' + state.selected.length + ' 名参战玩家的全部加入顺序取边际平均';
    if (state.mode.kind === 'goal' && !E.bitSet(state.comp[state.mode.index], selectedMask())) {
      var warn = document.createElement('div');
      warn.className = 'footnote';
      warn.style.margin = '0 15px 10px';
      warn.style.padding = '7px 10px';
      warn.style.border = '1px solid var(--warn-line)';
      warn.style.background = 'var(--warn-wash)';
      warn.style.borderRadius = '8px';
      warn.textContent = '当前子集无法完成该目标，单目标贡献全为 0。';
      body.querySelector('.ledger-rows').after(warn);
    }
  }

  function renderGoalPick() {
    $('goalPick').innerHTML = state.game.goals.map(function (g, gi) {
      return '<option value="' + gi + '">' + esc(g.id) + '（' + signedNum(g.score) + '）</option>';
    }).join('');
  }

  /* ---------------- 总渲染 ---------------- */

  function renderAll() {
    var states = goalStates();
    renderSummary(states);
    renderRoster();
    renderBoard(states);
    var data = computeContributions();
    renderLedger(data, states);
    renderGoalPick();
    if (state.mode.kind === 'goal') $('goalPick').value = String(state.mode.index);
  }

  function refresh() {
    try {
      renderAll();
    } catch (e) {
      console.error(e);
      showToast('渲染失败：' + e.message);
    }
  }

  /* ---------------- 导入 ---------------- */

  function applyRaw(raw, label, fromDialog) {
    var game, topo;
    try {
      game = E.parseGame(raw);
      topo = E.topoOrder(game);
    } catch (e) {
      importFail(e.message, fromDialog);
      return false;
    }
    if (topo.cycle) {
      importFail('前置目标成环：' + topo.cycle.join(' → '), fromDialog, topo.cycle);
      return false;
    }
    state.raw = clone(raw);
    state.sampleLabel = label || '';
    state.selected = game.players.map(function (_, i) { return i; });
    state.mode = { kind: 'total' };
    state.filter = 'all';
    state.expanded.clear();
    state.editing.clear();
    try {
      rebuild();
    } catch (e) {
      importFail(e.message, fromDialog, e.cycle);
      return false;
    }
    hideAlert();
    renderAll();
    showToast('已载入 ' + (label || '数据'));
    return true;
  }

  function importFail(msg, fromDialog, cycle) {
    if (fromDialog) setImportError(msg);
    if (cycle) showAlert(cycle); else showAlertMessage(msg);
  }

  function showAlert(cycle) {
    var el = $('alert');
    $('alertBody').innerHTML = '<strong>前置目标成环</strong>，本次导入未生效，已保留上次结果。' +
      '<div class="cycle-path">' + cycle.map(esc).join(' → ') + '</div>';
    el.hidden = false;
  }

  function showAlertMessage(msg) {
    var el = $('alert');
    $('alertBody').innerHTML = '<strong>导入失败</strong>：' + esc(msg) + '。已保留上次结果。';
    el.hidden = false;
  }

  function hideAlert() { $('alert').hidden = true; }

  /* ---------------- 编辑 ---------------- */

  function commitEdit(mutator) {
    var backup = clone(state.raw);
    try {
      mutator(state.raw);
      rebuild();
      renderAll();
    } catch (e) {
      state.raw = backup;
      try { rebuild(); } catch (e2) { /* ignore */ }
      renderAll();
      showToast(e.message || '编辑未生效');
    }
  }

  function rawGoal(gi) { return state.raw.goals[gi]; }
  function slotCandidates(gi, si) { return rawGoal(gi).slots[si]; }

  function addCandidate(gi, si) {
    var sel = document.querySelector('[data-addsel-goal="' + gi + '"][data-addsel-slot="' + si + '"]');
    if (!sel || sel.value === '') return;
    var p = Number(sel.value);
    var name = state.raw.players[p];
    commitEdit(function (raw) {
      var list = raw.goals[gi].slots[si];
      if (list.indexOf(name) < 0) list.push(name);
    });
  }

  function removeCandidate(gi, si, p) {
    var name = state.game.players[p];
    commitEdit(function (raw) {
      var list = raw.goals[gi].slots[si];
      var idx = list.indexOf(name);
      if (idx >= 0) list.splice(idx, 1);
    });
  }

  function addSlot(gi) {
    commitEdit(function (raw) {
      if (raw.goals[gi].slots.length >= E.MAX_SLOTS) throw new Error('每目标最多 4 个槽');
      raw.goals[gi].slots.push([]);
    });
  }

  function removeSlot(gi, si) {
    commitEdit(function (raw) {
      raw.goals[gi].slots.splice(si, 1);
    });
  }

  function setScore(gi, value) {
    var n = Number(value);
    if (!Number.isInteger(n)) { showToast('分数必须是整数'); renderAll(); return; }
    commitEdit(function (raw) { raw.goals[gi].score = n; });
  }

  /* ---------------- 导出 ---------------- */

  function exportPayload() {
    var data = computeContributions();
    var rows = data.rows.slice().sort(function (a, b) { return num(b.frac) - num(a.frac); });
    var mask = selectedMask();
    var completed = [];
    state.game.goals.forEach(function (g, gi) {
      if (E.bitSet(state.comp[gi], mask)) completed.push(g.id);
    });
    var out = {
      subset: state.selected.slice().sort(function (a, b) { return a - b; }).map(function (p) { return state.game.players[p]; }),
      subsetScore: state.v[mask],
      completedGoals: completed,
      mode: state.mode.kind === 'goal'
        ? { kind: 'goal', goal: state.game.goals[state.mode.index].id, goalScore: state.game.goals[state.mode.index].score }
        : { kind: 'total' },
      contributions: rows.map(function (r) {
        return { player: state.game.players[r.p], fraction: E.fracStr(r.frac), value: Number(num(r.frac).toFixed(8)) };
      }),
      contributionTotal: { fraction: E.fracStr(data.total), value: Number(num(data.total).toFixed(8)) },
    };
    return out;
  }

  function exportText(fmt) {
    var payload = exportPayload();
    if (fmt === 'json') return JSON.stringify(payload, null, 2);
    var lines = [];
    lines.push('# 参战玩家,' + payload.subset.length + ' 人');
    lines.push('# 当前子集总分,' + payload.subsetScore);
    lines.push('# 核算模式,' + (payload.mode.kind === 'goal' ? '单目标 ' + payload.mode.goal : '总贡献'));
    lines.push('player,fraction,value');
    payload.contributions.forEach(function (c) {
      lines.push([csvCell(c.player), c.fraction, c.value].join(','));
    });
    lines.push('# 贡献合计,' + payload.contributionTotal.fraction);
    return lines.join('\n');
  }

  function csvCell(s) {
    s = String(s);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  var exportFmt = 'json';

  function renderExport() {
    $('exportText').value = exportText(exportFmt);
    var segBtns = $('exportSeg').querySelectorAll('button');
    for (var i = 0; i < segBtns.length; i++) {
      segBtns[i].setAttribute('aria-pressed', String(segBtns[i].getAttribute('data-fmt') === exportFmt));
    }
  }

  /* ---------------- 对话框 / 提示 ---------------- */

  function setImportError(msg) {
    var el = $('importErr');
    if (!msg) { el.hidden = true; el.textContent = ''; return; }
    el.hidden = false;
    el.textContent = msg;
  }

  function openDialog(id) {
    var d = $(id);
    if (typeof d.showModal === 'function') d.showModal();
    else d.setAttribute('open', '');
  }
  function closeDialog(id) {
    var d = $(id);
    if (typeof d.close === 'function') d.close();
    else d.removeAttribute('open');
  }

  var toastTimer = null;
  function showToast(msg) {
    var t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, 2200);
  }

  function copyText(text, textarea) {
    function fallback() {
      try {
        textarea.focus();
        textarea.select();
        showToast('已全选，请按 Ctrl/Cmd+C 复制');
      } catch (e) {
        showToast('复制失败，请手动选择文本');
      }
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        showToast('已复制到剪贴板');
      }).catch(fallback);
    } else {
      fallback();
    }
  }

  /* ---------------- 事件 ---------------- */

  function bind() {
    $('rosterChips').addEventListener('click', function (e) {
      var chip = e.target.closest('[data-player]');
      if (!chip) return;
      var p = Number(chip.getAttribute('data-player'));
      var idx = state.selected.indexOf(p);
      if (idx >= 0) state.selected.splice(idx, 1);
      else state.selected.push(p);
      refresh();
    });

    $('btnAll').addEventListener('click', function () {
      state.selected = state.game.players.map(function (_, i) { return i; });
      refresh();
    });
    $('btnNone').addEventListener('click', function () {
      state.selected = [];
      refresh();
    });

    $('filterBar').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-filter]');
      if (!btn) return;
      state.filter = btn.getAttribute('data-filter');
      renderAll();
    });

    $('goalsList').addEventListener('click', function (e) {
      var el = e.target.closest('[data-act]');
      if (!el) return;
      var act = el.getAttribute('data-act');
      var gi = Number(el.getAttribute('data-goal'));
      if (act === 'expand') {
        if (state.expanded.has(gi)) state.expanded.delete(gi); else state.expanded.add(gi);
        renderAll();
      } else if (act === 'edit') {
        if (state.editing.has(gi)) state.editing.delete(gi); else state.editing.add(gi);
        renderAll();
      } else if (act === 'single') {
        state.mode = { kind: 'goal', index: gi };
        state.editing.delete(gi);
        renderAll();
        var ledger = $('ledger');
        if (ledger && ledger.getBoundingClientRect) {
          var r = ledger.getBoundingClientRect();
          if (r.top < 0 || r.top > window.innerHeight) ledger.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      } else if (act === 'add-cand') {
        addCandidate(gi, Number(el.getAttribute('data-slot')));
      } else if (act === 'rm-cand') {
        removeCandidate(gi, Number(el.getAttribute('data-slot')), Number(el.getAttribute('data-player')));
      } else if (act === 'add-slot') {
        addSlot(gi);
      } else if (act === 'rm-slot') {
        removeSlot(gi, Number(el.getAttribute('data-slot')));
      }
    });

    $('goalsList').addEventListener('change', function (e) {
      var input = e.target.closest('[data-score-goal]');
      if (input) setScore(Number(input.getAttribute('data-score-goal')), input.value);
    });

    $('modeSeg').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-mode]');
      if (!btn) return;
      var mode = btn.getAttribute('data-mode');
      if (mode === 'total') state.mode = { kind: 'total' };
      else state.mode = { kind: 'goal', index: Number($('goalPick').value || 0) };
      renderAll();
    });

    $('goalPick').addEventListener('change', function () {
      state.mode = { kind: 'goal', index: Number($('goalPick').value) };
      renderAll();
    });

    $('btnImport').addEventListener('click', function () {
      setImportError('');
      $('importText').value = JSON.stringify(state.raw, null, 2);
      openDialog('importDlg');
    });

    $('btnExport').addEventListener('click', function () {
      exportFmt = 'json';
      renderExport();
      openDialog('exportDlg');
    });

    $('importFile').addEventListener('change', function (e) {
      var f = e.target.files && e.target.files[0];
      if (!f) return;
      var reader = new FileReader();
      reader.onload = function () { $('importText').value = String(reader.result); setImportError(''); };
      reader.onerror = function () { setImportError('读取文件失败'); };
      reader.readAsText(f);
    });

    $('btnSampleRaid').addEventListener('click', function () {
      $('importText').value = JSON.stringify(SAMPLES.raid, null, 2);
      setImportError('');
    });
    $('btnSampleDemo').addEventListener('click', function () {
      $('importText').value = JSON.stringify(SAMPLES.demo, null, 2);
      setImportError('');
    });

    $('btnApplyImport').addEventListener('click', function () {
      var text = $('importText').value;
      var parsed;
      try { parsed = JSON.parse(text); }
      catch (err) {
        setImportError('JSON 解析失败：' + err.message);
        return;
      }
      if (applyRaw(parsed, '导入的数据', true)) closeDialog('importDlg');
    });

    $('exportSeg').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-fmt]');
      if (!btn) return;
      exportFmt = btn.getAttribute('data-fmt');
      renderExport();
    });

    $('btnCopyExport').addEventListener('click', function () {
      var ta = $('exportText');
      copyText(ta.value, ta);
    });

    $('alertClose').addEventListener('click', hideAlert);

    var closers = document.querySelectorAll('[data-close]');
    for (var i = 0; i < closers.length; i++) {
      closers[i].addEventListener('click', function () {
        closeDialog(this.getAttribute('data-close'));
      });
    }
    ['importDlg', 'exportDlg'].forEach(function (id) {
      var d = $(id);
      d.addEventListener('click', function (e) {
        if (e.target === d) closeDialog(id);
      });
    });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { hideAlert(); }
    });
  }

  /* ---------------- 启动 ---------------- */

  function init() {
    try {
      rebuild();
    } catch (e) {
      showAlertMessage(e.message);
      return;
    }
    state.selected = state.game.players.map(function (_, i) { return i; });
    bind();
    renderAll();
  }

  init();
})();
