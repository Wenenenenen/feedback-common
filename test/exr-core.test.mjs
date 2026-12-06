// Node test suite for exr-core. Run: node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { promisify } from "node:util";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const EXR = require("../src/exr-core.js");
// OpenEXR stores zlib-wrapped deflate streams (0x78.. header + adler32),
// matching python's zlib.decompress — NOT raw deflate.
const inflate = promisify(zlib.inflate);
const deflate = promisify(zlib.deflate);
EXR.setZlib({
  inflate: async (b) => inflate(b),
  deflate: async (b) => deflate(b),
});

const here = path.dirname(fileURLToPath(import.meta.url));
const samples = path.resolve(here, "../samples/unpacked");

async function load(name) {
  const bytes = new Uint8Array(await readFile(path.join(samples, name)));
  return EXR.parseEXR(bytes);
}

/* ---------------- HALF bit-level ---------------- */
test("half: zeros, normals, subnormal, inf, nan", () => {
  const cases = [
    [0x0000, 0.0], [0x8000, -0.0], [0x3c00, 1.0], [0xbc00, -1.0],
    [0x4000, 2.0], [0x3800, 0.5], [0x3a66, 0.7998046875],
    [0x3555, 0.333251953125], [0x7c00, Infinity], [0xfc00, -Infinity],
    [0x0007, (7 / 1024) * 2 ** -14], [0x8007, -(7 / 1024) * 2 ** -14],
  ];
  for (const [bits, want] of cases) {
    const got = EXR.halfToFloat(bits);
    if (Number.isNaN(want)) assert.ok(Number.isNaN(got));
    else assert.ok(Object.is(got, want) || got === want, `bits ${bits.toString(16)} -> ${got} want ${want}`);
  }
  assert.ok(Number.isNaN(EXR.halfToFloat(0x7e01)));
  assert.ok(Number.isNaN(EXR.halfToFloat(0x7fff)));
  assert.equal(EXR.classifyHalf(0x0007), "subnormal");
  assert.equal(EXR.classifyHalf(0x7c00), "inf");
  assert.equal(EXR.classifyHalf(0x7e01), "nan");
  assert.equal(EXR.classifyHalf(0x3c00), "normal");
});

test("half: f32 -> half round-trips all representative patterns RNE", () => {
  // every finite half bit pattern must survive a float round trip
  for (let h = 0; h < 0x10000; h++) {
    if (EXR.classifyHalf(h) === "inf" || EXR.classifyHalf(h) === "nan") continue;
    const f = EXR.halfToFloat(h);
    const back = EXR.f32ToHalfBits(f);
    assert.equal(back, h, `half 0x${h.toString(16)} -> ${f} -> 0x${back.toString(16)}`);
  }
});

test("half: RNE tie handling and overflow", () => {
  // half spacing near 0.5 is 2^-11; the exact tie 0.5+2^-12 rounds to even (0.5, mantissa even)
  const tie = 0.5 + Math.pow(2, -12);
  assert.equal(EXR.f32ToHalfBits(tie), 0x3800);
  const up = 0.5 + Math.pow(2, -11);
  assert.equal(EXR.f32ToHalfBits(up), 0x3801);
  // tie just above 0.5+one step: odd mantissa side rounds up
  const tie2 = 0.5 + Math.pow(2, -11) + Math.pow(2, -12);
  assert.equal(EXR.f32ToHalfBits(tie2), 0x3802);
  assert.equal(EXR.f32ToHalfBits(1e30), 0x7c00); // overflow -> +Inf
  assert.equal(EXR.f32ToHalfBits(-1e30), 0xfc00);
  assert.equal(EXR.f32ToHalfBits(0.0), 0x0000);
  assert.equal(EXR.f32ToHalfBits(-0.0), 0x8000);
  // smallest half subnormal ~5.96e-8; 6e-9 is below half the ulp -> ±0
  assert.equal(EXR.f32ToHalfBits(6e-8), 0x0001);
  assert.equal(EXR.f32ToHalfBits(6e-9), 0x0000);
  // subnormal tie at 1.5 ulp rounds to even (2)
  assert.equal(EXR.f32ToHalfBits(1.5 * Math.pow(2, -24)), 0x0002);
});

