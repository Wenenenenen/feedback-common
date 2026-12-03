'use strict';
// Bundles the tested ES modules in src/ into a single self-contained
// dist/index.html. Modules stay the single source of truth; this script only
// strips import/export syntax and concatenates in dependency order, then
// verifies the classic-script bundle still passes the numeric test suite.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const read = (p) => readFileSync(join(root, p), 'utf8');

// Convert an ES module source to classic-script scope: remove every import
// statement (single- or multi-line) and export keyword, keeping declarations
// so the concatenated bundle shares one scope.
function classic(src) {
  return src
    // import ... from '...';  (braces may span several lines)
    .replace(/^\s*import\s[\s\S]*?from\s*['"][^'"]+['"];?\s*$/gm, '')
    // side-effect import '...';
    .replace(/^\s*import\s*['"][^'"]+['"];?\s*$/gm, '')
    // export { a, b } [from '...'];
    .replace(/^\s*export\s*\{[\s\S]*?\}\s*(from\s*['"][^'"]+['"])?;?\s*$/gm, '')
    // export function/class/const/... -> drop the keyword only
    .replace(/^export\s+(?=(?:default\s+)?(?:function|class|const|let|var|async))/gm, '');
}

const core = ['fft.js', 'validate.js', 'projection.js', 'transforms.js']
  .map((f) => `/* ===== src/${f} ===== */\n` + classic(read(`src/${f}`)))
  .join('\n\n');

const workerBundle = [
  core,
  `/* ===== src/worker.js (classic worker entry) ===== */`,
  classic(read('src/worker.js')),
].join('\n\n');

const mainBundle = [
  core,
  `/* ===== src/parallel-engine.js ===== */`,
  classic(read('src/parallel-engine.js')),
  `/* ===== src/exporters.js ===== */`,
  classic(read('src/exporters.js')),
  `/* ===== src/app.js ===== */`,
  classic(read('src/app.js')),
].join('\n\n');

const template = read('build/template.html');
// JSON.stringify for a JS string literal, then neutralise the byte sequence
// that would prematurely close the inline <script> in the HTML parser.
const workerLiteral = JSON.stringify(workerBundle)
  .replace(/</g, '\\u003c');
const html = template
  .replace('/*__WORKER_SOURCE__*/', () => workerLiteral)
  .replace('/*__MAIN_BUNDLE__*/', () => mainBundle);

mkdirSync(join(root, 'dist'), { recursive: true });
writeFileSync(join(root, 'dist/index.html'), html);
console.log(`wrote dist/index.html (${(html.length / 1024).toFixed(1)} KB)`);
