/*!
 * 节庆巡游错峰排练 · 分类色板（固定槽序，颜色跟随队伍 id 升序的槽位，不随筛选重排）。
 *
 * 前 8 槽为 dataviz 参考色板的 CVD 验证顺序（明暗两套均通过相邻对硬门）；
 * 9–12 槽为扩展色，其排列经 scripts/validate_palette.js 穷举 24 种排列后选取
 * 明暗两模式均 ALL CHECKS PASS 的 CLIA 顺序（cyan / lime / indigo / amber）。
 *
 * 12 类已超过全对（all-pairs）可区分上限，因此身份绝不只靠颜色：
 * 每个条内有 `#队号` 直接标签、图例行有文字、左侧队伍卡片与下方表格完整可读，
 * 悬浮提示给出全部数值（dataviz 规范要求的 secondary encoding）。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ParadePalette = factory();
})(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : this), function () {
  'use strict';

  var LIGHT = [
    '#257de0', // 1 blue
    '#f47230', // 2 orange
    '#00b894', // 3 aqua
    '#f2a600', // 4 yellow
    '#ee7fac', // 5 magenta
    '#008a17', // 6 green
    '#6a4ce2', // 7 violet
    '#ec4647', // 8 red
    '#06b6d4', // 9 cyan
    '#84cc16', // 10 lime
    '#4f46e5', // 11 indigo
    '#b45309'  // 12 amber
  ];

  var DARK = [
    '#338ced', // 1
    '#e76624', // 2
    '#00a888', // 3
    '#d28e05', // 4
    '#e24d8b', // 5
    '#0aac23', // 6
    '#9887ef', // 7
    '#eb6263', // 8
    '#0e94b8', // 9
    '#6fa80f', // 10
    '#818cf8', // 11
    '#d97706'  // 12
  ];

  function hexToRgb(hex) {
    var h = String(hex).trim().replace(/^#/, '');
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    var n = parseInt(h, 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
  }

  function relativeLuminance(hex) {
    var c = hexToRgb(hex);
    function chan(v) {
      var s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    }
    return 0.2126 * chan(c.r) + 0.7152 * chan(c.g) + 0.0722 * chan(c.b);
  }

  /** 给定填充色，返回对比度更高的标签墨色（白 / 近黑）。 */
  function inkOn(hex) {
    var L = relativeLuminance(hex);
    var white = 1.05; // (1+0.05)/(0+0.05)
    var dark = (L + 0.05) / 0.05;
    return white >= dark ? '#ffffff' : '#141414';
  }

  function colorsForTheme(theme) {
    return theme === 'dark' ? DARK.slice() : LIGHT.slice();
  }

  function colorAt(slot, theme) {
    var palette = colorsForTheme(theme);
    return palette[((slot % palette.length) + palette.length) % palette.length];
  }

  return {
    LIGHT: LIGHT,
    DARK: DARK,
    colorsForTheme: colorsForTheme,
    colorAt: colorAt,
    inkOn: inkOn,
    hexToRgb: hexToRgb
  };
});
