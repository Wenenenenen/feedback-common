/* 通用小工具：颜色、下载、DOM */
(function (G) {
  'use strict';
  var RPG = G.RPG || (G.RPG = {});

  function dist2(a, b) {
    var dr = a[0] - b[0], dg = a[1] - b[1], db = a[2] - b[2];
    return dr * dr + dg * dg + db * db;
  }

  function rgbCss(c, alpha) {
    if (alpha === undefined) return 'rgb(' + c[0] + ',' + c[1] + ',' + c[2] + ')';
    return 'rgba(' + c[0] + ',' + c[1] + ',' + c[2] + ',' + alpha + ')';
  }

  function rgbHex(c) {
    function h(x) { var s = x.toString(16); return s.length === 1 ? '0' + s : s; }
    return '#' + h(c[0]) + h(c[1]) + h(c[2]);
  }

  function isInt(v) { return typeof v === 'number' && Number.isInteger(v); }

  function isRgb(v) {
    return Array.isArray(v) && v.length === 3 &&
      isInt(v[0]) && isInt(v[1]) && isInt(v[2]) &&
      v[0] >= 0 && v[0] <= 255 && v[1] >= 0 && v[1] <= 255 && v[2] >= 0 && v[2] <= 255;
  }

  function downloadBlob(blob, name) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      URL.revokeObjectURL(url);
      a.remove();
    }, 100);
  }

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (k === 'class') node.className = attrs[k];
        else if (k === 'text') node.textContent = attrs[k];
        else if (k === 'html') node.innerHTML = attrs[k];
        else if (k.slice(0, 2) === 'on' && typeof attrs[k] === 'function') {
          node.addEventListener(k.slice(2).toLowerCase(), attrs[k]);
        } else if (attrs[k] !== null && attrs[k] !== undefined) {
          node.setAttribute(k, attrs[k]);
        }
      });
    }
    (children || []).forEach(function (ch) {
      if (ch == null) return;
      node.appendChild(typeof ch === 'string' ? document.createTextNode(ch) : ch);
    });
    return node;
  }

  function swatch(color, title) {
    return el('span', {
      class: 'swatch',
      title: title || '',
      style: 'background:' + (color ? rgbCss(color) : 'transparent')
    });
  }

  function fmt(n) { return Number(n).toLocaleString('zh-CN'); }

  RPG.util = { dist2: dist2, rgbCss: rgbCss, rgbHex: rgbHex, isInt: isInt, isRgb: isRgb,
    downloadBlob: downloadBlob, el: el, swatch: swatch, fmt: fmt };
})(typeof window !== 'undefined' ? window : globalThis);
