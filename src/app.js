'use strict';
/*
 * 幻兽谱系花纹核对台 —— 界面控制器（零依赖；引擎见 src/engine.js，UMD 全局 FamiliarLineage）。
 * 所有推断都经引擎分袋树精确求解；本文件只负责状态、渲染与交互。
 */
(function () {
  'use strict';
  var E = window.FamiliarLineage;
  if (!E) { document.body.innerHTML = '<p style="padding:24px">引擎未能加载（engine.js 缺失）。</p>'; return; }

  var SAMPLE = JSON.parse(document.getElementById('sampleJson').textContent);

  var MOON_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z"/></svg>';
  var SUN_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
  var WARN_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>';
  var CHECK_SVG = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
  var CRIT_SVG = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M15 9l-6 6M9 9l6 6"/></svg>';

  var state = {
    model: null,
    analyzer: null,
    obs: {},
    selectedId: null,
    result: null,
    sourceLabel: '内置样例 · 檐 / 苔 / 铃 / 芝'
  };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* ---------------- 主题 ---------------- */

  function effectiveTheme() {
    var attr = document.documentElement.getAttribute('data-theme');
    if (attr === 'dark' || attr === 'light') return attr;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  function applyThemeButton() {
    var t = effectiveTheme();
    document.getElementById('themeLabel').textContent = t === 'dark' ? '亮色' : '暗色';
    document.getElementById('themeIcon').innerHTML = t === 'dark' ? SUN_SVG : MOON_SVG;
    document.getElementById('themeToggle').setAttribute('aria-label', t === 'dark' ? '切换为亮色主题' : '切换为暗色主题');
  }
  document.getElementById('themeToggle').addEventListener('click', function () {
    var next = effectiveTheme() === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem('familiar-lineage-theme', next); } catch (e) { /* 忽略存储失败 */ }
    applyThemeButton();
    heatPaletteCache = null; // 主题令牌已变，强制热格配色重算
    renderAll(); // 矩阵热格文字色按当前主题令牌逐格重算
  });
  applyThemeButton();

  /* 热格文字色：按 CSS color-mix 的同一公式复算底色，在主题墨色与反色之间取对比更高者。 */
  function hexRgb(v) {
    var m = /^#?([0-9a-f]{6})$/i.exec(String(v).trim());
    if (!m) return null;
    var n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function relLuminance(rgb) {
    var a = rgb.map(function (c) {
      c /= 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2];
  }
  function contrastRatio(l1, l2) {
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }
  var heatPaletteCache = null;
  function heatFracColor(h) {
    if (!heatPaletteCache) {
      var cs = getComputedStyle(document.documentElement);
      heatPaletteCache = {
        accent: hexRgb(cs.getPropertyValue('--heat-accent')),
        base: hexRgb(cs.getPropertyValue('--heat-base')),
        ink: cs.getPropertyValue('--ink').trim(),
        on: cs.getPropertyValue('--heat-on').trim()
      };
    }
    var pal = heatPaletteCache;
    if (!pal.accent || !pal.base) return '';
    var m = 0.04 + h * 0.86; // 与 styles.css 中 calc(4% + --h*86%) 一致
    var mix = pal.base.map(function (bc, i) { return Math.round(bc * (1 - m) + pal.accent[i] * m); });
    var L = relLuminance(mix);
    // 在主题墨色 / 热格反色 / 纯黑 / 纯白中取对比最高的文字色。
    var candidates = [pal.ink, pal.on, '#000000', '#ffffff'];
    var best = pal.ink, bestRatio = -1;
    candidates.forEach(function (c) {
      var rgb = hexRgb(c);
      if (!rgb) return;
      var r = contrastRatio(L, relLuminance(rgb));
      if (r > bestRatio) { bestRatio = r; best = c; }
    });
    return best;
  }

  /* ---------------- 告警 ---------------- */

  var alertBox = document.getElementById('alertBox');
  function showAlert(title, bodyHtml) {
    document.getElementById('alertTitle').textContent = title;
    document.getElementById('alertBody').innerHTML = bodyHtml;
    alertBox.hidden = false;
  }
  function hideAlert() { alertBox.hidden = true; }
  document.getElementById('alertClose').addEventListener('click', hideAlert);

  /* ---------------- 载入与求解 ---------------- */

  function loadRaw(raw, label) {
    hideAlert();
    var model;
    try {
      model = E.prepare(raw);
    } catch (e) {
      showAlert('导入失败：配置不是有效 JSON / 结构', '<p>' + esc(e.message) + '</p><p>请使用与 <code>samples/familiar-lineage.json</code> 同构的文件。</p>');
      return false;
    }
    state.model = model;
    state.sourceLabel = label || '已导入配置';
    state.obs = {};
    model.individuals.forEach(function (ind) { state.obs[ind.id] = ind.count.slice(); });
    state.selectedId = model.individuals.length ? model.individuals[0].id : null;
    state.analyzer = null;
    state.result = null;

    document.getElementById('sourceLabel').textContent = state.sourceLabel;

    if (model.errors.length) {
      renderAll();
      var items = model.errors.slice(0, 8).map(function (er) {
        return '<li><span class="issue-code">' + esc(er.code) + '</span>' + esc(er.message) + '</li>';
      }).join('');
      var more = model.errors.length > 8 ? '<li>……另有 ' + (model.errors.length - 8) + ' 项，见左下方校验列表。</li>' : '';
      showAlert('分袋 / 数据不合法（' + model.errors.length + ' 项），精确推断已暂停',
        '<p>页面仍展示谱系结构与问题定位；请按「分袋树与校验」和谱系图红框修正后重新导入。</p><ul>' + items + more + '</ul>');
      return false;
    }

    state.analyzer = E.createAnalyzer(model);
    runSolve();
    renderAll();
    return true;
  }

  function runSolve() {
    if (!state.analyzer) { state.result = null; return; }
    try {
      state.result = state.analyzer.solve(state.obs);
    } catch (e) {
      state.result = { ok: false, error: e.message };
    }
  }

  function mutateObs(id, pos, value) {
    if (!state.obs[id]) return;
    state.obs[id][pos] = value;
    runSolve();
    renderAll();
  }

  function selectId(id, scrollOnMobile) {
    if (!state.model || !state.model.byId.has(id)) return;
    state.selectedId = id;
    renderAll();
    if (scrollOnMobile && window.matchMedia && window.matchMedia('(max-width: 980px)').matches) {
      var card = document.getElementById('detailCard');
      if (card && card.scrollIntoView) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  /* ---------------- 文件导入 / 拖放 / 导出 ---------------- */

  var fileInput = document.getElementById('fileInput');
  document.getElementById('importBtn').addEventListener('click', function () { fileInput.click(); });
  fileInput.addEventListener('change', function () {
    var f = fileInput.files && fileInput.files[0];
    if (f) readFile(f);
    fileInput.value = '';
  });

  function readFile(f) {
    if (f.size > 4 * 1024 * 1024) {
      showAlert('文件过大', '<p>请导入 4 MiB 以内的 JSON（最多 32 只幻兽，文本通常不足 100 KiB）。</p>');
      return;
    }
    var reader = new FileReader();
    reader.onload = function () {
      var text = String(reader.result || '');
      var raw;
      try { raw = JSON.parse(text); }
      catch (e) { showAlert('导入失败：JSON 解析错误', '<p>' + esc(e.message) + '</p>'); return; }
      loadRaw(raw, f.name + ' · 已导入');
    };
    reader.onerror = function () { showAlert('读取失败', '<p>浏览器无法读取所选文件。</p>'); };
    reader.readAsText(f);
  }

  document.getElementById('sampleBtn').addEventListener('click', function () {
    loadRaw(SAMPLE, '内置样例 · 檐 / 苔 / 铃 / 芝');
  });

  document.getElementById('exportBtn').addEventListener('click', function () {
    var m = state.model;
    if (!m) return;
    var out = {
      switchK: m.switchK.slice(),
      individuals: m.individuals.map(function (ind) {
        var o = { id: ind.id };
        if (ind.founder) {
          o.prior = Array.from(ind.prior.entries()).map(function (pair) {
            var st = pair[0], w = pair[1];
            var ps = E.pairStrings(st);
            return { pair: [ps.a, ps.b], weight: w.toString() };
          });
        } else {
          o.father = ind.father;
          o.mother = ind.mother;
        }
        o.count = (state.obs[ind.id] || ind.count).slice();
        return o;
      }),
      bags: m.bags.map(function (b) { return { id: b.id, members: b.members.slice() }; }),
      bagEdges: m.edges.map(function (e) { return e.raw.slice(); })
    };
    try {
      var blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'familiar-lineage-config.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
    } catch (e) {
      showAlert('导出失败', '<p>' + esc(e.message) + '</p>');
    }
  });

  document.getElementById('clearObsBtn').addEventListener('click', function () {
    Object.keys(state.obs).forEach(function (id) { state.obs[id] = [null, null, null]; });
    runSolve(); renderAll();
  });
  document.getElementById('resetObsBtn').addEventListener('click', function () {
    if (state.model) {
      state.model.individuals.forEach(function (ind) { state.obs[ind.id] = ind.count.slice(); });
    }
    runSolve(); renderAll();
  });

  /* 拖放导入 */
  var dragDepth = 0;
  function hasFiles(e) {
    return e.dataTransfer && e.dataTransfer.types && Array.prototype.indexOf.call(e.dataTransfer.types, 'Files') >= 0;
  }
  window.addEventListener('dragenter', function (e) {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth++;
    document.body.classList.add('drag-active');
  });
  window.addEventListener('dragover', function (e) { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('dragleave', function (e) {
    if (!hasFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) document.body.classList.remove('drag-active');
  });
  window.addEventListener('drop', function (e) {
    e.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('drag-active');
    var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) readFile(f);
  });

  /* 事件委托：选择 / 锁定 / 删除观察 / 矛盾修复 */
  document.addEventListener('click', function (e) {
    var el = e.target.closest ? e.target.closest('[data-act]') : null;
    if (!el) return;
    var act = el.getAttribute('data-act');
    var id = el.getAttribute('data-id');
    if (act === 'select') {
      selectId(id, true);
    } else if (act === 'lock') {
      var pos = Number(el.getAttribute('data-pos'));
      var valAttr = el.getAttribute('data-val');
      mutateObs(id, pos, valAttr === '' ? null : Number(valAttr));
    } else if (act === 'delobs') {
      mutateObs(id, Number(el.getAttribute('data-pos')), null);
    } else if (act === 'conflict-restore') {
      mutateObs(id, Number(el.getAttribute('data-pos')), null);
    }
  });

  var graphSvg = document.getElementById('graphSvg');
  graphSvg.addEventListener('keydown', function (e) {
    var g = e.target.closest ? e.target.closest('.g-node') : null;
    if (g && (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar')) {
      e.preventDefault();
      selectId(g.getAttribute('data-id'), true);
    }
  });

  /* ---------------- 渲染：状态条 ---------------- */

  function invalidIdSet() {
    var set = new Set();
    if (state.model) {
      state.model.errors.forEach(function (er) {
        (er.targets.ids || []).forEach(function (x) { set.add(x); });
      });
    }
    return set;
  }

  function renderStatus() {
    var bar = document.getElementById('statusBar');
    var m = state.model;
    if (!m) { bar.innerHTML = ''; return; }
    var chips = [];
    chips.push('<span class="chip"><span class="chip-ico"></span>幻兽 <b>' + m.individuals.length + '</b> / ' + E.MAX_INDIVIDUALS + '</span>');
    chips.push('<span class="chip"><span class="chip-ico"></span>袋 <b>' + m.bags.length + '</b> · 树边 <b>' + m.edges.length + '</b></span>');
    chips.push('<span class="chip info"><span class="chip-ico"></span>换串 k = <b>' + m.switchK[0] + '/16</b> · <b>' + m.switchK[1] + '/16</b></span>');
    if (m.errors.length) {
      chips.push('<span class="chip bad"><span class="chip-ico"></span>分袋校验未通过 · ' + m.errors.length + ' 项问题</span>');
    } else if (state.result && state.result.ok) {
      chips.push('<span class="chip ok" title="全部相容谱系指派的整数权重总和（BigInt）"><span class="chip-ico"></span>精确核算完成 · 总账 Z = <b style="font-family:var(--font-mono)">' + esc(state.result.Z.toString()) + '</b></span>');
    } else if (state.result && state.result.error) {
      chips.push('<span class="chip bad"><span class="chip-ico"></span>核算异常</span>');
    } else {
      chips.push('<span class="chip bad"><span class="chip-ico"></span>无相容谱系 · Z = 0</span>');
    }
    if (m.warnings.length) {
      chips.push('<span class="chip warn"><span class="chip-ico"></span>警告 ' + m.warnings.length + ' 项</span>');
    }
    bar.innerHTML = chips.join('');
  }

  /* ---------------- 渲染：名单 ---------------- */

  function obsCountOf(id) {
    var arr = state.obs[id];
    if (!arr) return 0;
    return arr.filter(function (v) { return v !== null; }).length;
  }

  function renderList() {
    var box = document.getElementById('indList');
    var m = state.model;
    if (!m) { box.innerHTML = ''; return; }
    var invalid = invalidIdSet();
    box.innerHTML = m.individuals.map(function (ind) {
      var meta;
      var roleCls, roleTxt;
      if (ind.founder) {
        roleCls = 'founder'; roleTxt = '创始';
        meta = '独立先验 ' + ind.prior.size + ' 组 · 权重和 ' + ind.priorTotal.toString();
      } else {
        roleCls = ''; roleTxt = '幼兽';
        meta = '父「' + ind.father + '」 × 母「' + ind.mother + '」';
      }
      var oc = obsCountOf(ind.id);
      var cls = 'ind-row' + (state.selectedId === ind.id ? ' active' : '') + (invalid.has(ind.id) ? ' invalid' : '');
      return '<button type="button" class="' + cls + '" data-act="select" data-id="' + esc(ind.id) + '" aria-pressed="' + (state.selectedId === ind.id) + '">' +
        '<span class="ind-dot"></span>' +
        '<span class="ind-name" title="' + esc(ind.id) + '">' + esc(ind.id) + '</span>' +
        '<span class="ind-right"><span class="role-tag ' + roleCls + '">' + roleTxt + '</span>' +
        (oc ? '<span class="obs-badge" title="该幻兽有 ' + oc + ' 条观察锁定">' + oc + '</span>' : '') + '</span>' +
        '<span class="ind-meta">' + esc(meta) + '</span>' +
        '</button>';
    }).join('');
  }

  /* ---------------- 渲染：观察清单 ---------------- */

  function renderObsList() {
    var box = document.getElementById('obsList');
    var m = state.model;
    if (!m) { box.innerHTML = ''; return; }
    var chips = [];
    m.individuals.forEach(function (ind) {
      (state.obs[ind.id] || []).forEach(function (v, j) {
        if (v === null) return;
        chips.push('<span class="obs-chip"><span class="obs-chip-txt">' + esc(ind.id) + ' · 第' + (j + 1) + '位 = ' + v + ' 个 1</span>' +
          '<button type="button" data-act="delobs" data-id="' + esc(ind.id) + '" data-pos="' + j + '" aria-label="删除观察：' + esc(ind.id) + ' 第' + (j + 1) + '位">✕</button></span>');
      });
    });
    box.innerHTML = chips.length
      ? chips.join('')
      : '<p class="empty-note">还没有观察锁定。样例自带「铃 · 第 2 位 = 1」；选中任意幻兽后，可在右侧明细锁定任一位上 1 的个数。</p>';
  }

  /* ---------------- 渲染：分袋树 + 校验 ---------------- */

  function renderValidation() {
    var box = document.getElementById('validationBox');
    var m = state.model;
    if (!m) { box.innerHTML = ''; return; }
    var html = '';
    if (m.errors.length) {
      html += '<div class="issue-list">' + m.errors.map(function (er) {
        return '<div class="issue"><span class="issue-ico">' + WARN_SVG + '</span><div><span class="issue-code">' + esc(er.code) + '</span>' + esc(er.message) + '</div></div>';
      }).join('') + '</div>';
    } else {
      html += '<div class="tree-ok-line" style="margin-bottom:10px">' + CHECK_SVG + '分袋树校验通过：连通树、全覆盖、亲子组完整、running intersection 满足。</div>';
    }
    if (m.warnings.length) {
      html += '<div class="issue-list">' + m.warnings.map(function (er) {
        return '<div class="issue warn"><span class="issue-ico">' + WARN_SVG + '</span><div><span class="issue-code">' + esc(er.code) + '</span>' + esc(er.message) + '</div></div>';
      }).join('') + '</div>';
    }
    box.innerHTML = html;
  }

  function bagColorVar(bi) { return 'var(--bag' + (bi % 8) + ')'; }

  function renderBagTree() {
    var box = document.getElementById('bagTree');
    var m = state.model;
    if (!m) { box.innerHTML = ''; return; }
    if (!m.tree) {
      box.innerHTML = '<div class="bag-tree">' + m.bags.map(function (b) {
        return bagNodeHtml(b.bid, false);
      }).join('') + '</div>';
      return;
    }
    function node(bi) {
      var b = m.bags[bi];
      var childrenHtml = '';
      if (m.tree.children[bi].length) {
        childrenHtml = '<div class="tree-children">' + m.tree.children[bi].map(function (c) {
          var cb = m.bags[c];
          var sep = b.members.filter(function (id) { return cb.memberSet.has(id); });
          return '<div class="tree-link-label">边 [' + b.id + '–' + cb.id + '] · 共享 <b>' + esc(sep.join('、') || '（无）') + '</b></div>' + node(c);
        }).join('') + '</div>';
      }
      return bagNodeHtml(bi, true) + childrenHtml;
    }
    box.innerHTML = '<div class="bag-tree">' + node(m.tree.root) + '</div>';
  }

  function bagNodeHtml(bi, _nested) {
    var m = state.model;
    var b = m.bags[bi];
    var invalid = invalidIdSet();
    var bagInvalid = m.errors.some(function (er) {
      return (er.targets.bagIds || []).indexOf(b.id) >= 0 ||
        (er.targets.bagIds || []).some(function (x) { return x === b.id; });
    });
    var chips = b.members.map(function (id) {
      return '<button type="button" class="mem-chip' + (state.selectedId === id ? ' sel' : '') + '" data-act="select" data-id="' + esc(id) + '">' + esc(id) + '</button>';
    }).join('');
    return '<div class="bag-node' + (bagInvalid || b.members.some(function (id) { return invalid.has(id); }) ? ' invalid' : '') + '" style="--bagc:' + bagColorVar(bi) + '">' +
      '<div class="bag-node-head"><span class="bag-id-pill" aria-hidden="true">' + esc(String(b.id)) + '</span><span class="bag-title">分袋 #' + esc(String(b.id)) + '</span></div>' +
      '<div class="bag-members">' + chips + '</div></div>';
  }

  /* ---------------- 渲染：谱系 SVG 图 ---------------- */

  function computeLayout(m) {
    var genMemo = new Map();
    function genOf(id, guard) {
      if (genMemo.has(id)) return genMemo.get(id);
      var ind = m.byId.get(id);
      var g = 0;
      if (ind && !ind.founder) {
        var gs = [];
        if (m.byId.has(ind.father)) gs.push(genOf(ind.father));
        if (m.byId.has(ind.mother)) gs.push(genOf(ind.mother));
        if (gs.length) g = 1 + Math.max.apply(null, gs);
      }
      genMemo.set(id, g);
      return g;
    }
    m.individuals.forEach(function (ind) { genOf(ind.id); });
    var layers = new Map();
    m.individuals.forEach(function (ind) {
      var g = genMemo.get(ind.id);
      if (!layers.has(g)) layers.set(g, []);
      layers.get(g).push(ind.id);
    });
    var NODE_W = 104, NODE_H = 46, COL_DX = 280, ROW_DY = 172, PAD_X = 80, PAD_Y = 56;
    var maxLayer = 1;
    layers.forEach(function (ids) { maxLayer = Math.max(maxLayer, ids.length); });
    var maxGen = 0;
    layers.forEach(function (_ids, g) { maxGen = Math.max(maxGen, g); });
    var W = PAD_X * 2 + (maxLayer - 1) * COL_DX + NODE_W;
    var H = PAD_Y * 2 + maxGen * ROW_DY + NODE_H;
    var pos = new Map();
    layers.forEach(function (ids, g) {
      var blockW = (ids.length - 1) * COL_DX + NODE_W;
      var x0 = (W - blockW) / 2;
      var cy = PAD_Y + g * ROW_DY + NODE_H / 2;
      ids.forEach(function (id, k) {
        pos.set(id, { cx: x0 + k * COL_DX + NODE_W / 2, cy: cy });
      });
    });
    return { pos: pos, W: W, H: H, NODE_W: NODE_W, NODE_H: NODE_H };
  }

  function renderGraph() {
    var svg = graphSvg;
    var legend = document.getElementById('graphLegend');
    var m = state.model;
    if (!m) { svg.innerHTML = ''; legend.innerHTML = ''; return; }
    var L = computeLayout(m);
    var invalid = invalidIdSet();
    var NW = L.NODE_W, NH = L.NODE_H;
    var parts = [];

    // 袋 hull（先画；按袋序做递增外扩，避免同范围袋完全重合）
    var hulls = [];
    m.bags.forEach(function (b, bi) {
      var xs = [], ys = [];
      b.members.forEach(function (id) {
        var p = L.pos.get(id);
        if (!p) return;
        xs.push(p.cx - NW / 2, p.cx + NW / 2);
        ys.push(p.cy - NH / 2, p.cy + NH / 2);
      });
      if (!xs.length) return;
      var padX = 18 + (bi % 4) * 9;
      var padTop = 30 + (bi % 4) * 14;
      var padBottom = 18 + (bi % 4) * 9;
      var hx = Math.min.apply(null, xs) - padX;
      var hy = Math.min.apply(null, ys) - padTop;
      var hw = Math.max.apply(null, xs) - Math.min.apply(null, xs) + padX * 2;
      var hh = Math.max.apply(null, ys) - Math.min.apply(null, ys) + padTop + padBottom;
      var cvar = bagColorVar(bi);
      hulls.push({ x: hx, y: hy, w: hw, h: hh });
      parts.push('<rect class="g-bag-hull" x="' + hx.toFixed(1) + '" y="' + hy.toFixed(1) + '" width="' + hw.toFixed(1) + '" height="' + hh.toFixed(1) + '" rx="16" style="stroke:' + cvar + ';fill:color-mix(in srgb,' + cvar + ' 7%,transparent)"/>');
      parts.push('<text class="g-bag-label" x="' + (hx + 12).toFixed(1) + '" y="' + (hy + 19).toFixed(1) + '" style="fill:' + cvar + '">袋 #' + esc(String(b.id)) + '</text>');
    });

    // 亲子边
    m.individuals.forEach(function (ind) {
      if (ind.founder) return;
      var child = L.pos.get(ind.id);
      [['father', ind.father, '父'], ['mother', ind.mother, '母']].forEach(function (pair) {
        var p = L.pos.get(pair[1]);
        if (!child || !p) return;
        var x1 = p.cx, y1 = p.cy + NH / 2;
        var x2 = child.cx, y2 = child.cy - NH / 2;
        var my = (y1 + y2) / 2;
        parts.push('<path class="g-edge" d="M ' + x1 + ' ' + y1 + ' C ' + x1 + ' ' + my + ', ' + x2 + ' ' + my + ', ' + x2 + ' ' + y2 + '"/>');
        // 父/母标签沿中点上下错开，避免交叉边中点处文字相撞（另有描边光晕）
        var labelY = pair[0] === 'father' ? my - 9 : my + 16;
        parts.push('<text class="g-edge-label" x="' + ((x1 + x2) / 2) + '" y="' + labelY + '" text-anchor="middle">' + pair[2] + '</text>');
      });
    });

    // 节点
    m.individuals.forEach(function (ind) {
      var p = L.pos.get(ind.id);
      if (!p) return;
      var sel = state.selectedId === ind.id;
      var inv = invalid.has(ind.id);
      var label = ind.id.length > 6 ? ind.id.slice(0, 5) + '…' : ind.id;
      parts.push('<g class="g-node' + (sel ? ' selected' : '') + (inv ? ' invalid' : '') + '" data-act="select" data-id="' + esc(ind.id) + '" tabindex="0" role="button" aria-label="选中幻兽 ' + esc(ind.id) + '">' +
        '<title>' + esc(ind.id + '（' + (ind.founder ? '创始个体' : '幼兽：父 ' + ind.father + '，母 ' + ind.mother) + '）') + '</title>' +
        '<rect class="node-box" x="' + (p.cx - NW / 2) + '" y="' + (p.cy - NH / 2) + '" width="' + NW + '" height="' + NH + '" rx="12"/>' +
        '<text class="node-label" x="' + p.cx + '" y="' + p.cy + '">' + esc(label) + '</text>' +
        '</g>');
    });

    // viewBox 包住最外层 hull
    var minX = 0, minY = 0, vw = L.W, vh = L.H;
    if (hulls.length) {
      minX = Math.min.apply(null, hulls.map(function (h) { return h.x; })) - 6;
      minY = Math.min.apply(null, hulls.map(function (h) { return h.y; })) - 6;
      var maxX = Math.max.apply(null, hulls.map(function (h) { return h.x + h.w; })) + 6;
      var maxY = Math.max.apply(null, hulls.map(function (h) { return h.y + h.h; })) + 6;
      vw = maxX - minX; vh = maxY - minY;
    }
    var vb = minX.toFixed(1) + ' ' + minY.toFixed(1) + ' ' + vw.toFixed(1) + ' ' + vh.toFixed(1);
    svg.setAttribute('viewBox', vb);
    // 以用户单位 1:1 作为自然尺寸；CSS max-width:100% 仅在窄屏等比缩小。
    svg.setAttribute('width', Math.round(vw));
    svg.setAttribute('height', Math.round(vh));
    svg.innerHTML = parts.join('');

    legend.innerHTML = m.bags.map(function (b, bi) {
      return '<span class="lg-item"><span class="lg-swatch" style="color:' + bagColorVar(bi) + ';background:color-mix(in srgb,' + bagColorVar(bi) + ' 12%,transparent)"></span>袋 #' + esc(String(b.id)) + '（' + b.members.length + ' 只）</span>';
    }).join('') + '<span class="lg-item"><span class="lg-swatch" style="border-style:solid;border-color:var(--line-strong);background:var(--surface)"></span>幻兽节点（点击选中）</span>';
  }

  /* ---------------- 渲染：选中明细 ---------------- */

  function bitTiles(text) {
    return '<span class="str-tiles">' + text.split('').map(function (ch) {
      return '<span class="bit-tile' + (ch === '1' ? ' on' : '') + '">' + ch + '</span>';
    }).join('') + '</span>';
  }

  function lockRowHtml(id, j, v) {
    var ruler = [0, 1, 2].map(function (k) {
      return '<span class="ruler-cell' + (k === j ? ' on-pos' : '') + '">' + (k + 1) + '</span>';
    }).join('');
    function btn(val, label, pressed) {
      return '<button type="button" data-act="lock" data-id="' + esc(id) + '" data-pos="' + j + '" data-val="' + val + '" aria-pressed="' + pressed + '">' + label + '</button>';
    }
    return '<div class="lock-row"><div class="lock-pos"><span class="lock-pos-name">第 ' + (j + 1) + ' 位</span><span class="ruler" aria-hidden="true">' + ruler + '</span></div>' +
      '<div class="seg" role="group" aria-label="' + esc(id) + ' 第' + (j + 1) + '位观察：该位两条串上 1 的总数">' +
      btn('', '不锁', v === null) + btn('0', '0 个 1', v === 0) + btn('1', '1 个 1', v === 1) + btn('2', '2 个 1', v === 2) +
      '</div></div>';
  }

  function renderPositionMargins(margin, Z) {
    var rows = '';
    for (var j = 0; j < 3; j++) {
      var frs = E.positionCountMargins(margin, Z, j);
      rows += '<tr><td class="pos-name">第 ' + (j + 1) + ' 位</td>' + frs.map(function (f) {
        var zero = f.num === 0n;
        return '<td class="frac-cell' + (zero ? ' frac-zero' : '') + '">' + esc(f.text) + '</td>';
      }).join('') + '</tr>';
    }
    return '<div class="section-label">各位「1 的个数」后验 <span class="hint">对 64 个有序双串边际按位汇总，仍为约分分数</span></div>' +
      '<div class="pmarg-wrap"><table class="pmarg"><thead><tr><th>花纹位</th><th>0 个 1</th><th>1 个 1</th><th>2 个 1</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
  }

  function renderMatrix(margin, Z) {
    var maxW = 0n;
    for (var p = 0; p < 64; p++) if (margin[p] > maxW) maxW = margin[p];
    var head = '<tr><th class="axis-cap">第一串 ↓ ／ 第二串 →</th>' +
      [0, 1, 2, 3, 4, 5, 6, 7].map(function (b) { return '<th><span class="axis-bit">' + E.bitsText(b) + '</span></th>'; }).join('') + '</tr>';
    var body = '';
    for (var a = 0; a < 8; a++) {
      body += '<tr><th><span class="axis-bit">' + E.bitsText(a) + '</span></th>';
      for (var b = 0; b < 8; b++) {
        var st = a * 8 + b;
        var w = margin[st];
        var fr = E.reducedFraction(w, Z);
        var h = maxW > 0n ? Number((w * 10000n) / maxW) / 10000 : 0;
        var tip = '(' + E.bitsText(a) + ', ' + E.bitsText(b) + ')：' + fr.text + ' ≈ ' + E.percentText(fr);
        var fracStyle = w === 0n ? '' : ' style="color:' + heatFracColor(h) + '"';
        body += '<td class="heat' + (w === 0n ? ' zero' : '') + '" style="--h:' + h.toFixed(3) + '" title="' + esc(tip) + '"><span class="frac"' + fracStyle + '>' + esc(fr.text) + '</span></td>';
      }
      body += '</tr>';
    }
    return '<div class="section-label">各有序双串的约分概率 <span class="hint">64 格 = 8×8 种有序组合；格内即约分分数，悬停看百分比</span></div>' +
      '<div class="matrix-scroll"><table class="pmat" aria-label="有序双串后验概率矩阵"><thead>' + head + '</thead><tbody>' + body + '</tbody></table></div>' +
      '<div class="heat-legend-row"><span>低</span><span class="heat-bar" aria-hidden="true"></span><span>高（颜色按本矩阵最大边际线性映射；每格数字为精确值）</span></div>';
  }

  function renderRankList(margin, Z) {
    var rows = E.marginRows(margin, Z);
    var html = '<div class="section-label">概率明细排行 <span class="hint">共 ' + rows.length + ' 个相容有序双串，按后验权重降序</span></div><div class="rank-list">';
    html += rows.map(function (r) {
      var widthPct = Number(r.frac.bps) / 100;
      var tip = '(' + r.a + ', ' + r.b + ') 边际权重 ' + r.weight.toString() + ' / Z ' + Z.toString();
      return '<div class="rank-row" title="' + esc(tip) + '">' +
        '<span class="pair-tiles">' + bitTiles(r.a) + '<span class="pair-sep">→</span>' + bitTiles(r.b) + '</span>' +
        '<span class="bar-track" aria-hidden="true"><span class="bar-fill" style="width:' + widthPct.toFixed(3) + '%"></span></span>' +
        '<span class="rank-frac">' + esc(r.frac.text) + '</span>' +
        '<span class="rank-pct">' + E.percentText(r.frac) + '</span>' +
        '</div>';
    }).join('');
    return html + '</div>';
  }

  function renderNoLineage() {
    var d = state.result && state.result.diagnosis;
    var html = '<div class="no-lineage"><div class="nl-title">' + CRIT_SVG + '无相容谱系（证据矛盾）</div>' +
      '<p>当前观察集合下，所有满足先验与传递规则的谱系指派总权重为 0：没有任何一套有序双串与传递过程能同时满足全部锁定。可直接点击下方建议移除某条观察后重试，或调整锁定值。</p>';
    if (d && d.priorIssue) {
      html += '<p>另外：创始个体「<b>' + esc(d.priorIssue) + '</b>」的先验权重全部为 0，没有可取的初始有序双串。</p>';
    }
    if (d && d.conflicts && d.conflicts.length) {
      html += '<div class="nl-conflicts">' + d.conflicts.map(function (c) {
        return '<button type="button" class="nl-conflict-btn" data-act="conflict-restore" data-id="' + esc(c.id) + '" data-pos="' + c.pos + '">移除观察：' + esc(c.id) + ' · 第' + (c.pos + 1) + '位 = ' + c.value + '</button>';
      }).join('') + '</div>';
    } else if (d && d.diagnosisLimited) {
      html += '<p>观察条数较多，未逐条做移除定位；请先清空部分锁定再排查。</p>';
    } else {
      html += '<p>没有单条观察能单独解除矛盾——可能是多条锁定联合冲突（例如固定串亲本与多个位计数不相容）。</p>';
    }
    return html + '</div>';
  }

  function renderDetail() {
    var body = document.getElementById('detailBody');
    var m = state.model;
    if (!m) { body.innerHTML = '<p class="empty-note">尚未导入配置。点击右上角「导入 JSON」或「载入样例」开始。</p>'; return; }
    var id = state.selectedId && m.byId.has(state.selectedId) ? state.selectedId : m.individuals[0].id;
    state.selectedId = id;
    var ind = m.byId.get(id);
    var obsArr = state.obs[id] || [null, null, null];

    var meta;
    if (ind.founder) {
      var priorTxt = Array.from(ind.prior.entries()).map(function (pair) {
        var ps = E.pairStrings(pair[0]);
        return '(' + ps.a + ', ' + ps.b + ') 权重 ' + pair[1].toString();
      }).join('；');
      meta = '创始个体 · 独立整数先验（未列出的有序双串权重为 0）<br><span class="prior-line">' + esc(priorTxt) + '</span>';
    } else {
      meta = '幼兽 · 有序双串第 1 条来自父亲「<b>' + esc(ind.father) + '</b>」的传递，第 2 条来自母亲「<b>' + esc(ind.mother) + '</b>」的传递。';
    }

    var html = '<div class="detail-head"><div class="detail-id"><span class="big-id">' + esc(id) + '</span>' +
      '<div class="detail-meta">' + meta + '</div></div></div>';

    html += '<div class="section-label">观察锁定 <span class="hint">每位可锁两条串在该位上 1 的总数（0 / 1 / 2）</span></div>';
    html += '<div class="lock-rows">' + [0, 1, 2].map(function (j) { return lockRowHtml(id, j, obsArr[j]); }).join('') + '</div>';

    if (m.errors.length) {
      html += '<div class="no-lineage" style="border-color:color-mix(in srgb,var(--warn) 50%,var(--line));background:var(--warn-soft)">' +
        '<div class="nl-title" style="color:var(--warn)">' + WARN_SVG + '分袋校验未通过，概率核算已暂停</div>' +
        '<p>该配置的分袋树 / 亲子组 / 引用存在 ' + m.errors.length + ' 项问题。请按左下方校验列表与谱系图红框修正 JSON 后重新导入；观察编辑会保留在当前页面，但在分袋合法前不会产生概率。</p></div>';
    } else if (state.result && state.result.error) {
      html += '<div class="no-lineage"><div class="nl-title">' + CRIT_SVG + '核算异常</div><p>' + esc(state.result.error) + '</p></div>';
    } else if (state.result && state.result.ok) {
      var Z = state.result.Z;
      var margin = state.result.margins.get(id);
      html += '<p class="desc" style="margin:14px 0 0">当前证据下的精确总账 <code>Z = ' + esc(Z.toString()) + '</code>；下表分数均为该个体有序双串的边际整数权重除以 Z 后 gcd 约分。</p>';
      html += renderPositionMargins(margin, Z);
      html += renderMatrix(margin, Z);
      html += renderRankList(margin, Z);
    } else {
      html += renderNoLineage();
    }
    body.innerHTML = html;
  }

  function renderAll() {
    renderStatus();
    renderList();
    renderObsList();
    renderValidation();
    renderBagTree();
    renderGraph();
    renderDetail();
  }

  /* ---------------- 启动：自动载入内置样例 ---------------- */

  loadRaw(SAMPLE, state.sourceLabel);

  // 供自动化验收 / 控制台使用的只读钩子
  window.__flApp = {
    loadRaw: loadRaw,
    state: state,
    setLock: mutateObs,
    select: selectId,
    E: E
  };
})();
