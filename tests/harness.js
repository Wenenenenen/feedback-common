/* Shared Node test harness. Run: node tests/all.test.js */
"use strict";
const path = require("path");
require(path.join(__dirname, "..", "js", "crc32.js"));
require(path.join(__dirname, "..", "js", "dsp.js"));
require(path.join(__dirname, "..", "js", "wav.js"));
require(path.join(__dirname, "..", "js", "lsf1.js"));
require(path.join(__dirname, "..", "js", "vocoder.js"));

const VC = globalThis.VC;

let passed = 0, failed = 0;
const failures = [];

function check(name, cond, detail = "") {
  if (cond) { passed++; }
  else { failed++; failures.push(`${name}${detail ? " — " + detail : ""}`); console.error(`  FAIL: ${name} ${detail}`); }
}

function approx(x, y, tol) { return Math.abs(x - y) <= tol; }

function summary() {
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) { process.exitCode = 1; }
}

module.exports = { VC, check, approx, summary };
