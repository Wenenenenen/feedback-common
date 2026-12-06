/*
 * 光照候选复用核心引擎（手写两阶段加权选样，不用现成蓄水池库）。
 * 整数约定见 samples/light-reuse-cases.zip 内的 format.md：
 *  - 随机状态起于 seed，r = (1664525*r + 1013904223) mod 2^32，逐槽推进，各帧共用。
 *  - 候选更新：先加 w 到 weight、n 到 count，再仅当 r*weight < w*2^32（精确整数）选中。
 *  - 第一阶段每像素 3 槽（本地灯×2、prev 对应像素上帧第二阶段记录），第二阶段每像素
 *    4 槽（左右上下邻居的本帧第一阶段快照），缺失/跳过/零权槽都消耗随机字。
 *  - 复用：n = min(8, 来源 count)，w = n*来源 gain*当前像素对来源灯的分数，w 为 0 也加 n。
 *  - gain = min(4096, floor(weight/(count*p)))，p 为当前像素对选中灯的分数。
 *  - brightness256 = 8*gain*当前灯分（选中灯可见时），遮挡不改第二阶段记录。
 *
 * 浏览器挂 window.LightReuseEngine，Node 下 module.exports，供页面与校验脚本共用。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.LightReuseEngine = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var NUM_LIGHTS = 8;
  var MAX_GAIN = 4096;
  var REUSE_CAP = 8;
  var MAX_TOTAL_PIXELS = 240000;
  var TWO_POW_32 = 1n << 32n;

  function validateScene(scene) {
    if (!scene || typeof scene !== "object") throw new Error("输入不是 JSON 对象");
    var w = scene.width, h = scene.height;
    if (!Number.isInteger(w) || w <= 0) throw new Error("width 必须为正整数");
    if (!Number.isInteger(h) || h <= 0) throw new Error("height 必须为正整数");
    if (!Number.isInteger(scene.seed) || scene.seed < 0 || scene.seed > 4294967295)
      throw new Error("seed 必须为无符号 32 位整数");
    if (!Array.isArray(scene.frames) || scene.frames.length === 0)
      throw new Error("frames 必须为非空数组");
    var perFrame = w * h, total = 0;
    for (var k = 0; k < scene.frames.length; k++) {
      var frame = scene.frames[k];
      if (!Array.isArray(frame)) throw new Error("第 " + k + " 帧不是像素数组");
      if (frame.length !== perFrame)
        throw new Error("第 " + k + " 帧像素数 " + frame.length + " 不等于 width×height=" + perFrame);
      total += frame.length;
      for (var i = 0; i < frame.length; i++) {
        var px = frame[i];
        if (!Number.isInteger(px.surface) || px.surface < 0 || px.surface > 65535)
          throw new Error("第 " + k + " 帧像素 " + i + " 的 surface 越界");
        if (!Number.isInteger(px.prev) || px.prev < -1 || px.prev >= perFrame)
          throw new Error("第 " + k + " 帧像素 " + i + " 的 prev 非法");
        if (k === 0 && px.prev !== -1) throw new Error("第一帧像素的 prev 必须为 -1");
        if (!Array.isArray(px.local) || px.local.length !== 2 ||
            !px.local.every(function (l) { return Number.isInteger(l) && l >= 0 && l < NUM_LIGHTS; }))
          throw new Error("第 " + k + " 帧像素 " + i + " 的 local 须为两个灯号");
        if (!Array.isArray(px.score) || px.score.length !== NUM_LIGHTS ||
            !px.score.every(function (s) { return Number.isInteger(s) && s >= 0 && s <= 255; }))
          throw new Error("第 " + k + " 帧像素 " + i + " 的 score 须为 8 项 0..255");
        if (!Number.isInteger(px.visible) || px.visible < 0 || px.visible > 255)
          throw new Error("第 " + k + " 帧像素 " + i + " 的 visible 越界");
      }
    }
    if (total > MAX_TOTAL_PIXELS)
      throw new Error("各帧累计像素 " + total + " 超过上限 " + MAX_TOTAL_PIXELS);
    return { perFrame: perFrame, total: total };
  }

  /*
   * 计算全部帧。返回 {
   *   frames: [ { tLight,tWeight,tCount,tGain, sLight,sWeight,sCount,sGain, bright } ],
   *   surfaces: [Int32Array per frame],
   *   elapsedMs
   * }
   * 灯号用 -1 表示 null；weight 上界约 4.2e7，Float64 精确。
   */
  function computeFrames(scene) {
    var meta = validateScene(scene);
    var width = scene.width, height = scene.height, perFrame = meta.perFrame;
    var t0 = (typeof performance !== "undefined" ? performance : Date).now();

    var r = scene.seed >>> 0;
    function nextR() {
      r = (Math.imul(1664525, r) + 1013904223) >>> 0;
      return r;
    }

    var frames = [];
    var surfaces = [];
    var prevS2 = null;      // 上一帧第二阶段记录（typed arrays）
    var prevSurface = null;

    for (var k = 0; k < scene.frames.length; k++) {
      var pixels = scene.frames[k];
      var surface = new Int32Array(perFrame);
      var scores = new Int32Array(perFrame * NUM_LIGHTS);
      var i, px, li;

      // ---- 第一阶段（temporal）：空记录起步，槽序 = 本地灯×2、prev 槽
      var tLight = new Int8Array(perFrame).fill(-1);
      var tWeight = new Float64Array(perFrame);
      var tCount = new Int32Array(perFrame);
      var tGain = new Int32Array(perFrame);

      for (i = 0; i < perFrame; i++) {
        px = pixels[i];
        surface[i] = px.surface;
        for (li = 0; li < NUM_LIGHTS; li++) scores[i * NUM_LIGHTS + li] = px.score[li];

        var light = -1, weight = 0, count = 0, w, n, cand, rr;

        // 本地灯槽 ×2：n=1，w=当前灯分×256
        for (li = 0; li < 2; li++) {
          cand = px.local[li];
          w = px.score[cand] * 256;
          rr = nextR();
          weight += w; count += 1;
          if (w > 0 && BigInt(rr) * BigInt(weight) < BigInt(w) * TWO_POW_32) light = cand;
        }

        // prev 槽：上一帧对应像素的第二阶段记录；缺失也消耗随机字
        rr = nextR();
        w = 0; n = 0; cand = -1;
        if (prevS2 !== null && px.prev >= 0) {
          var j = px.prev;
          var sl = prevS2.light[j];
          if (sl >= 0 && prevSurface[j] === px.surface) {
            n = Math.min(REUSE_CAP, prevS2.count[j]);
            w = n * prevS2.gain[j] * px.score[sl];
            cand = sl;
          }
        }
        weight += w; count += n;
        if (w > 0 && BigInt(rr) * BigInt(weight) < BigInt(w) * TWO_POW_32) light = cand;

        // 阶段结束：按当前像素对选中灯的分数 p 计算 gain
        var gain = 0;
        if (light >= 0) {
          var p = px.score[light];
          if (p > 0) gain = Math.min(MAX_GAIN, Math.floor(weight / (count * p)));
        }
        tLight[i] = light; tWeight[i] = weight; tCount[i] = count; tGain[i] = gain;
      }

      // ---- 第二阶段（spatial）：以本像素第一阶段为起点，读同一份第一阶段快照的四邻
      var sLight = new Int8Array(perFrame).fill(-1);
      var sWeight = new Float64Array(perFrame);
      var sCount = new Int32Array(perFrame);
      var sGain = new Int32Array(perFrame);
      var bright = new Int32Array(perFrame);

      for (i = 0; i < perFrame; i++) {
        px = pixels[i];
        var light2 = tLight[i], weight2 = tWeight[i], count2 = tCount[i];
        var x = i % width, y = (i / width) | 0;
        for (var d = 0; d < 4; d++) {
          var jj;
          if (d === 0) jj = x > 0 ? i - 1 : -1;            // 左
          else if (d === 1) jj = x < width - 1 ? i + 1 : -1; // 右
          else if (d === 2) jj = y > 0 ? i - width : -1;     // 上
          else jj = y < height - 1 ? i + width : -1;         // 下
          var rr2 = nextR(); // 越界槽跳过，仍消耗随机字
          var w2 = 0, n2 = 0, cand2 = -1;
          if (jj >= 0) {
            var sl2 = tLight[jj];
            if (sl2 >= 0 && surface[jj] === px.surface) {
              n2 = Math.min(REUSE_CAP, tCount[jj]);
              w2 = n2 * tGain[jj] * px.score[sl2];
              cand2 = sl2;
            }
          }
          weight2 += w2; count2 += n2;
          if (w2 > 0 && BigInt(rr2) * BigInt(weight2) < BigInt(w2) * TWO_POW_32) light2 = cand2;
        }
        var gain2 = 0;
        if (light2 >= 0) {
          var p2 = px.score[light2];
          if (p2 > 0) gain2 = Math.min(MAX_GAIN, Math.floor(weight2 / (count2 * p2)));
        }
        sLight[i] = light2; sWeight[i] = weight2; sCount[i] = count2; sGain[i] = gain2;
        // 遮挡只把最终亮度置零，不改第二阶段记录
        bright[i] = (light2 >= 0 && ((px.visible >> light2) & 1) === 1)
          ? 8 * gain2 * px.score[light2] : 0;
      }

      frames.push({
        tLight: tLight, tWeight: tWeight, tCount: tCount, tGain: tGain,
        sLight: sLight, sWeight: sWeight, sCount: sCount, sGain: sGain,
        bright: bright,
      });
      surfaces.push(surface);
      prevS2 = { light: sLight, weight: sWeight, count: sCount, gain: sGain };
      prevSurface = surface;
    }

    var t1 = (typeof performance !== "undefined" ? performance : Date).now();
    return { frames: frames, surfaces: surfaces, elapsedMs: t1 - t0 };
  }

  function recOrNull(light, weight, count, gain) {
    return { light: light < 0 ? null : light, weight: weight, count: count, gain: gain };
  }

  /* 导出某一帧：{ frame, width, height, pixels:[{temporal, spatial, brightness256}] } */
  function exportFrame(scene, computed, k) {
    var f = computed.frames[k];
    var pixels = [];
    for (var i = 0; i < f.bright.length; i++) {
      pixels.push({
        temporal: recOrNull(f.tLight[i], f.tWeight[i], f.tCount[i], f.tGain[i]),
        spatial: recOrNull(f.sLight[i], f.sWeight[i], f.sCount[i], f.sGain[i]),
        brightness256: f.bright[i],
      });
    }
    return { frame: k, width: scene.width, height: scene.height, pixels: pixels };
  }

  return {
    NUM_LIGHTS: NUM_LIGHTS,
    MAX_GAIN: MAX_GAIN,
    REUSE_CAP: REUSE_CAP,
    MAX_TOTAL_PIXELS: MAX_TOTAL_PIXELS,
    validateScene: validateScene,
    computeFrames: computeFrames,
    exportFrame: exportFrame,
  };
});