/* ---------------- RLE ---------------- */
test("RLE: signed-byte spec examples round-trip", () => {
  // n=-3 literal copy 3 bytes; n=2 repeat next byte 3 times
  const payload = new Uint8Array([253, 10, 20, 30, 2, 65]);
  const dec = EXR.rleDecode(payload, 6);
  assert.deepEqual([...dec], [10, 20, 30, 65, 65, 65]);
  const re = EXR.rleEncode(dec);
  assert.deepEqual([...EXR.rleDecode(re, 6)], [10, 20, 30, 65, 65, 65]);
});

test("RLE: random buffers round-trip", () => {
  for (let trial = 0; trial < 20; trial++) {
    const n = 1 + Math.floor(Math.random() * 500);
    const raw = new Uint8Array(n);
    for (let i = 0; i < n; i++) raw[i] = Math.floor(Math.random() * 256);
    const enc = EXR.rleEncode(raw);
    assert.deepEqual([...EXR.rleDecode(enc, n)], [...raw]);
  }
});

/* ---------------- predictor / interleave ---------------- */
test("predictor+interleave: spec ordering on known vector", () => {
  const raw = new Uint8Array([10, 20, 30, 40, 50]);
  const tmp = EXR.interleaveEncode(raw);
  // evens [10,30,50] then odds [20,40]
  assert.deepEqual([...tmp], [10, 30, 50, 20, 40]);
  EXR.predictorEncode(tmp);
  EXR.predictorDecode(tmp);
  assert.deepEqual([...tmp], [10, 30, 50, 20, 40]);
  const back = EXR.interleaveDecode(tmp);
  assert.deepEqual([...back], [...raw]);
});

test("predictor+interleave: random round-trips incl. odd lengths", () => {
  for (const n of [1, 2, 3, 7, 16, 17, 255, 256, 1000]) {
    const raw = new Uint8Array(n);
    for (let i = 0; i < n; i++) raw[i] = Math.floor(Math.random() * 256);
    const tmp = EXR.interleaveEncode(raw);
    EXR.predictorEncode(tmp);
    EXR.predictorDecode(tmp);
    assert.deepEqual([...EXR.interleaveDecode(tmp)], [...raw]);
  }
});

/* ---------------- sample files ---------------- */
test("RLE demo: header, negative-free window and channels", async () => {
  const img = await load("half_rle_demo.exr");
  assert.equal(img.header.width, 32);
  assert.equal(img.header.height, 32);
  assert.equal(img.header.compression, EXR.COMP.RLE);
  assert.deepEqual(img.header.channels.map(c => c.name), ["B", "G", "R"]);
  assert.equal(img.layout.numChunks, 32);
  assert.deepEqual(img.chunkModes.filter(m => m === "raw-fallback").length, 1);
  assert.equal(img.chunkModes[15], "raw-fallback");
  assert.equal(img.corrupt.length, 0);
});

test("RLE demo: audit matches python oracle", async () => {
  const img = await load("half_rle_demo.exr");
  const a = img.audit;
  assert.equal(a.totals.halfSamples, 3072);
  assert.equal(a.totals.subnormal, 1);
  assert.equal(a.totals.nan, 1);
  assert.equal(a.totals.inf, 1);
  const r = a.channels.find(c => c.name === "R");
  const g = a.channels.find(c => c.name === "G");
  const b = a.channels.find(c => c.name === "B");
  assert.deepEqual(r.nanCoords[0], { x: 5, y: 5, bits: "0x7e01" });
  assert.deepEqual(g.infCoords[0], { x: 12, y: 8, bits: "0x7c00" });
  assert.equal(b.subnormalCount, 1);
  // spot values
  assert.equal(EXR.getSampleRaw(img, "R", 5, 5).value, NaN);
  assert.equal(EXR.getSampleRaw(img, "R", 4, 5).value, 0.5);
  assert.equal(EXR.getSampleRaw(img, "G", 12, 8).value, Infinity);
  assert.equal(EXR.getSampleRaw(img, "B", 2, 2).value, (7 / 1024) * 2 ** -14);
});

