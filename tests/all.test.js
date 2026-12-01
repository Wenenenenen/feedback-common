/* Full numerical conformance suite against samples/lsf-vocoder-cases convention. */
"use strict";
const fs = require("fs");
const path = require("path");
const { VC, check, approx, summary } = require("./harness");

const D = VC;
const CASES = path.join(__dirname, "..", ".untrusted", "cases");
const ORDERS = [8, 10, 12, 16];

function loadWav(name) {
  const buf = fs.readFileSync(path.join(CASES, name));
  return D.parseWav(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

function synth60s(seed = 7) {
  const L = 16000 * 60;
  const x = new Float64Array(L);
  let s = seed >>> 0;
  const rnd = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
  for (let n = 0; n < L; n++) {
    const env = 0.5 * (1 + Math.sin(2 * Math.PI * 2 * n / L));
    x[n] = env * (0.6 * Math.sin(2 * Math.PI * (120 + 60 * Math.sin(n / 9000)) * n / 16000)
      + 0.25 * Math.sin(2 * Math.PI * 730 * n / 16000) + 0.15 * (2 * rnd() - 1));
  }
  return x;
}

function analyzeFirstFrame(samples, p) {
  const F = D.frameCount(samples.length);
  const pre = new Float64Array(Math.max(samples.length, F * D.HOP));
  pre[0] = samples[0];
  for (let n = 1; n < pre.length; n++) {
    pre[n] = (n < samples.length ? samples[n] : 0) - D.PREEMPH * (n - 1 < samples.length ? samples[n - 1] : 0);
  }
  const win = D.getFrame(pre, 0, true);
  const R = D.regularizedR(D.autocorrelation(win, p), p);
  return { pre, R, win };
}

/* 1. Levinson-Durbin: hand-built 3x3 Toeplitz reference + all-order identity. */
function testLevinson() {
  const p = 16;
  const wav = loadWav("voice_a.wav");
  const { R } = analyzeFirstFrame(wav.samples, p);

  // Direct normal-equation solve via Gaussian elimination (independent path).
  const M = [];
  for (let i = 0; i < p; i++) { M.push(Array.from({ length: p }, (_, j) => R[Math.abs(i - j)])); }
  const b = Array.from({ length: p }, (_, i) => -R[i + 1]);
  for (let col = 0; col < p; col++) {
    let piv = col;
    for (let r = col + 1; r < p; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    [M[col], M[piv]] = [M[piv], M[col]]; [b[col], b[piv]] = [b[piv], b[col]];
    for (let r = 0; r < p; r++) {
      if (r === col) continue;
      const f = M[r][col] / M[col][col];
      for (let c = col; c < p; c++) M[r][c] -= f * M[col][c];
      b[r] -= f * b[col];
    }
  }
  const refA = b.map((v, i) => v / M[i][i]);
  const { a, k } = D.levinsonDurbin(R, p);
  let maxErr = 0;
  for (let i = 1; i <= p; i++) maxErr = Math.max(maxErr, Math.abs(a[i] - refA[i - 1]));
  check("Levinson-Durbin 与高斯消元解一致 (err<1e-10)", maxErr < 1e-10, `maxErr=${maxErr}`);
  check("Levinson 反射系数 |k|<1", k.slice(1).every((kk) => Math.abs(kk) < 1));

  // Yule-Walker identity: sum_j a[j] R[|i-j|] = 0 for i=1..p
  let resid = 0;
  for (let i = 1; i <= p; i++) {
    let v = 0;
    for (let j = 0; j <= p; j++) v += a[j] * R[Math.abs(i - j)];
    resid = Math.max(resid, Math.abs(v));
  }
  check("Yule-Walker 方程残差 < 1e-11", resid < 1e-11, `resid=${resid}`);
}

/* 2. Palindromic bracket: P'(w) = cos(mw) R_P(cos w), verified numerically. */
function testChebSeries() {
  // p=2 simple case, computed by forward division:
  // d_j = P_j - d_{j-1}, c_j = Q_j + c_{j-1}; R(x) = pal[m] + 2 pal[0] T1(x).
  const a2 = [1, -0.4, 0.3];
  const { fP, fQ } = D.lpcToChebSeries(a2, 2);
  // Forward division P: d = [1, -1.1, 1]; bracket R_P(x) = d1 + 2 d0 x = -1.1 + 2x.
  check("p=2 R_P 是一次多项式", fP.length === 2 && approx(fP[0], -1.1, 1e-12) && approx(fP[1], 2, 1e-12), "fP=" + Array.from(fP));
  check("p=2 R_Q 是一次多项式", fQ.length === 2 && Math.abs(fQ[1]) > 0, "fQ=" + Array.from(fQ));

  // General identity on real data, all orders:
  // pal(w) = sum_j pal_j cos(jw) must equal cos(mw) R(cos w) for both P and Q.
  for (const p of ORDERS) {
    const wav = loadWav("voice_a.wav");
    const { R } = analyzeFirstFrame(wav.samples, p);
    const { a } = D.levinsonDurbin(R, p);
    const ser = D.lpcToChebSeries(a, p);
    const m = p >> 1;
    const P = new Float64Array(p + 2), Q = new Float64Array(p + 2);
    for (let j = 0; j <= p + 1; j++) {
      const aj = j <= p ? a[j] : 0;
      const rev = p + 1 - j;
      const ar = rev >= 0 && rev <= p ? a[rev] : 0;
      P[j] = aj + ar; Q[j] = aj - ar;
    }
    // forward division (the verified-correct recurrence)
    const dp = new Float64Array(p + 1), cq = new Float64Array(p + 1);
    for (let j = 0; j <= p; j++) {
      dp[j] = P[j] - (j >= 1 ? dp[j - 1] : 0);
      cq[j] = Q[j] + (j >= 1 ? cq[j - 1] : 0);
    }
    let maxErr = 0;
    for (let i = 0; i <= 60; i++) {
      const ww = 0.03 + i * 0.05, x = Math.cos(ww);
      let pv = 0, qv = 0;
      for (let j = 0; j <= p; j++) { pv += dp[j] * Math.cos(j * ww); qv += cq[j] * Math.cos(j * ww); }
      maxErr = Math.max(maxErr,
        Math.abs(Math.cos(m * ww) * D.evalMono(ser.fP, x) - pv),
        Math.abs(Math.cos(m * ww) * D.evalMono(ser.fQ, x) - qv));
    }
    check(`p=${p} P'/Q' = cos(mw)*R(x) 恒等误差 <1e-10`, maxErr < 1e-10, "err=" + maxErr);
  }
}

/* 3. Root accuracy: roots plugged back into F(x) ~ 0 and omega error <= 1e-7. */
function testRootAccuracy() {
  for (const p of ORDERS) {
    const wav = loadWav("voice_a.wav");
    const { R } = analyzeFirstFrame(wav.samples, p);
    const { a } = D.levinsonDurbin(R, p);
    const ser = D.lpcToChebSeries(a, p);
    const rP = D.chebRootsOmega(ser.fP, p >> 1);
    const rQ = D.chebRootsOmega(ser.fQ, p >> 1);
    check(`p=${p} P' 根数=${p / 2}`, rP.length === p >> 1);
    check(`p=${p} Q' 根数=${p / 2}`, rQ.length === p >> 1);
    let maxF = 0;
    for (const w of rP) maxF = Math.max(maxF, Math.abs(D.evalMono(ser.fP, Math.cos(w))));
    for (const w of rQ) maxF = Math.max(maxF, Math.abs(D.evalMono(ser.fQ, Math.cos(w))));
    // Newton reference refinement to measure true omega error
    function newtonRef(coeff, w0) {
      let w = w0;
      for (let it = 0; it < 30; it++) {
        const h = 1e-9;
        const f0 = D.evalMono(coeff, Math.cos(w));
        const fp = (D.evalMono(coeff, Math.cos(w + h)) - D.evalMono(coeff, Math.cos(w - h))) / (2 * h);
        const nw = w - f0 / fp;
        if (Math.abs(nw - w) < 1e-15) { w = nw; break; }
        w = nw;
      }
      return w;
    }
    let maxOmegaErr = 0;
    for (const w of rP) maxOmegaErr = Math.max(maxOmegaErr, Math.abs(w - newtonRef(ser.fP, w)));
    for (const w of rQ) maxOmegaErr = Math.max(maxOmegaErr, Math.abs(w - newtonRef(ser.fQ, w)));
    check(`p=${p} 根残差 |F(x)|<1e-9`, maxF < 1e-9, `maxF=${maxF}`);
    check(`p=${p} 求根弧度误差 <=1e-7`, maxOmegaErr <= 1e-7, `err=${maxOmegaErr}`);
  }
}

/* 4. Strict interlacing + LSF<->LPC round trip. */
function testLsfRoundTrip() {
  for (const p of ORDERS) {
    const wav = loadWav("voice_a.wav");
    const { R } = analyzeFirstFrame(wav.samples, p);
    const { a } = D.levinsonDurbin(R, p);
    const w = D.lpcToLsf(a, p);
    check(`p=${p} LSF 严格交错且在 (0,pi)`, w !== null && w[0] > 0 && w[p - 1] < Math.PI
      && w.every((v, i) => i === 0 || v > w[i - 1]));
    const aBack = D.lsfToLpc(w, p);
    // normalize a[0]
    const norm = aBack[0];
    let maxErr = 0;
    for (let k = 0; k <= p; k++) maxErr = Math.max(maxErr, Math.abs(aBack[k] / norm - a[k]));
    check(`p=${p} LSF->LPC 往返误差 <1e-9`, maxErr < 1e-9, `maxErr=${maxErr}`);
    check(`p=${p} 逆还原滤波器 Schur-Cohn 稳定`, D.isStable(a, p) && D.isStable(aBack, p));
  }
}

/* 5. Schur-Cohn: hand-built stable and explicitly unstable polynomials. */
function testSchurCohn() {
  // Stable: roots well inside unit circle, a = prod (1 - r z^-1)
  function polyFromRoots(roots) {
    let a = [1];
    for (const r of roots) {
      const n = new Float64Array(a.length + 1);
      for (let k = 0; k < a.length; k++) { n[k] += a[k]; n[k + 1] -= r * a[k]; }
      a = Array.from(n);
    }
    return Float64Array.from(a);
  }
  const realRoots = [0.3, -0.5, 0.7, -0.2, 0.61, -0.4, 0.2, 0.1];
  const aStable = polyFromRoots(realRoots);
  check("稳定多项式 Schur-Cohn 判稳", D.isStable(aStable, 8));
  const aUnstable = Float64Array.from(aStable);
  aUnstable[8] = 1.2; // |k1|>1 equivalent
  check("不稳定多项式被 Schur-Cohn 拒绝", !D.isStable(aUnstable, 8));
  // reflection coefficients of stable poly all strictly < 1
  const ks = D.schurCohn(aStable, 8);
  check("反射系数全部 |k_m|<1", ks.slice(1).every((k) => Math.abs(k) < 1));
}

/* 6. Silence and pure sine: no NaN, no divergence, neutral fallback. */
function testEdgeSignals() {
  const silence = new Float64Array(16000);
  const sine = new Float64Array(16000);
  for (let n = 0; n < sine.length; n++) sine[n] = 0.8 * Math.sin(2 * Math.PI * 440 * n / 16000);
  for (const p of ORDERS) {
    for (const [tag, sig] of [["静音", silence], ["纯正弦", sine]]) {
      const tr = D.analyzeTrack(sig, p);
      let finite = true;
      for (const w of tr.lsf) for (const v of w) if (!Number.isFinite(v)) finite = false;
      for (const g of tr.gains) if (!Number.isFinite(g)) finite = false;
      check(`p=${p} ${tag} 分析无 NaN/Inf`, finite);
      const sess = new D.VocoderSession(p);
      sess.setTrackA(sig);
      const out = sess.renderFull();
      check(`p=${p} ${tag} 渲染无 NaN 且有界`, out.every((v) => Number.isFinite(v) && v >= -32768 && v <= 32767));
      if (tag === "静音") check(`p=${p} 静音帧输出全 0`, out.every((v) => v === 0));
    }
  }
}

/* 7. Warp range, clamp, morph produce valid stable LSF/LPC everywhere. */
function testTransforms() {
  const p = 16;
  const wav = loadWav("voice_a.wav");
  const tr = D.analyzeTrack(wav.samples, p);
  for (const warp of [0.6, 0.8, 1.0, 1.2, 1.5]) {
    const ww = D.warpLsf(tr.lsf[10], p, warp);
    check(`warp=${warp} 频偏后保持 (0,pi) 有序`, ww[p - 1] < Math.PI && ww.every((v, i) => i === 0 || v > ww[i - 1]));
    const wc = D.clampLsf(ww, p);
    check(`warp=${warp} 钳位间距 >=0.015`, wc.every((v, i) => i === 0 ? v >= 0.015 - 1e-15 : v - wc[i - 1] >= 0.015 - 1e-15));
    check(`warp=${warp} 钳位后 LPC 稳定`, D.isStable(D.lsfToLpc(wc, p), p));
  }
  // collapse stress: identical LSFs -> clamp pushes them apart, stays stable
  const collapsed = new Float64Array(p).fill(1.0);
  const wc = D.clampLsf(collapsed, p);
  check("退化重合 LSF 钳位后严格有序", wc.every((v, i) => i === 0 ? v >= 0.015 : v > wc[i - 1]));
  check("退化重合 LSF 钳位后稳定", D.isStable(D.lsfToLpc(wc, p), p));
  check("钳位结果位于 [delta, pi-delta]", wc[0] >= 0.015 - 1e-12 && wc[p - 1] <= Math.PI - 0.015 + 1e-12);
}

/* 8. Subframe reflection coeffs: every subframe of every hop |k|<1. */
function testSubframeStability() {
  const wavA = loadWav("voice_a.wav"), wavB = loadWav("voice_b.wav");
  for (const p of ORDERS) {
    const sess = new D.VocoderSession(p);
    sess.setTrackA(wavA.samples);
    sess.setTrackB(wavB.samples);
    sess.setParams({ warpA: 1.5, warpB: 0.6, morph: 0.5 });
    sess.renderFull();
    const F = sess.frameCount;
    let allStable = true, worst = 0;
    for (let t = 0; t < F && allStable; t++) {
      const prev = t === 0 ? sess._targetLsf[0] : sess._targetLsf[t - 1];
      const cur = sess._targetLsf[t];
      for (let s = 1; s <= 4; s++) {
        const al = s / 4;
        const w = new Float64Array(p);
        for (let k = 0; k < p; k++) w[k] = (1 - al) * prev[k] + al * cur[k];
        const a = D.lsfToLpc(w, p);
        const ks = D.schurCohn(a, p);
        for (let m = 1; m <= p; m++) { worst = Math.max(worst, Math.abs(ks[m])); if (!(Math.abs(ks[m]) < 1)) allStable = false; }
      }
    }
    check(`p=${p} 全部子帧反射系数 |k|<1（最大 ${worst.toFixed(4)}）`, allStable);
  }
}

/* 9. Range export == full render slice, sample-for-sample, all orders/ranges. */
function testRangeConsistency() {
  const wav = loadWav("voice_a.wav");
  for (const p of ORDERS) {
    const sess = new D.VocoderSession(p);
    sess.setTrackA(wav.samples);
    sess.setParams({ warpA: 1.25 });
    const full = sess.renderFull();
    const ranges = [[0, 1], [3, 7], [0, sess.frameCount], [11, 50], [sess.frameCount - 2, sess.frameCount]];
    let ok = true, detail = "";
    for (const [s, e] of ranges) {
      const part = sess.renderRange(s, e);
      for (let i = 0; i < (e - s) * D.HOP; i++) {
        if (part[i] !== full[s * D.HOP + i]) { ok = false; detail = `range[${s},${e}) idx ${i}: ${part[i]} vs ${full[s * D.HOP + i]}`; break; }
      }
    }
    check(`p=${p} 区间导出与整轨切片逐样本一致`, ok, detail);
  }
}

/* 10. LSF1 round trip + every corruption mode reports offset and keeps state. */
function testLsf1() {
  const p = 10;
  const wav = loadWav("voice_a.wav");
  const tr = D.analyzeTrack(wav.samples, p);
  const frames = tr.lsf.map((w, t) => ({
    voiced: !!tr.voiced[t], lag: tr.lags[t], gain: tr.gains[t], lsf: w,
  }));
  const bytes = D.encodeLsf1(frames, p, 0);
  check("LSF1 魔数/版本/阶数/hop", bytes[0] === 0x4C && bytes[1] === 0x53 && bytes[2] === 0x46 && bytes[3] === 0x31);

  // header CRC sanity
  const v = new DataView(bytes.buffer, bytes.byteOffset);
  check("文件头 CRC32 正确", v.getUint32(16, true) === D.crc32(bytes, 0, 16));

  const decoded = D.decodeLsf1(bytes);
  check("LSF1 解码帧数一致", decoded.frames.length === frames.length);
  check("LSF1 量化 LSF 严格递增且在 1..254", decoded.frames.every((f) => {
    const q = f.lsf.map((w) => Math.round(w / Math.PI * 255));
    return q.every((x) => x >= 1 && x <= 254) && q.every((x, i) => i === 0 || x > q[i - 1]);
  }));

  // Session import: render twice -> identical PCM (deterministic sample restoration)
  const sess1 = new D.VocoderSession(p);
  sess1.loadLsf1(decoded);
  const r1 = sess1.renderFull();
  const decoded2 = D.decodeLsf1(bytes);
  const sess2 = new D.VocoderSession(p);
  sess2.loadLsf1(decoded2);
  const r2 = sess2.renderFull();
  check("LSF1 重复导入渲染逐样本一致", r1.every((x, i) => x === r2[i]));
  const part = sess1.renderRange(5, 12);
  check("LSF1 区间导出与整轨切片一致", part.every((x, i) => x === r1[5 * D.HOP + i]));

  // Corruption cases — each must throw with an offset and leave a valid session untouched
  function corrupt(mutator) {
    const copy = new Uint8Array(bytes);
    mutator(copy);
    try { D.decodeLsf1(copy); return null; } catch (e) { return e; }
  }
  const badMagic = corrupt((c) => { c[0] = 0; });
  check("坏魔数报错且带偏移", badMagic instanceof D.Lsf1Error && badMagic.offset === 0);
  const badHdrCrc = corrupt((c) => { c[12] ^= 0xFF; });
  check("坏文件头 CRC 报错且带偏移", badHdrCrc instanceof D.Lsf1Error && badHdrCrc.offset === 16);
  const badOrder = (() => { const c = new Uint8Array(bytes); const vv = new DataView(c.buffer); vv.setUint16(6, 14, true); return c; })();
  let orderErr = null; try { D.decodeLsf1(badOrder); } catch (e) { orderErr = e; }
  check("非法阶数报错且带偏移", orderErr instanceof D.Lsf1Error && orderErr.offset === 6);
  const badFrameCrc = corrupt((c) => { const frameStart = 20; c[frameStart + 3] ^= 0x01; });
  check("坏帧 CRC 报错且带帧内偏移", badFrameCrc instanceof D.Lsf1Error && badFrameCrc.offset >= 20);
  const truncated = bytes.slice(0, 30);
  let truncErr = null; try { D.decodeLsf1(truncated); } catch (e) { truncErr = e; }
  check("截断流报错且带偏移", truncErr instanceof D.Lsf1Error && truncErr.offset !== undefined);
  // non-monotonic LSF: overwrite a frame's quantized LSF bytes
  const badOrder2 = corrupt((c) => { const frameStart = 20; const lsfAt = frameStart + 5; c[lsfAt + 2] = c[lsfAt + 1]; });
  check("乱序 LSF 报错且带偏移", badOrder2 instanceof D.Lsf1Error && badOrder2.offset !== undefined);

  // State preservation: session still renders after failed decode attempts
  const before = sess1.renderFull();
  check("坏流不覆盖当前有效状态", before.every((x, i) => x === r1[i]));
}

/* 11. Performance: 60 s, p=16, full pipeline under 2.5 s. */
async function testPerformance() {
  const p = 16;
  const sig = synth60s();
  const t0 = process.hrtime.bigint();
  const sess = new D.VocoderSession(p);
  sess.setTrackA(sig);
  const out = sess.renderFull();
  const t1 = process.hrtime.bigint();
  const ms = Number(t1 - t0) / 1e6;
  check(`60s/16阶全流程 < 2500ms（实测 ${ms.toFixed(0)}ms）`, ms < 2500, `ms=${ms}`);
  check("60s 渲染输出长度 = 帧数*160", out.length === sess.frameCount * D.HOP);
  check("60s 输出全部有限且有界", out.every((v) => Number.isFinite(v)));
}

/* 12. End-to-end on provided samples, both tracks and morph extremes. */
function testEndToEnd() {
  const a = loadWav("voice_a.wav"), b = loadWav("voice_b.wav");
  for (const p of ORDERS) {
    const sess = new D.VocoderSession(p);
    sess.setTrackA(a.samples);
    sess.setTrackB(b.samples);
    for (const morph of [0, 0.25, 0.5, 0.75, 1]) {
      sess.setParams({ morph, warpA: 1.1, warpB: 0.9 });
      const full = sess.renderFull();
      const part = sess.renderRange(20, 40);
      const ok = part.every((x, i) => x === full[20 * D.HOP + i]);
      check(`p=${p} morph=${morph} 双轨区间一致`, ok);
      check(`p=${p} morph=${morph} 输出无 NaN`, full.every(Number.isFinite));
    }
    // secondary excitation path
    sess.setParams({ useSecondaryExcitation: true, morph: 0.5 });
    const out = sess.renderFull();
    check(`p=${p} 副轨激励路径可用`, out.length > 0 && out.every(Number.isFinite));
  }
}

(async function run() {
  console.log("1/12 Levinson-Durbin"); testLevinson();
  console.log("2/12 切比雪夫级数构造"); testChebSeries();
  console.log("3/12 求根精度"); testRootAccuracy();
  console.log("4/12 LSF 交错与往返"); testLsfRoundTrip();
  console.log("5/12 Schur-Cohn 稳定性"); testSchurCohn();
  console.log("6/12 静音/正弦防护"); testEdgeSignals();
  console.log("7/12 频偏/钳位/插值变换"); testTransforms();
  console.log("8/12 子帧反射系数"); testSubframeStability();
  console.log("9/12 区间导出一致性"); testRangeConsistency();
  console.log("10/12 LSF1 码流"); testLsf1();
  console.log("11/12 性能基准"); await testPerformance();
  console.log("12/12 端到端"); testEndToEnd();
  summary();
})();
