/*!
 * 节庆巡游错峰排练 · 通道占用图（原生 SVG，无第三方库）。
 *
 * 输入：ParadeSolver.computePlan() 的 plan：
 *   { maxTime, rows:[{ zone, closed:[[from,to]...], bars:[{teamIndex,id,colorSlot,
 *     weight,offset,segments:[[from,to]...],rawWindows}] }] }
 * 约定：时间轴左闭右开、整数拍；条厚 22px（<=24 规范）；相邻条之间留 2px 表面间隙；
 * 停用窗用 45° 斜纹 + 中性洗色（纹理是颜色之外的备用通道，不靠红色 alone）。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ParadeChart = factory(root.ParadePalette);
})(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : this), function (Palette) {
  'use strict';

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var BAR_H = 22;
  var ROW_H = 72;
  var ROW_GAP = 12;
  var AXIS_H = 26;          // 顶部轴区高度（不含首行间距）
  var PLOT_TOP = 36;
  var PAD_L = 124;
  var PAD_R = 18;
  var PAD_B = 14;
  var BAR_GAP = 2;          // 相邻（含首尾相接）条之间的表面间隙

  var THEME_TOKENS = {
    light: {
      grid: '#e7e7e7', axis: '#c2c2c2', ink: '#191919', sub: '#666666',
      rowWash: 'rgba(11,11,11,0.022)', rowBorder: 'rgba(11,11,11,0.08)',
      closedWash: 'rgba(120,113,108,0.14)', closedHatch: 'rgba(90,84,78,0.42)',
      crosshair: 'rgba(25,25,25,0.28)', tipBg: '#1f1f1f', tipInk: '#ffffff', tipSub: '#bdbdbd'
    },
    dark: {
      grid: '#303030', axis: '#474747', ink: '#efefef', sub: '#9c9c9c',
      rowWash: 'rgba(255,255,255,0.025)', rowBorder: 'rgba(255,255,255,0.10)',
      closedWash: 'rgba(180,176,170,0.10)', closedHatch: 'rgba(214,210,204,0.34)',
      crosshair: 'rgba(239,239,239,0.30)', tipBg: '#f2f2f2', tipInk: '#191919', tipSub: '#555555'
    }
  };

  function el(name, attrs, text) {
    var node = document.createElementNS(SVG_NS, name);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (attrs[k] !== undefined && attrs[k] !== null) node.setAttribute(k, attrs[k]);
      });
    }
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  /**
   * 整数拍时间轴的友好步长：从 1/2/5×10^k 序列中选最小步长，
   * 使刻度段数不超过 ~8（所有时窗均为非负整数，刻度不出现小数）。
   */
  function niceStep(maxEnd) {
    var steps = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000];
    for (var i = 0; i < steps.length; i++) {
      if (Math.ceil(maxEnd / steps[i]) <= 8) return steps[i];
    }
    return Math.pow(10, Math.ceil(Math.log10(maxEnd)));
  }

  function createChart(container, hooks) {
    hooks = hooks || {};
    var state = { plan: null, theme: 'light', highlight: null, svg: null, tip: null, ro: null, lastWidth: 0 };

    function ensureTooltip() {
      if (state.tip) return state.tip;
      var tip = document.createElement('div');
      tip.className = 'chart-tooltip';
      tip.hidden = true;
      container.appendChild(tip);
      state.tip = tip;
      return tip;
    }

    function showTip(htmlNodes, clientX, clientY) {
      var tip = ensureTooltip();
      tip.textContent = '';
      htmlNodes.forEach(function (node) { tip.appendChild(node); });
      tip.hidden = false;
      positionTip(clientX, clientY);
    }

    function positionTip(clientX, clientY) {
      var tip = state.tip;
      if (!tip || tip.hidden) return;
      var cr = container.getBoundingClientRect();
      var x = clientX - cr.left + 14;
      var y = clientY - cr.top + 14;
      var tw = tip.offsetWidth, th = tip.offsetHeight;
      if (x + tw + 8 > cr.width) x = clientX - cr.left - tw - 14;
      if (y + th + 8 > cr.height) y = clientY - cr.top - th - 14;
      tip.style.left = Math.max(6, x) + 'px';
      tip.style.top = Math.max(6, y) + 'px';
    }

    function hideTip() { if (state.tip) state.tip.hidden = true; }

    function tipRow(color, strong, sub) {
      var row = document.createElement('div');
      row.className = 'tt-row';
      var key = document.createElement('span');
      key.className = 'tt-key';
      key.style.background = color || 'transparent';
      var body = document.createElement('span');
      body.className = 'tt-body';
      var main = document.createElement('span');
      main.className = 'tt-main' + (strong ? ' tt-strong' : '');
      main.textContent = strong;
      body.appendChild(main);
      if (sub) {
        var s = document.createElement('span');
        s.className = 'tt-sub';
        s.textContent = sub;
        body.appendChild(s);
      }
      row.appendChild(key);
      row.appendChild(body);
      return row;
    }

    function barTooltip(b, seg, theme) {
      var color = Palette.colorAt(b.colorSlot, theme);
      var nodes = [];
      nodes.push(tipRow(color, '队伍 #' + b.id, '权重 ' + b.weight + ' · 选定延迟 ' + b.offset + ' 拍'));
      var actual = '实际窗 [' + seg[0] + ', ' + seg[1] + ')';
      var raw = '相对窗 [' + b.rawWindows.map(function (w) { return '[' + w.from + ',' + w.to + ')'; }).join('、') + ']';
      nodes.push(tipRow('transparent', actual, raw + '（左闭右开）'));
      return nodes;
    }

    function closedTooltip(c, zone) {
      var nodes = [];
      nodes.push(tipRow(THEME_TOKENS[state.theme].closedHatch, '停用窗 ' + zone, '[' + c[0] + ', ' + c[1] + ') · 任何队伍不得占用'));
      return nodes;
    }

    function render(plan, theme) {
      state.plan = plan;
      state.theme = theme || state.theme;
      var tokens = THEME_TOKENS[state.theme] || THEME_TOKENS.light;
      container.textContent = '';
      state.tip = null;

      if (!plan || !plan.rows || plan.rows.length === 0) {
        var empty = document.createElement('div');
        empty.className = 'chart-empty';
        empty.textContent = '暂无可绘制的通道';
        container.appendChild(empty);
        return;
      }

      var width = Math.max(320, Math.floor(container.clientWidth || 720));
      state.lastWidth = width;
      var n = plan.rows.length;
      var height = PLOT_TOP + n * ROW_H + (n - 1) * ROW_GAP + PAD_B;
      var ml = PAD_L, mr = PAD_R;
      var pw = width - ml - mr;

      var maxEnd = plan.maxTime || 1;
      var step = niceStep(maxEnd);
      var tMax = Math.ceil(maxEnd / step) * step;
      if (tMax < maxEnd) tMax += step;

      function X(t) { return ml + (t / tMax) * pw; }

      var svg = el('svg', {
        class: 'parade-chart-svg',
        width: width, height: height,
        viewBox: '0 0 ' + width + ' ' + height,
        role: 'img',
        'aria-label': '各通道时窗占用图，时间单位为拍，左闭右开'
      });
      state.svg = svg;

      var defs = el('defs');
      var pat = el('pattern', {
        id: 'parade-closed-hatch', patternUnits: 'userSpaceOnUse', width: 9, height: 9,
        patternTransform: 'rotate(45)'
      });
      pat.appendChild(el('rect', { width: 9, height: 9, fill: tokens.closedWash }));
      pat.appendChild(el('line', { x1: 0, y1: 0, x2: 0, y2: 9, stroke: tokens.closedHatch, 'stroke-width': 1.4 }));
      defs.appendChild(pat);
      svg.appendChild(defs);

      // ---- 垂直网格 + 顶部时间轴刻度 ----
      var tickCount = Math.round(tMax / step);
      for (var k = 0; k <= tickCount; k++) {
        var t = k * step;
        var x = X(t);
        svg.appendChild(el('line', {
          x1: x, y1: AXIS_H, x2: x, y2: height - PAD_B,
          stroke: tokens.grid, 'stroke-width': 1
        }));
        var label = el('text', {
          x: x, y: 16, 'text-anchor': 'middle',
          class: 'chart-axis-text', fill: tokens.sub,
          'font-size': 11, 'font-variant-numeric': 'tabular-nums'
        }, String(t));
        svg.appendChild(label);
      }
      svg.appendChild(el('line', { x1: ml, y1: AXIS_H, x2: width - mr, y2: AXIS_H, stroke: tokens.axis, 'stroke-width': 1 }));
      // 轴含义已在卡片标题提示中说明（时间单位：拍，左闭右开），此处不再放轴标题以避免与十字线读数重叠。

      // ---- 十字线（跟随指针，吸附整数拍；纯视觉层，不拦截事件）----
      var cross = el('g', { class: 'crosshair-g', visibility: 'hidden', 'pointer-events': 'none' });
      var crossLine = el('line', { y1: AXIS_H, y2: height - PAD_B, stroke: tokens.crosshair, 'stroke-width': 1 });
      var crossChip = el('g');
      var chipRect = el('rect', { rx: 4, ry: 4, height: 18, fill: tokens.tipBg });
      var chipText = el('text', { y: 13, 'text-anchor': 'middle', fill: tokens.tipInk, 'font-size': 11, 'font-variant-numeric': 'tabular-nums' });
      chipText.textContent = '0';
      crossChip.appendChild(chipRect);
      crossChip.appendChild(chipText);
      cross.appendChild(crossLine);
      cross.appendChild(crossChip);
      svg.appendChild(cross);

      // ---- 每行一个通道 ----
      plan.rows.forEach(function (row, ri) {
        var rowY = PLOT_TOP + ri * (ROW_H + ROW_GAP);

        // 行底洗色 + 边框
        svg.appendChild(el('rect', {
          x: ml, y: rowY, width: pw, height: ROW_H, rx: 10, ry: 10,
          fill: tokens.rowWash, stroke: tokens.rowBorder, 'stroke-width': 1
        }));

        // 左侧通道名 + 停用摘要
        var zoneLabel = el('text', {
          x: ml - 12, y: rowY + 30, 'text-anchor': 'end',
          class: 'chart-zone-label', fill: tokens.ink, 'font-size': 13, 'font-weight': 600
        }, row.zone.length > 10 ? row.zone.slice(0, 9) + '…' : row.zone);
        zoneLabel.appendChild(document.createElementNS(SVG_NS, 'title'));
        zoneLabel.lastChild.textContent = '通道：' + row.zone;
        svg.appendChild(zoneLabel);

        var closedSummary = row.closed.length
          ? '停用 ' + row.closed.map(function (c) { return '[' + c[0] + ',' + c[1] + ')'; }).join('')
          : '无停用窗';
        var subLabel = el('text', {
          x: ml - 12, y: rowY + 48, 'text-anchor': 'end',
          class: 'chart-zone-sub', fill: tokens.sub, 'font-size': 10.5
        }, closedSummary.length > 16 ? closedSummary.slice(0, 15) + '…' : closedSummary);
        svg.appendChild(subLabel);

        // 停用窗斜纹带（贯穿行高）
        row.closed.forEach(function (c) {
          var cx = X(c[0]);
          var cw = Math.max(2, X(c[1]) - X(c[0]));
          var cg = el('g', { class: 'closed-mark', tabindex: '0', role: 'img',
            'aria-label': '通道 ' + row.zone + ' 停用窗 [' + c[0] + ',' + c[1] + ')' });
          var crect = el('rect', {
            x: cx, y: rowY + 5, width: cw, height: ROW_H - 10, rx: 6, ry: 6,
            fill: 'url(#parade-closed-hatch)', class: 'closed-rect'
          });
          var hit = el('rect', { x: cx - 3, y: rowY, width: cw + 6, height: ROW_H, fill: 'transparent' });
          cg.appendChild(crect);
          cg.appendChild(hit);
          bindMark(cg, function (ev) {
            showTip(closedTooltip(c, row.zone), ev.clientX, ev.clientY);
          });
          cg.addEventListener('focus', function () {
            var box = crect.getBoundingClientRect();
            showTip(closedTooltip(c, row.zone), box.right, box.top);
          });
          cg.addEventListener('blur', hideTip);
          svg.appendChild(cg);
        });

        // 队伍占用条
        row.bars.forEach(function (b) {
          var color = Palette.colorAt(b.colorSlot, state.theme);
          b.segments.forEach(function (seg) {
            var bx = X(seg[0]) + BAR_GAP / 2;
            var bw = Math.max(3, X(seg[1]) - X(seg[0]) - BAR_GAP);
            var by = rowY + (ROW_H - BAR_H) / 2;
            var bg = el('g', {
              class: 'bar-mark', tabindex: '0', role: 'img',
              'data-team-index': String(b.teamIndex),
              'aria-label': '通道 ' + row.zone + '，队伍 #' + b.id + '，延迟 ' + b.offset +
                ' 拍，占用 [' + seg[0] + ',' + seg[1] + ')'
            });
            var rect = el('rect', {
              class: 'bar-rect', x: bx, y: by, width: bw, height: BAR_H, rx: 4, ry: 4,
              fill: color
            });
            // 条内直接标签：放得下才放（文本宽度估算：字号 11，约 6.2px/字符 + 16 padding）
            var labelText = '#' + b.id;
            var estW = labelText.length * 7 + 14;
            if (bw >= estW) {
              var txt = el('text', {
                x: bx + bw / 2, y: by + BAR_H / 2 + 4, 'text-anchor': 'middle',
                class: 'bar-label', fill: Palette.inkOn(color), 'font-size': 11, 'font-weight': 700,
                'pointer-events': 'none'
              }, labelText);
              bg.appendChild(rect);
              bg.appendChild(txt);
            } else {
              bg.appendChild(rect);
            }
            var hitRect = el('rect', {
              class: 'bar-hit', x: bx - 4, y: rowY + 2, width: Math.max(18, bw + 8), height: ROW_H - 4,
              fill: 'transparent'
            });
            bg.appendChild(hitRect);

            bindMark(bg, function (ev) {
              showTip(barTooltip(b, seg, state.theme), ev.clientX, ev.clientY);
              if (hooks.onHoverTeam) hooks.onHoverTeam(b.teamIndex);
            }, function () {
              hideTip();
              if (hooks.onHoverTeam) hooks.onHoverTeam(null);
            });
            bg.addEventListener('focus', function () {
              var box = rect.getBoundingClientRect();
              showTip(barTooltip(b, seg, state.theme), box.right, box.top);
              if (hooks.onHoverTeam) hooks.onHoverTeam(b.teamIndex);
            });
            bg.addEventListener('blur', function () {
              hideTip();
              if (hooks.onHoverTeam) hooks.onHoverTeam(null);
            });
            svg.appendChild(bg);
          });
        });
      });

      // ---- 十字线交互：监听挂在 SVG 上（标记事件会冒泡），覆盖层不拦截 ----
      var overlay = el('rect', {
        x: ml, y: AXIS_H, width: pw, height: height - PAD_B - AXIS_H,
        fill: 'transparent', class: 'crosshair-layer', 'pointer-events': 'none'
      });
      svg.appendChild(overlay);

      function moveCross(ev) {
        var pt = svgPoint(svg, ev);
        if (pt.x < ml || pt.x > width - mr || pt.y < AXIS_H || pt.y > height - PAD_B) {
          cross.setAttribute('visibility', 'hidden');
          return;
        }
        var t = Math.max(0, Math.min(tMax, Math.round(((pt.x - ml) / pw) * tMax)));
        var x = X(t);
        crossLine.setAttribute('x1', x);
        crossLine.setAttribute('x2', x);
        chipText.textContent = t + ' 拍';
        var cw = Math.max(34, chipText.getComputedTextLength ? chipText.getComputedTextLength() + 12 : 40);
        chipRect.setAttribute('x', x - cw / 2);
        chipRect.setAttribute('y', 2);
        chipRect.setAttribute('width', cw);
        chipText.setAttribute('x', x);
        chipText.setAttribute('y', 15);
        cross.setAttribute('visibility', 'visible');
      }
      svg.addEventListener('pointermove', moveCross);
      svg.addEventListener('pointerleave', function () {
        cross.setAttribute('visibility', 'hidden');
        hideTip();
      });

      container.appendChild(svg);
      applyHighlight();
      return svg;
    }

    function bindMark(g, onShow, onHide) {
      g.addEventListener('pointerenter', function (ev) {
        g.classList.add('mark-hover');
        onShow(ev);
      });
      g.addEventListener('pointermove', function (ev) { onShow(ev); });
      g.addEventListener('pointerleave', function () {
        g.classList.remove('mark-hover');
        hideTip();
        if (onHide) onHide();
      });
    }

    function svgPoint(svg, ev) {
      var pt = svg.createSVGPoint();
      pt.x = ev.clientX; pt.y = ev.clientY;
      var ctm = svg.getScreenCTM();
      if (!ctm) return { x: 0, y: 0 };
      var p = pt.matrixTransform(ctm.inverse());
      return { x: p.x, y: p.y };
    }

    function applyHighlight() {
      if (!state.svg) return;
      var marks = state.svg.querySelectorAll('.bar-mark');
      marks.forEach(function (g) {
        var ti = parseInt(g.getAttribute('data-team-index'), 10);
        if (state.highlight === null) {
          g.classList.remove('dimmed', 'focused');
        } else if (ti === state.highlight) {
          g.classList.add('focused'); g.classList.remove('dimmed');
        } else {
          g.classList.add('dimmed'); g.classList.remove('focused');
        }
      });
    }

    function setHighlight(ti) {
      state.highlight = ti;
      applyHighlight();
    }

    // 响应式：容器宽度变化时重绘（数据不变）；宽度未变（如高度变化、提示层）不重绘
    if (typeof ResizeObserver !== 'undefined') {
      state.ro = new ResizeObserver(function () {
        var w = Math.max(320, Math.floor(container.clientWidth || 720));
        if (state.plan && w !== state.lastWidth) render(state.plan, state.theme);
      });
      state.ro.observe(container);
    } else {
      var onResize = function () {
        var w = Math.max(320, Math.floor(container.clientWidth || 720));
        if (state.plan && w !== state.lastWidth) render(state.plan, state.theme);
      };
      window.addEventListener('resize', onResize);
    }

    return {
      render: render,
      setHighlight: setHighlight,
      hideTip: hideTip,
      destroy: function () { if (state.ro) state.ro.disconnect(); }
    };
  }

  return { createChart: createChart, PALETTE_TOKENS: THEME_TOKENS };
});