test("ZIP overscan: negative dataWindow, layers, subsampled mask", async () => {
  const img = await load("layers_overscan_zip.exr");
  const w = img.header.dataWindow;
  assert.deepEqual([w.xMin, w.yMin, w.xMax, w.yMax], [-8, -4, 55, 43]);
  assert.equal(img.header.width, 64);
  assert.equal(img.header.height, 48);
  assert.equal(img.header.compression, EXR.COMP.ZIP);
  assert.equal(img.layout.numChunks, 3);
  assert.equal(img.layout.chunks[0].y0, -4);
  assert.equal(img.layout.chunks[0].y1, 11);
  assert.deepEqual(img.header.channels.map(c => c.name),
    ["A", "B", "G", "R", "depth.Z", "mask.M"]);
  const mask = img.header.channels.find(c => c.name === "mask.M");
  assert.equal(mask.xSampling, 2);
  assert.equal(mask.ySampling, 2);
  // negative-coordinate sample lookup
  const s = EXR.getSampleRaw(img, "mask.M", -8, -4);
  assert.ok(s !== null);
  assert.equal(EXR.getSampleRaw(img, "mask.M", -7, -4), null); // odd x skipped
  assert.equal(EXR.getSampleRaw(img, "mask.M", -8, -3), null); // odd y skipped
  // FLOAT depth channel (python oracle: global finite range 1.0 .. 2.73; border rows are 0.0)
  const d = EXR.getSampleRaw(img, "depth.Z", 0, 0);
  assert.equal(d.kind, "float");
  assert.ok(Number.isFinite(d.value) && d.value >= 0 && d.value <= 3.0);
  const depthAudit = img.audit.channels.find(c => c.name === "depth.Z");
  assert.equal(depthAudit.min, 1.0);
  assert.ok(Math.abs(depthAudit.max - 2.73) < 1e-6);
  // locate a nonzero sample and confirm it sits inside the audited range
  const dw = img.header.dataWindow;
  let probe = null;
  outer: for (let y = dw.yMin; y <= dw.yMax; y++)
    for (let x = dw.xMin; x <= dw.xMax; x++) {
      const v = EXR.getSampleRaw(img, "depth.Z", x, y)?.value;
      if (v > 0) { probe = { x, y, v }; break outer; }
    }
  assert.ok(probe && probe.v >= 1.0 && probe.v <= 2.731);
  // layers
  const layers = EXR.groupLayers(img.header.channels).map(l => l.name);
  assert.deepEqual(layers, ["(root)", "depth", "mask"]);
  assert.equal(img.corrupt.length, 0);
});

/* ---------------- repair ---------------- */
test("repair: NaN/Inf replaced by 4-neighbor mean from original snapshot", async () => {
  const img = await load("half_rle_demo.exr");
  const reps = EXR.repairAll(img);
  assert.deepEqual(Object.keys(reps).sort(), ["G", "R"]);
  assert.equal(reps.R[0].x, 5); assert.equal(reps.R[0].y, 5);
  assert.equal(reps.R[0].replacement, 0.5);
  // G neighbors are half(0.3): mean 0.3 stored back to half -> 0.300048828125
  assert.ok(Math.abs(reps.G[0].replacement - 0.3) < 1e-4);
  // repaired values written as half bits
  assert.equal(EXR.getSampleRaw(img, "R", 5, 5).value, 0.5);
  assert.equal(EXR.getSampleRaw(img, "G", 12, 8).value, 0.300048828125); // half(0.3)
  assert.equal(img.audit.totals.nonFinite, 0);
  // snapshot retained — second repair is a no-op against live data anyway
  assert.ok(img.repairSnapshot !== null);
});

test("repair: all-non-finite neighborhood falls back to 0", async () => {
  // craft a tiny 2x1 HALF image manually: NaN, +Inf (each other's only finite-ish neighbor fails)
  const img = await synthImage({
    width: 2, height: 1,
    channels: [{ name: "Y", pixelType: EXR.PIXEL_TYPE.HALF, xSampling: 1, ySampling: 1 }],
    fill: (name, x, y) => (x === 0 ? NaN : Infinity),
  });
  const reps = EXR.repairChannel(img, "Y");
  assert.equal(reps.length, 2);
  for (const r of reps) {
    assert.equal(r.neighborCount, 0);
    assert.equal(r.replacement, 0);
  }
  assert.equal(EXR.getSampleRaw(img, "Y", 0, 0).value, 0);
});

/* ---------------- re-encode round trips ---------------- */
test("writeEXR: byte-identical when untouched and same compression", async () => {
  for (const name of ["half_rle_demo.exr", "layers_overscan_zip.exr"]) {
    const img = await load(name);
    const { bytes } = await EXR.writeEXR(img);
    const orig = new Uint8Array(await readFile(path.join(samples, name)));
    assert.deepEqual([...bytes], [...orig], `${name} must re-encode identically`);
  }
});

