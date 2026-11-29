/**
 * Test harness: read a JSON case file (document + expected Python results),
 * solve with the JS engine and compare.
 */
import { readFileSync } from "node:fs";
import { parseExactJson, solveDocument, stringifyBig } from "../src/aquarium_engine.js";

function normalize(value) {
  return JSON.stringify(value);
}

/** Convert JS results to the Python golden shape (drop index; ticks as strings). */
function toGoldenShape(results) {
  return results.map((r) => {
    const out = { type: r.type };
    if (r.type === "at") {
      out.tick = String(r.tick);
      out.totalBeads = r.totalBeads.toString();
      out.pools = r.pools.map((p) => ({
        id: p.id,
        beads: p.beads.toString(),
        remainder: p.remainder.toString(),
        multiplier: p.multiplier.toString(),
        enabled: p.enabled,
        phase: p.phase.toString(),
        upgradesApplied: String(p.upgradesApplied),
      }));
    } else {
      out.target = r.target.toString();
      out.tick = r.tick === null ? null : r.tick.toString();
      out.reached = r.reached;
    }
    return out;
  });
}

const path = process.argv[2];
const cases = JSON.parse(readFileSync(path, "utf8"));
let failures = 0;
for (const [ci, testCase] of cases.entries()) {
  const doc = parseExactJson(testCase.input);
  let got;
  try {
    got = toGoldenShape(solveDocument(doc).results);
  } catch (err) {
    console.error(`case ${ci}: JS error: ${err.message}`);
    failures++;
    continue;
  }
  const want = testCase.expected.results;
  if (normalize(got) !== normalize(want)) {
    console.error(`case ${ci}: MISMATCH`);
    console.error("  js    :", normalize(got).slice(0, 2000));
    console.error("  python:", normalize(want).slice(0, 2000));
    console.error("  input :", testCase.input.slice(0, 2000));
    failures++;
  }
}
if (failures) {
  console.error(`${failures} failures out of ${cases.length}`);
  process.exit(1);
}
console.log(`all ${cases.length} cases match`);
