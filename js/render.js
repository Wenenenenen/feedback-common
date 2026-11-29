/* 页渲染与导出：标签图 -> 彩色画布（背景 0 的 alpha=0），支持邻接边高亮叠加 */
(function (G) {
  'use strict';
  var RPG = G.RPG || (G.RPG = {});

  // 把一页标签栅格绘制到给定 canvas；assignment: Map(label->colorIdx)
  function renderPage(canvas, grid, palette, assignment, opts) {
    opts = opts || {};
    var rows = grid.length, cols = grid[0].length;
    canvas.width = cols; canvas.height = rows;
    var ctx = canvas.getContext('2d');
    var img = ctx.createImageData(cols, rows);
    var data = img.data;
    var colorCache = new Map();
    function rgba(label) {
      if (label === 0) return [0, 0, 0, 0];
      var ci = assignment.get(label);
      if (ci == null) return [255, 0, 255, 255]; // 未配色：品红警示
      var key = label + ':' + ci;
      var c = colorCache.get(key);
      if (!c) { c = [palette[ci][0], palette[ci][1], palette[ci][2], 255]; colorCache.set(key, c); }
      return c;
    }
    for (var r = 0; r < rows; r++) {
      for (var c = 0; c < cols; c++) {
        var px = rgba(grid[r][c]);
        var o = (r * cols + c) * 4;
        data[o] = px[0]; data[o + 1] = px[1]; data[o + 2] = px[2]; data[o + 3] = px[3];
      }
    }
    ctx.putImageData(img, 0, 0);

    if (opts.highlightEdge) {
      overlayEdge(ctx, grid, opts.highlightEdge, opts.highlightColor || 'rgba(255,255,255,0.9)');
    }
    return canvas;
  }

  // 在四邻接触的像素位置上叠加高亮描边
  function overlayEdge(ctx, grid, edge, cssColor) {
    var rows = grid.length, cols = grid[0].length;
    ctx.save();
    ctx.fillStyle = cssColor;
    for (var r = 0; r < rows; r++) {
      for (var c = 0; c < cols; c++) {
        var v = grid[r][c];
        if (v !== edge.a && v !== edge.b) continue;
        var other = v === edge.a ? edge.b : edge.a;
        var touch = false;
        if (r > 0 && grid[r - 1][c] === other) touch = true;
        if (r + 1 < rows && grid[r + 1][c] === other) touch = true;
        if (c > 0 && grid[r][c - 1] === other) touch = true;
        if (c + 1 < cols && grid[r][c + 1] === other) touch = true;
        if (touch) ctx.fillRect(c, r, 1, 1);
      }
    }
    ctx.restore();
  }

  function pagePngBlob(canvas) {
    return new Promise(function (resolve) {
      canvas.toBlob(function (blob) { resolve(blob); }, 'image/png');
    });
  }

  async function exportPagePng(model, assignment, pageIdx) {
    var canvas = document.createElement('canvas');
    renderPage(canvas, model.pages[pageIdx], model.palette, assignment);
    var blob = await pagePngBlob(canvas);
    RPG.util.downloadBlob(blob, 'page-' + (pageIdx + 1) + '.png');
  }

  async function exportAllPngs(model, assignment) {
    for (var i = 0; i < model.pages.length; i++) {
      await exportPagePng(model, assignment, i);
    }
  }

  // 颜色表 CSV：标签、颜色号、HEX、RGB、像素总数、目标色、单位最优/实际平方误差
  function buildColorTableCsv(model, assignment) {
    var lines = ['标签,颜色号,HEX,R, G, B,像素总数,目标RGB,平方误差(单色),加权误差(像素×误差)'];
    model.labels.forEach(function (id, li) {
      var ci = assignment.get(id);
      var col = model.palette[ci];
      var tgt = model.targets.get(id);
      var d2 = RPG.util.dist2(col, tgt);
      var w = model.pixelCount.get(id) || 0;
      lines.push([id, ci, RPG.util.rgbHex(col), col[0], col[1], col[2], w,
        tgt.join(' '), d2, w * d2].join(','));
    });
    // 邻接约束附表
    lines.push('');
    lines.push('邻接边,最小距离阈值,实际距离平方,是否满足,出现页');
    model.edgeList.forEach(function (e) {
      var actual = RPG.util.dist2(model.palette[assignment.get(e.a)], model.palette[assignment.get(e.b)]);
      lines.push([e.a + '-' + e.b, e.minDist, actual, actual >= e.minDist ? '是' : '否',
        e.pages.map(function (p) { return p + 1; }).join(' ')].join(','));
    });
    return '﻿' + lines.join('\n');
  }

  function exportColorTable(model, assignment) {
    var csv = buildColorTableCsv(model, assignment);
    var blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    RPG.util.downloadBlob(blob, 'color-table.csv');
  }

  RPG.render = {
    renderPage: renderPage, overlayEdge: overlayEdge,
    exportPagePng: exportPagePng, exportAllPngs: exportAllPngs,
    buildColorTableCsv: buildColorTableCsv, exportColorTable: exportColorTable,
    pagePngBlob: pagePngBlob
  };
})(typeof window !== 'undefined' ? window : globalThis);