test("writeEXR: cross-compression round trips preserve every sample", async () => {
  const name = "layers_overscan_zip.exr";
  const img0 = await load(name);
  const before = snapshotAll(img0);
  for (const comp of [EXR.COMP.NONE, EXR.COMP.RLE, EXR.COMP.ZIPS, EXR.COMP.ZIP]) {
    const { bytes, chunkModes } = await EXR.writeEXR(img0, { compression: comp });
    const img2 = await EXR.parseEXR(bytes);
    assert.equal(img2.corrupt.length, 0, `comp ${comp} clean parse`);
    assert.equal(img2.header.compression, comp);
    const after = snapshotAll(img2);
    assert.deepEqual(after, before, `comp ${comp} lossless`);
    if (comp !== EXR.COMP.NONE) assert.ok(chunkModes.length > 0);
  }
});

test("writeEXR: half bit patterns preserved untouched; modified values RNE", async () => {
  const img = await load("half_rle_demo.exr");
  EXR.setSampleNumber(img, "R", 0, 0, 0.1234567);
  const { bytes } = await EXR.writeEXR(img, { compression: EXR.COMP.ZIPS });
  const img2 = await EXR.parseEXR(bytes);
  const wantBits = EXR.f32ToHalfBits(0.1234567);
  assert.equal(EXR.getSampleRaw(img2, "R", 0, 0).bits, wantBits);
  // untouched subnormal keeps its exact bits
  assert.equal(EXR.getSampleRaw(img2, "B", 2, 2).bits, 0x0007);
});

/* ---------------- corruption isolation ---------------- */
test("corrupt chunk: marked with row range, good chunks still decode", async () => {
  const orig = new Uint8Array(await readFile(path.join(samples, "half_rle_demo.exr")));
  const img = await EXR.parseEXR(orig);
  const tableStart = img.header.headerEnd;
  // corrupt chunk 10's payload (offset table entry 10) by flipping payload bytes
  const dv = new DataView(orig.buffer, orig.byteOffset);
  const off = Number(dv.getBigUint64(tableStart + 10 * 8, true));
  const packed = dv.getInt32(off + 4, true);
  for (let i = 0; i < Math.min(8, packed); i++) orig[off + 8 + i] ^= 0xff;
  const broken = await EXR.parseEXR(orig);
  assert.equal(broken.corrupt.length, 1);
  assert.deepEqual([broken.corrupt[0].chunk, broken.corrupt[0].y0, broken.corrupt[0].y1], [10, 10, 10]);
  // rows outside chunk 10 still readable
  assert.equal(EXR.getSampleRaw(broken, "R", 4, 5).value, 0.5);
  assert.equal(EXR.getSampleRaw(broken, "R", 5, 5).value, NaN); // row 5 intact
});

test("corrupt chunk: bad chunk_y and out-of-bounds offset", async () => {
  const orig = new Uint8Array(await readFile(path.join(samples, "half_rle_demo.exr")));
  const img = await EXR.parseEXR(orig.slice());
  const tableStart = img.header.headerEnd;
  const dv = new DataView(orig.buffer, orig.byteOffset);
  const off = Number(dv.getBigUint64(tableStart + 3 * 8, true));
  dv.setInt32(off, 999, true); // wrong chunk_y
  const broken = await EXR.parseEXR(orig);
  assert.equal(broken.corrupt[0].chunk, 3);
  assert.match(broken.corrupt[0].reason, /expected 3/);

  const orig2 = new Uint8Array(await readFile(path.join(samples, "half_rle_demo.exr")));
  const dv2 = new DataView(orig2.buffer, orig2.byteOffset);
  dv2.setBigUint64(tableStart + 7 * 8, 0xffffffffffffffffn, true);
  const broken2 = await EXR.parseEXR(orig2);
  assert.equal(broken2.corrupt[0].chunk, 7);
  assert.match(broken2.corrupt[0].reason, /out of bounds/);
});

