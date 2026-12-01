/*!
 * Affix Ticket Foundry —— 页面控制器（经典脚本，依赖 window.AffixEngine）
 * 所有计算都在 src/engine.js；本文件只负责状态、渲染与交互。
 */
(function () {
  'use strict';
  var E = window.AffixEngine;
  if (!E) { console.error('AffixEngine 未加载'); return; }

  /* ---------------- 状态 ---------------- */

  var state = {
    ds: null,
    form: {
      pickMin: '2', pickMax: '2',
      pointsMin: '2', pointsMax: '5',
      require: ['花纹'],
      locked: [], disabled: []
    },
    ticket: '5',
    result: null,
    query: null,
    alertErrors: []
  };

  var recomputeTimer = null;
  var recomputeSeq = 0;

  /* ---------------- DOM 快捷方式 ---------------- */

  function $(id) { return document.getElementById(id); }
  function el(tag, cls, html) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (html !== undefined) n.innerHTML = html;
    return n;
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function nextFrame() {
    return new Promise(function (resolve) { setTimeout(resolve, 24); });
  }

  /* ---------------- 数据集载入 / 重置 ---------------- */

  function loadObject(raw, sourceName) {
    var parsed = E.parseDataset(raw, sourceName);
    if (!parsed.ok) {
      showAlert(parsed.errors);
      return false;
    }
    state.ds = parsed.data;
    var c = parsed.data.conditionsFromRaw;
    state.form = {
      pickMin: String(c.pickMin),
      pickMax: String(c.pickMax),
      pointsMin: String(c.pointsMin),
      pointsMax: String(c.pointsMax),
      require: c.require.slice(),
      locked: c.locked.slice(),
      disabled: c.disabled.slice()
    };
    state.ticket = $('ticketInput') ? $('ticketInput').value : '';
    // 票号输入框保留用户当前值；首次载入样例时给一个可看的 5
    if (!$('ticketInput').value) $('ticketInput').value = '5';
    state.ticket = $('ticketInput').value;

    syncFormInputs();
    renderChips();
    renderPalette();
    renderAffixList();
    renderLockedField();
    hideAlert();
    $('emptyState').hidden = true;
    if (parsed.warnings && parsed.warnings.length) {
      showAlert(parsed.warnings.map(function (w) { return { code: 'warning', message: w, targets: [] }; }), true);
    }
    void recompute();
    return true;
  }

  function loadSample() {
    // 自包含构建（web/index.html）已内嵌与 samples/affix-tickets.json 逐字一致的副本，
    // 优先使用它：file:// 直开、服务器以 web/ 为根时都能立即载入且无 404 噪声。
    if (window.AFFIX_SAMPLE_DATA) {
      loadObject(window.AFFIX_SAMPLE_DATA, 'samples/affix-tickets.json（内置副本）');
      return;
    }
    // 仅在使用未内嵌样例的源码页面时，才经 HTTP 读取仓库样例。
    fetch('samples/affix-tickets.json', { cache: 'no-store' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (raw) { loadObject(raw, 'samples/affix-tickets.json'); })
      .catch(function () {
        showAlert([{ code: 'load-failed', message: '样例载入失败：请用「导入 JSON」选择 samples/affix-tickets.json', targets: [{ kind: 'import' }] }]);
      });
  }

  function resetAll() {
    state.ds = null;
    state.result = null;
    state.query = null;
    state.alertErrors = [];
    state.form = { pickMin: '2', pickMax: '2', pointsMin: '2', pointsMax: '5', require: ['花纹'], locked: [], disabled: [] };
    state.ticket = '';
    $('ticketInput').value = '';
    syncFormInputs();
    renderChips();
    renderPalette();
    renderAffixList();
    renderLockedField();
    hideAlert();
    $('emptyState').hidden = false;
    $('noSolution').hidden = true;
    $('lookupPanel').hidden = false;
    $('totalTickets').textContent = '—';
    $('statsItems').textContent = '—';
    $('statsMs').textContent = '—';
    $('computeMeta').textContent = '';
    $('lookupResult').innerHTML = '<p class="hint">导入数据后，输入票号即可查验。</p>';
    $('witnessText').value = '';
  }

  function handleFile(file) {
    if (!file) return;
    var name = file.name || '导入文件';
    if (!/\.json$/i.test(name) && file.type && file.type.indexOf('json') === -1) {
      // 仍尝试解析，很多环境下 file.type 为空
    }
    file.text().then(function (text) {
      var raw;
      try { raw = JSON.parse(text); }
      catch (e) {
        showAlert([{ code: 'bad-json', message: '文件 ' + name + ' 不是合法 JSON：' + e.message, targets: [{ kind: 'import' }] }]);
        return;
      }
      loadObject(raw, name);
    }).catch(function (e) {
      showAlert([{ code: 'read-failed', message: '读取文件失败：' + e.message, targets: [{ kind: 'import' }] }]);
    });
  }

  /* ---------------- 表单同步与标签 ---------------- */

  var FIELD_KEYS = ['pickMin', 'pickMax', 'pointsMin', 'pointsMax'];
  // 条件键（引擎/状态用复数 points*）到 DOM 输入框 id（验收钩子 #pointMin/#pointMax）的映射
  var FIELD_INPUT_ID = {
    pickMin: 'pickMin', pickMax: 'pickMax',
    pointsMin: 'pointMin', pointsMax: 'pointMax'
  };
  function fieldNode(key) { return $(FIELD_INPUT_ID[key] || key); }

  function syncFormInputs() {
    FIELD_KEYS.forEach(function (k) { var n = fieldNode(k); if (n) n.value = state.form[k]; });
    var ti = $('requireInput'); if (ti) ti.value = '';
  }

  function renderChips() {
    var box = $('requireChips');
    box.innerHTML = '';
    state.form.require.forEach(function (tag) {
      var b = el('button', 'chip');
      b.type = 'button';
      b.dataset.tag = tag;
      b.setAttribute('aria-label', '移除必备标签 ' + tag);
      b.appendChild(document.createTextNode(tag));
      var x = el('span', 'chip-x', '×');
      x.setAttribute('aria-hidden', 'true');
      b.appendChild(x);
      b.addEventListener('click', function () {
        state.form.require = state.form.require.filter(function (t) { return t !== tag; });
        renderChips(); renderPalette(); scheduleRecompute();
      });
      box.appendChild(b);
    });
  }

  function renderPalette() {
    var box = $('tagPalette');
    box.innerHTML = '';
    if (!state.ds) return;
    state.ds.tagNames.forEach(function (tag) {
      if (state.form.require.indexOf(tag) !== -1) return;
      var b = el('button', 'palette-tag', '+ ' + esc(tag));
      b.type = 'button';
      b.addEventListener('click', function () { addRequireTag(tag); });
      box.appendChild(b);
    });
  }

  function addRequireTag(tag) {
    tag = String(tag || '').trim();
    if (!tag) return;
    if (state.form.require.indexOf(tag) === -1) state.form.require.push(tag);
    renderChips(); renderPalette();
    $('requireInput').value = '';
    scheduleRecompute();
  }

  /* ---------------- 词缀列表（家族分组；组内按词缀编号） ---------------- */

  function renderAffixList() {
    var list = $('affixList');
    list.innerHTML = '';
    if (!state.ds) return;

    state.ds.families.forEach(function (fam) {
      var block = el('section', 'family-block');
      block.dataset.familyId = String(fam.id);

      var head = el('header', 'family-head');
      var title = el('span', 'family-title');
      title.innerHTML = '家族 <span class="fid">#' + esc(fam.id) + '</span>';
      var rule = el('span', 'family-rule', '每家族至多选 1 条 · ' + fam.affixes.length + ' 条词缀');
      head.appendChild(title); head.appendChild(rule);
      block.appendChild(head);

      var ul = el('ul', 'affix-list');
      ul.style.gap = '0';
      fam.affixes.forEach(function (a) {
        var li = el('li', 'affix-row');
        li.dataset.affixId = String(a.id);

        var actions = el('div', 'row-actions');
        var lockBtn = el('button', 'act-btn lock', '锁定');
        lockBtn.type = 'button';
        lockBtn.dataset.act = 'lock';
        lockBtn.dataset.id = String(a.id);
        lockBtn.setAttribute('aria-pressed', 'false');
        lockBtn.setAttribute('aria-label', '锁定词缀 #' + a.id + ' ' + a.name + '（强制入选）');
        var disBtn = el('button', 'act-btn disable', '禁用');
        disBtn.type = 'button';
        disBtn.dataset.act = 'disable';
        disBtn.dataset.id = String(a.id);
        disBtn.setAttribute('aria-pressed', 'false');
        disBtn.setAttribute('aria-label', '禁用词缀 #' + a.id + ' ' + a.name + '（不得入选）');
        actions.appendChild(lockBtn); actions.appendChild(disBtn);

        var gid = el('div', 'row-id');
        gid.innerHTML = '<span class="gid">#' + a.id + '</span>';

        var main = el('div', 'row-main');
        var line1 = el('div', 'row-line1');
        line1.appendChild(el('span', 'aname', esc(a.name)));
        line1.appendChild(el('span', 'badge pts', a.points + ' 点'));
        line1.appendChild(el('span', 'badge weight', '权重 ' + a.weightNumber));
        if (a.tags.length) {
          var tags = el('span', 'row-tags');
          a.tags.forEach(function (t) { tags.appendChild(el('span', 'rtag', esc(t))); });
          line1.appendChild(tags);
        }
        main.appendChild(line1);

        var inc = el('div', 'affix-inclusion');
        inc.innerHTML =
          '<span class="num" data-num-id="' + a.id + '">—</span>' +
          '<span class="num-label">入选票数（分子）</span>' +
          '<span class="num-share" data-share-id="' + a.id + '">—</span>';

        li.appendChild(actions);
        li.appendChild(gid);
        li.appendChild(main);
        li.appendChild(inc);
        ul.appendChild(li);
      });
      block.appendChild(ul);
      list.appendChild(block);
    });
    syncRowControlStates(null);
    renderLockedField();
  }

  function syncRowControlStates(errorAffixIds) {
    var rows = document.querySelectorAll('.affix-row');
    rows.forEach(function (row) {
      var id = Number(row.dataset.affixId);
      var locked = state.form.locked.indexOf(id) !== -1;
      var disabled = state.form.disabled.indexOf(id) !== -1;
      var lockBtn = row.querySelector('[data-act="lock"]');
      var disBtn = row.querySelector('[data-act="disable"]');
      if (lockBtn) {
        lockBtn.classList.toggle('is-active', locked);
        lockBtn.setAttribute('aria-pressed', locked ? 'true' : 'false');
        lockBtn.textContent = locked ? '已锁定' : '锁定';
      }
      if (disBtn) {
        disBtn.classList.toggle('is-active', disabled);
        disBtn.setAttribute('aria-pressed', disabled ? 'true' : 'false');
        disBtn.textContent = disabled ? '已禁用' : '禁用';
      }
      row.classList.toggle('is-disabled', disabled);
      var hasError = errorAffixIds && errorAffixIds.has(id);
      row.classList.toggle('row-error', !!hasError);
      if (lockBtn) lockBtn.classList.toggle('ctrl-error', !!hasError);
      if (disBtn) disBtn.classList.toggle('ctrl-error', !!hasError);
    });
  }

  function renderLockedField() {
    var box = $('lockedField');
    if (!box) return;
    box.innerHTML = '';
    if (!state.form.locked.length) {
      box.classList.remove('has-locks');
      box.textContent = '锁定项：无。点击词缀行的「锁定」可强制该词缀进入每一件合法整件；同一家族最多锁定一条（否则互斥报错并定位）。';
      return;
    }
    box.classList.add('has-locks');
    box.appendChild(document.createTextNode('锁定项（强制入选）：'));
    state.form.locked.forEach(function (id) {
      var a = state.ds && state.ds.affixById.get(id);
      var tag = el('span', 'lf-tag', '#' + id + (a ? ' ' + a.name : ''));
      box.appendChild(tag);
    });
    if (state.form.disabled.length) {
      box.appendChild(document.createTextNode('　禁用项：' + state.form.disabled.map(function (id) {
        var a = state.ds && state.ds.affixById.get(id);
        return '#' + id + (a ? ' ' + a.name : '');
      }).join('、')));
    }
  }

  /* ---------------- 告警与错误定位 ---------------- */

  function showAlert(errors, isWarning) {
    state.alertErrors = errors || [];
    var box = $('alertBox');
    box.innerHTML = '';
    var title = el('div', 'alert-title',
      (isWarning ? '⚠ 导入提示' : '⚠ 条件有误，已停止计算，请按定位修改'));
    box.appendChild(title);
    var ul = el('ul');
    (errors || []).forEach(function (err, i) {
      var li = el('li');
      li.appendChild(el('span', null, esc(err.message || JSON.stringify(err))));
      var targets = err.targets || [];
      if (targets.length) {
        var btn = el('button', 'locate-btn', '定位 →');
        btn.type = 'button';
        btn.addEventListener('click', function () { locateTargets(targets); });
        li.appendChild(btn);
      }
      ul.appendChild(li);
    });
    box.appendChild(ul);
    box.classList.add('show');

    // 互斥锁定：按验收约定把焦点送到锁定栏字段
    if ((errors || []).some(function (e) { return e.code === 'lock-mutex'; })) {
      var lf = $('lockedField');
      if (lf) { try { lf.focus(); } catch (_) {} lf.classList.add('flash-target'); setTimeout(function () { lf.classList.remove('flash-target'); }, 1400); }
    }
  }

  function hideAlert() {
    state.alertErrors = [];
    var box = $('alertBox');
    box.classList.remove('show');
    box.innerHTML = '';
    document.querySelectorAll('.invalid').forEach(function (n) { n.classList.remove('invalid'); });
    syncRowControlStates(null);
  }

  function applyErrorMarks(errors) {
    document.querySelectorAll('[data-field]').forEach(function (n) { n.classList.remove('invalid'); });
    var affixIds = new Set();
    (errors || []).forEach(function (err) {
      (err.targets || []).forEach(function (t) {
        if (t.kind === 'field' && t.field) {
          var node = document.querySelector('[data-field="' + t.field + '"]');
          if (node) node.classList.add('invalid');
        }
        if ((t.kind === 'affix' || t.kind === 'affix-id') && t.id != null) affixIds.add(Number(t.id));
      });
    });
    syncRowControlStates(affixIds);
  }

  function locateTargets(targets) {
    for (var i = 0; i < targets.length; i++) {
      var t = targets[i];
      var node = null;
      if (t.kind === 'field') {
        var idMap = { pickMin: 'pickMin', pickMax: 'pickMax', pointsMin: 'pointMin', pointsMax: 'pointMax', ticket: 'ticketInput', require: 'requireInput' };
        node = $(idMap[t.field] || t.field);
      } else if (t.kind === 'affix') {
        node = document.querySelector('.affix-row[data-affix-id="' + t.id + '"]');
      } else if (t.kind === 'family') {
        node = document.querySelector('.family-block[data-family-id="' + t.id + '"]');
      }
      if (node) {
        node.scrollIntoView({ behavior: 'smooth', block: 'center' });
        var flashTarget = node.closest('.affix-row') || node;
        flashTarget.classList.remove('flash-target');
        void flashTarget.offsetWidth;
        flashTarget.classList.add('flash-target');
        if (typeof node.focus === 'function' && (node.tagName === 'INPUT' || node.tagName === 'BUTTON' || node.tabIndex >= 0)) {
          try { node.focus({ preventScroll: true }); } catch (_) { node.focus(); }
        }
        return;
      }
    }
    $('alertBox').scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  /* ---------------- 计算与渲染结果 ---------------- */

  function scheduleRecompute() {
    if (recomputeTimer) clearTimeout(recomputeTimer);
    recomputeTimer = setTimeout(function () { void recompute(); }, 70);
  }

  async function recompute() {
    var seq = ++recomputeSeq;
    setComputing(true);
    await nextFrame();
    if (seq !== recomputeSeq) return;
    try {
      if (!state.ds) { resetAll(); return; }
      var input = {
        pickMin: state.form.pickMin,
        pickMax: state.form.pickMax,
        pointsMin: state.form.pointsMin,
        pointsMax: state.form.pointsMax,
        require: state.form.require.slice(),
        locked: state.form.locked.slice(),
        disabled: state.form.disabled.slice()
      };
      var out = E.evaluate(state.ds, input);
      if (seq !== recomputeSeq) return;
      if (!out.ok) {
        // 条件有误时保留上一次有效结果与见证（统计/票号/见证不被清空），
        // 红色告警与行高亮负责指出填错的项；改对后会立即重算覆盖。
        showAlert(out.errors);
        applyErrorMarks(out.errors);
        $('computeMeta').textContent = '条件有误，未重新计算（请按红色定位修改；下方仍为上一次有效结果）';
        renderWitness();
        return;
      }
      hideAlert();
      state.result = out.result;
      renderStats(out.result);
      renderNumerators(out.result);
      syncRowControlStates(null);
      renderLockedField();
      renderZeroState(out.result);
      renderTicket();
      renderWitness();
      $('computeMeta').textContent = '计算耗时 ' + out.result.computeMs +
        ' ms · 家族序列 DP + BigInt 精确整数 · 无抽样 / 无组合计数库';
    } catch (e) {
      if (seq === recomputeSeq) {
        $('computeMeta').textContent = '计算异常：' + (e && e.message ? e.message : e);
        showAlert([{ code: 'exception', message: '计算异常：' + (e && e.message ? e.message : e), targets: [] }]);
      }
    }
  }

  function setComputing(on) {
    var meta = $('computeMeta');
    if (!meta) return;
    if (on) meta.innerHTML = '<span class="spinner" aria-hidden="true"></span><span>正在精确计算总票数与分子…</span>';
  }

  function renderStats(r) {
    $('totalTickets').textContent = r.total.toString();
    $('statsItems').textContent = E.groupDecimal(r.itemCountText);
    $('statsItems').title = r.itemCountText;
    $('statsMs').textContent = r.computeMs + ' ms';
  }

  function renderNumerators(r) {
    r.numerators.forEach(function (n) {
      var numNode = document.querySelector('.num[data-num-id="' + n.affixId + '"]');
      if (numNode) numNode.textContent = n.inclusion.toString();
      var shareNode = document.querySelector('.num-share[data-share-id="' + n.affixId + '"]');
      if (shareNode) {
        var bp = E.shareBasisPoints(n.inclusion, r.total);
        shareNode.textContent = bp === null ? '占比 —' : '占比 ' + E.formatBasisPoints(bp);
      }
    });
  }

  function renderZeroState(r) {
    var zero = r.total === 0n;
    $('emptyState').hidden = true;
    $('noSolution').hidden = !zero;
    $('lookupPanel').hidden = zero;
    if (zero) {
      var box = $('noSolution');
      box.innerHTML =
        '<div class="empty-icon"><svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><path d="M8 12h8"/></svg></div>' +
        '<h2>当前条件下没有合法整件，票簿不生成</h2>' +
        '<p>总票数为 0，因此不分配票号、不提供票号反查。可尝试：放宽选取条数或点数区间、移除必备标签、取消锁定，' +
        '或解除禁用词缀。下方词缀行的「锁定 / 禁用」按钮仍然可用，可直接调整后重算。</p>';
    }
  }

  /* ---------------- 票号查验渲染 ---------------- */

  function renderTicket() {
    var input = $('ticketInput');
    var box = $('lookupResult');
    state.ticket = input ? input.value : state.ticket;
    if (!state.result || state.result.total === 0n) return;

    var raw = state.ticket == null ? '' : String(state.ticket).trim();
    input.classList.remove('invalid');
    if (raw === '') {
      state.query = null;
      box.innerHTML = '<p class="hint">输入从 0 起的十进制票号后即时查验；例如样例可试 0、5、20。</p>';
      return;
    }
    var q = state.result.resolveTicket(raw);
    state.query = q;
    if (!q.ok) {
      input.classList.add('invalid');
      box.innerHTML = '<div class="lr-error">' + esc(q.message) + '</div>';
      return;
    }
    input.classList.remove('invalid');

    var piecesHtml = q.item.affixes.map(function (a) {
      var meta = '家族 ' + a.familyId + ' · #' + a.affixId + ' · ' + a.points + ' 点 · 权重 ' + a.weight +
        (a.tags.length ? ' · 标签 ' + a.tags.join('/') : ' · 无标签');
      return '<li class="lr-piece"><span class="mono">#' + a.affixId + '</span>' +
        '<span class="piece-name">' + esc(a.name) + '</span>' +
        '<span class="piece-meta">' + esc(meta) + '</span></li>';
    }).join('');
    var noneFamilies = q.item.choices.filter(function (ch) { return !ch.affix; }).map(function (ch) { return '家族 #' + ch.familyId + ' 不选'; });

    box.innerHTML =
      '<div class="lookup-result">' +
        '<div class="lr-head">' +
          '<span class="lr-ord">命中第 ' + (q.ordinal + 1) + ' 件合法整件（0 起序号 ' + q.ordinal + '）</span>' +
          '<span class="lr-interval" title="半开区间：含起点、不含终点">[' + q.range.start.toString() + ', ' + q.range.end.toString() + ')</span>' +
        '</div>' +
        '<ul class="lr-pieces">' + piecesHtml + '</ul>' +
        '<div class="lr-foot">' +
          '整件构成 ' + q.item.pickCount + ' 条；合计点数 ' + q.item.pointsTotal +
          '；标签并集 ' + esc(q.item.tagUnion.join('、') || '无') +
          '；整件票数（权重乘积）= <b>' + q.item.weight.toString() + '</b>' +
          '；件内票号 ' + q.localIndex.toString() + '；' +
          (noneFamilies.length ? esc(noneFamilies.join('；')) + '。' : '所有家族均选择了词缀。') +
        '</div>' +
      '</div>';
  }

  /* ---------------- 见证 ---------------- */

  function renderWitness() {
    var ta = $('witnessText');
    if (!ta) return;
    if (!state.result) { ta.value = ''; return; }
    ta.value = state.result.buildWitnessText(state.ticket || '');
    // 让文本框随见证内容增高，完整展示（CSS 换行不改变 .value，剪贴板/导出仍逐字一致）
    ta.style.height = 'auto';
    ta.style.height = Math.max(340, ta.scrollHeight + 4) + 'px';
  }

  function copyWitness() {
    var ta = $('witnessText');
    var text = ta.value;
    function fallback() {
      ta.removeAttribute('readonly');
      ta.select();
      try { document.execCommand('copy'); } catch (_) {}
      ta.setAttribute('readonly', 'readonly');
    }
    var done = function () {
      var btn = $('copyWitness');
      var old = btn.textContent;
      btn.textContent = '已复制 ✓';
      setTimeout(function () { btn.textContent = old; }, 1300);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(function () { fallback(); done(); });
    } else { fallback(); done(); }
  }

  function downloadText(filename, text, mime) {
    var blob = new Blob([text], { type: mime || 'text/plain;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 200);
  }

  function timestamp() {
    return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  }

  /* ---------------- 事件绑定 ---------------- */

  function bindEvents() {
    $('importBtn').addEventListener('click', function () { $('fileInput').click(); });
    var emptyImport = $('emptyImportBtn');
    if (emptyImport) emptyImport.addEventListener('click', function () { $('fileInput').click(); });
    $('loadSampleBtn').addEventListener('click', loadSample);
    $('resetData').addEventListener('click', resetAll);

    $('fileInput').addEventListener('change', function (e) {
      var f = e.target.files && e.target.files[0];
      handleFile(f);
      e.target.value = '';
    });

    FIELD_KEYS.forEach(function (k) {
      var node = fieldNode(k);
      node.addEventListener('input', function () {
        state.form[k] = node.value;
        node.classList.remove('invalid');
        scheduleRecompute();
      });
    });

    $('requireInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); addRequireTag(this.value); }
    });
    $('addRequireBtn').addEventListener('click', function () { addRequireTag($('requireInput').value); });

    // 词缀行的锁定 / 禁用（事件委托，列表重建后仍有效）
    $('affixList').addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('[data-act]') : null;
      if (!btn || !$('affixList').contains(btn)) return;
      var id = Number(btn.dataset.id);
      var act = btn.dataset.act;
      var arr = act === 'lock' ? state.form.locked : state.form.disabled;
      var idx = arr.indexOf(id);
      if (idx === -1) arr.push(id); else arr.splice(idx, 1);
      syncRowControlStates(null);
      renderLockedField();
      scheduleRecompute();
    });

    var ticketInput = $('ticketInput');
    ticketInput.addEventListener('input', function () {
      state.ticket = ticketInput.value;
      renderTicket();
      renderWitness();
    });
    $('lookupBtn').addEventListener('click', function () {
      state.ticket = ticketInput.value;
      renderTicket();
      renderWitness();
      var q = state.query;
      if (q && !q.ok) ticketInput.focus();
    });
    ticketInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); $('lookupBtn').click(); }
    });

    $('copyWitness').addEventListener('click', copyWitness);
    $('downloadWitness').addEventListener('click', function () {
      if (state.result) downloadText('affix-ticket-witness-' + timestamp() + '.txt', $('witnessText').value, 'text/plain;charset=utf-8');
    });
    $('exportJsonBtn').addEventListener('click', function () {
      if (!state.result) return;
      var payload = state.result.buildWitnessJSON(state.ticket || '', state.query);
      downloadText('affix-ticket-witness-' + timestamp() + '.json', JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
    });

    // 拖放导入
    var overlay = $('dropOverlay');
    var dragDepth = 0;
    window.addEventListener('dragenter', function (e) {
      if (!e.dataTransfer || Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') === -1) return;
      e.preventDefault(); dragDepth++; overlay.classList.add('show');
    });
    window.addEventListener('dragover', function (e) { e.preventDefault(); });
    window.addEventListener('dragleave', function (e) {
      e.preventDefault(); dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) overlay.classList.remove('show');
    });
    window.addEventListener('drop', function (e) {
      e.preventDefault(); dragDepth = 0; overlay.classList.remove('show');
      var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) handleFile(f);
    });
  }

  /* ---------------- 测试/自动化钩子 ---------------- */

  window.AffixFoundry = {
    engine: E,
    getState: function () {
      return {
        hasDataset: !!state.ds,
        source: state.ds ? state.ds.sourceName : null,
        form: JSON.parse(JSON.stringify(state.form)),
        ticket: state.ticket,
        total: state.result ? state.result.total.toString() : null,
        itemCount: state.result ? state.result.itemCountText : null,
        numerators: state.result ? state.result.numerators.map(function (n) { return { id: n.affixId, inclusion: n.inclusion.toString() }; }) : null,
        query: state.query ? (state.query.ok ? { ok: true, ids: state.query.item.affixes.map(function (a) { return a.affixId; }), interval: '[' + state.query.range.start + ', ' + state.query.range.end + ')' } : { ok: false, code: state.query.code, message: state.query.message }) : null
      };
    },
    loadObject: loadObject,
    loadSample: loadSample,
    reset: resetAll,
    recompute: recompute,
    addRequireTag: addRequireTag,
    toggleAffix: function (id, act) {
      var btn = document.querySelector('.affix-row[data-affix-id="' + id + '"] [data-act="' + act + '"]');
      if (btn) btn.click();
    },
    setTicket: function (v) { $('ticketInput').value = String(v); $('ticketInput').dispatchEvent(new Event('input', { bubbles: true })); },
    setField: function (key, value) { var n = $(key); n.value = String(value); n.dispatchEvent(new Event('input', { bubbles: true })); }
  };

  /* ---------------- 启动 ---------------- */

  function init() {
    bindEvents();
    renderChips();
    renderPalette();
    renderAffixList();
    renderLockedField();
    $('lookupResult').innerHTML = '<p class="hint">正在载入 samples/affix-tickets.json …</p>';
    void loadSample();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