test("reject: bad magic, tiled flag, non-increasing line order", async () => {
  const good = new Uint8Array(await readFile(path.join(samples, "half_rle_demo.exr")));
  const badMagic = good.slice(); badMagic[0] = 0;
  await assert.rejects(() => EXR.parseEXR(badMagic), /magic/);
  const tiled = good.slice();
  const dv = new DataView(tiled.buffer);
  dv.setUint32(4, 2 | (1 << 9), true);
  await assert.rejects(() => EXR.parseEXR(tiled), /tiled/);
  const deep = good.slice();
  new DataView(deep.buffer).setUint32(4, 2 | (1 << 11), true);
  await assert.rejects(() => EXR.parseEXR(deep), /deep/);
  const multi = good.slice();
  new DataView(multi.buffer).setUint32(4, 2 | (1 << 12), true);
  await assert.rejects(() => EXR.parseEXR(multi), /multipart/);
  // lineOrder = 1 (decreasing)
  const dec = good.slice();
  // locate payload in raw bytes by rescanning header, then flip the byte
  const p = scanAttrOffset(dec, "lineOrder");
  dec[p] = 1;
  await assert.rejects(() => EXR.parseEXR(dec), /INCREASING_Y/);
});

test("negative y: ySampling divisibility on negative coordinates", async () => {
  // 4x4 window (-2,-2)-(1,1), HALF channel ys=2: present rows are y=-2,0
  const channels = [{ name: "Y", pixelType: EXR.PIXEL_TYPE.HALF, xSampling: 1, ySampling: 2 }];
  const img = await synthImage({
    width: 4, height: 4, channels,
    win: { xMin: -2, yMin: -2, xMax: 1, yMax: 1 },
    fill: (n, x, y) => (y % 2 === 0 ? 0.25 : 0.75),
  });
  assert.notEqual(EXR.getSampleRaw(img, "Y", 0, -2), null);
  assert.notEqual(EXR.getSampleRaw(img, "Y", 0, 0), null);
  assert.equal(EXR.getSampleRaw(img, "Y", 0, -1), null);
  assert.equal(EXR.getSampleRaw(img, "Y", 0, 1), null);
  assert.equal(EXR.getSampleRaw(img, "Y", 0, -2).value, 0.25);
  // round trip keeps the lattice intact
  const { bytes } = await EXR.writeEXR(img, { compression: EXR.COMP.ZIPS });
  const img2 = await EXR.parseEXR(bytes);
  assert.equal(img2.corrupt.length, 0);
  assert.equal(EXR.getSampleRaw(img2, "Y", 0, -2).value, 0.25);
  assert.equal(EXR.getSampleRaw(img2, "Y", 0, 0).value, 0.25);
});

test("corrupt zlib stream: chunk isolated, others survive", async () => {
  const orig = new Uint8Array(await readFile(path.join(samples, "layers_overscan_zip.exr")));
  const img = await EXR.parseEXR(orig.slice());
  const tableStart = img.header.headerEnd;
  const dv = new DataView(orig.buffer, orig.byteOffset);
  const off = Number(dv.getBigUint64(tableStart + 8, true)); // chunk 1
  const packed = dv.getInt32(off + 4, true);
  for (let i = 2; i < Math.min(20, packed); i++) orig[off + 8 + i] = 0;
  const broken = await EXR.parseEXR(orig);
  assert.equal(broken.corrupt.length, 1);
  assert.deepEqual([broken.corrupt[0].y0, broken.corrupt[0].y1], [12, 27]);
  // chunk 0 and 2 still decode fine
  assert.equal(broken.corrupt[0].chunk, 1);
  const s0 = EXR.getSampleRaw(broken, "R", -8, -4);
  const s2 = EXR.getSampleRaw(broken, "R", 0, 30);
  assert.ok(Number.isFinite(s0.value) && Number.isFinite(s2.value));
});

/* ---------------- raw-block fallback path on encode ---------------- */
test("encode fallback: incompressible data stored raw (NONE-style within RLE)", async () => {
  const img = await synthImage({
    width: 64, height: 16,
    channels: [{ name: "Y", pixelType: EXR.PIXEL_TYPE.HALF, xSampling: 1, ySampling: 1 }],
    fill: () => Math.random(),
  });
  const { bytes, chunkModes } = await EXR.writeEXR(img, { compression: EXR.COMP.RLE });
  // random half data may still compress; whatever mode, re-parse must be clean
  const img2 = await EXR.parseEXR(bytes);
  assert.equal(img2.corrupt.length, 0);
  assert.ok(chunkModes.every(m => m === "RLE" || m === "raw-fallback"));
});

test("encode fallback: tiny ZIPS block cannot shrink -> raw bytes stored", async () => {
  const img = await synthImage({
    width: 1, height: 1,
    channels: [{ name: "Y", pixelType: EXR.PIXEL_TYPE.HALF, xSampling: 1, ySampling: 1 }],
    fill: () => 0.42,
  });
  const { bytes, chunkModes } = await EXR.writeEXR(img, { compression: EXR.COMP.ZIPS });
  assert.deepEqual(chunkModes, ["raw-fallback"]);
  const img2 = await EXR.parseEXR(bytes);
  assert.equal(img2.corrupt.length, 0);
  assert.equal(EXR.getSampleRaw(img2, "Y", 0, 0).value, EXR.getSampleRaw(img, "Y", 0, 0).value);
});

test("UI helpers: lattice, floats, classification, snapshot reset", async () => {
  const img = await load("half_rle_demo.exr");
  const lat = EXR.channelLattice(img, "R");
  assert.equal(lat.nx, 32);
  assert.equal(lat.rows, 32);
  assert.equal(lat.firstX, 0);
  assert.equal(lat.firstY, 0);
  const floats = EXR.readChannelFloats(img, "R");
  assert.equal(floats.length, 32 * 32);
  assert.ok(Number.isNaN(floats[5 * 32 + 5]));
  const classes = EXR.classifyStore(img, "G");
  assert.equal(classes[8 * 32 + 12], EXR.SAMPLE_CLASS.INF);
  const bClasses = EXR.classifyStore(img, "B");
  assert.equal(bClasses[2 * 32 + 2], EXR.SAMPLE_CLASS.SUBNORMAL);
  // repair then reset restores exact original bytes
  const before = img.stores.get("R").slice();
  EXR.repairChannel(img, "R");
  assert.notDeepEqual([...img.stores.get("R")], [...before]);
  EXR.resetRepairs(img);
  assert.deepEqual([...img.stores.get("R")], [...before]);
  assert.equal(img.audit.totals.nan, 1);
  assert.equal(img.dirtyChunks.size, 0);
});

test("UI helpers: subsampled lattice geometry on negative window", async () => {
  const img = await load("layers_overscan_zip.exr");
  const lat = EXR.channelLattice(img, "mask.M");
  assert.equal(lat.xSampling, 2);
  assert.equal(lat.ySampling, 2);
  assert.equal(lat.firstX, -8);
  assert.equal(lat.firstY, -4);
  assert.equal(lat.nx, 32); // 64 wide / 2
  assert.equal(lat.rows, 24); // 48 high / 2
  const floats = EXR.readChannelFloats(img, "mask.M");
  assert.equal(floats.length, 32 * 24);
});

/* ---------------- performance: synthetic 1024x1024 ---------------- */
test("perf: 1024x1024 16-channel half decode+reencode within budget", async () => {
  const channels = [];
  for (let i = 0; i < 16; i++) {
    channels.push({
      name: `c${String(i).padStart(2, "0")}`,
      pixelType: EXR.PIXEL_TYPE.HALF, xSampling: 1, ySampling: 1,
    });
  }
  const img = await synthImage({
    width: 1024, height: 1024, channels,
    fill: (name, x, y) => ((x * 31 + y * 17 + name.charCodeAt(1)) % 997) / 997,
  });
  const t0 = performance.now();
  const { bytes } = await EXR.writeEXR(img, { compression: EXR.COMP.ZIP });
  const tEnc = performance.now() - t0;
  const t1 = performance.now();
  const reparsed = await EXR.parseEXR(bytes);
  const tDec = performance.now() - t1;
  assert.equal(reparsed.corrupt.length, 0);
  assert.ok(bytes.length <= 32 * 1024 * 1024, `file ${bytes.length} within 32MiB`);
  console.log(`  perf 1024x1024x16 ZIP: encode ${tEnc.toFixed(0)}ms decode ${tDec.toFixed(0)}ms size ${(bytes.length / 1048576).toFixed(2)}MiB`);
  assert.ok(tEnc < 3000, `encode ${tEnc}ms < 3000`);
  assert.ok(tDec < 3000, `decode ${tDec}ms < 3000`);
}, { timeout: 20000 });

/* ---------------- helpers ---------------- */
function snapshotAll(img) {
  const out = {};
  for (const ch of img.header.channels) {
    const win = img.header.dataWindow;
    const xs = EXR.samplesX(ch, win);
    const rows = img.stores.get(ch.name).length / (xs.length * EXR.PIXEL_BYTES[ch.pixelType]);
    const firstY = win.yMin + (((ch.ySampling - (win.yMin % ch.ySampling)) % ch.ySampling) + ch.ySampling) % ch.ySampling;
    const grid = [];
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < xs.length; c++) {
        const s = EXR.getSampleRaw(img, ch.name, xs[c], firstY + r * ch.ySampling);
        grid.push(Number.isNaN(s.value) ? "NaN" : s.value);
      }
    out[ch.name] = grid;
  }
  return out;
}

async function synthImage({ width, height, channels, fill, win = null }) {
  win = win || { xMin: 0, yMin: 0, xMax: width - 1, yMax: height - 1 };
  // build a header via a hand-rolled minimal EXR then parse it
  const w = new EXR.Writer();
  w.u32(EXR.MAGIC); w.u32(EXR.VERSION);
  const attr = (name, type, payload) => { w.cstr(name); w.cstr(type); w.u32(payload.length); w.push(payload); };
  attr("channels", "chlist", EXR.chlistBytes(channels));
  attr("compression", "compression", new Uint8Array([EXR.COMP.NONE]));
  attr("dataWindow", "box2i", EXR.box2iBytes(win));
  attr("displayWindow", "box2i", EXR.box2iBytes(win));
  attr("lineOrder", "lineOrder", new Uint8Array([0]));
  attr("pixelAspectRatio", "float", (() => { const b = new Uint8Array(4); new DataView(b.buffer).setFloat32(0, 1, true); return b; })());
  attr("screenWindowCenter", "v2f", new Uint8Array(8));
  const sw = new Uint8Array(4); new DataView(sw.buffer).setFloat32(0, 1, true);
  attr("screenWindowWidth", "float", sw);
  w.u8(0);
  const lpc = 1;
  const numChunks = height;
  for (let i = 0; i < numChunks; i++) w.u64(0);
  const offsets = [];
  for (let y = win.yMin; y <= win.yMax; y++) {
    offsets.push(w.length);
    const line = new EXR.Writer();
    for (const ch of channels) {
      for (let x = win.xMin; x <= win.xMax; x++) {
        const v = fill(ch.name, x, y);
        if (ch.pixelType === EXR.PIXEL_TYPE.HALF) {
          line.push(new Uint8Array(new Uint16Array([EXR.f32ToHalfBits(v)]).buffer));
        } else if (ch.pixelType === EXR.PIXEL_TYPE.FLOAT) {
          line.f32(v);
        } else {
          line.u32(v);
        }
      }
    }
    const raw = line.finish();
    w.i32(y); w.i32(raw.length); w.push(raw);
  }
  const bytes = w.finish();
  const dv = new DataView(bytes.buffer);
  const tablePos = /* header end saved? */ findTablePos(bytes);
  offsets.forEach((o, i) => {
    dv.setUint32(tablePos + i * 8, o % 0x100000000, true);
    dv.setUint32(tablePos + i * 8 + 4, Math.floor(o / 0x100000000), true);
  });
  return EXR.parseEXR(bytes);
}

function findTablePos(bytes) {
  // skip magic+version, attributes until double-null terminator (name len 0)
  let p = 8;
  while (bytes[p] !== 0) {
    p = skipAttr(bytes, p);
  }
  return p + 1;
}
function skipAttr(bytes, p) {
  const end = (b, q) => { while (b[q] !== 0) q++; return q + 1; };
  p = end(bytes, p); p = end(bytes, p);
  const size = new DataView(bytes.buffer, bytes.byteOffset).getUint32(p, true);
  return p + 4 + size;
}
function scanAttrOffset(bytes, name) {
  let p = 8;
  while (bytes[p] !== 0) {
    const s0 = p;
    while (bytes[p] !== 0) p++;
    const nm = new TextDecoder().decode(bytes.subarray(s0, p)); p++;
    const t0 = p; while (bytes[p] !== 0) p++; p++;
    const size = new DataView(bytes.buffer, bytes.byteOffset).getUint32(p, true); p += 4;
    if (nm === name) return p;
    p += size;
  }
  throw new Error("attr not found");
}
