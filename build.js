/* Build the single-file artifact page from src/*.
 * Inlines CSS, the model, the samples and the app into index.html, because the
 * published page is one HTML document with no external scripts.
 * Run: node build.js
 */
'use strict';
const fs = require('fs');
const path = require('path');

const root = __dirname;
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const readJson = (p) => JSON.parse(read(p));

const template = read('src/index.template.html');
const css = read('src/app.css');
const model = read('src/stick-model.js');
const app = read('src/app.js');

const samples = {};
for (const name of ['slalom', 'outliers']) {
  samples[name] = readJson(`samples/${name}.json`);
}
// Keep the shipped sample under its own key too, so example A is the exact
// file from samples/stick-gate.json.
samples['stick-gate'] = readJson('samples/stick-gate.json');

const samplesScript = 'window.STICK_SAMPLES = ' + JSON.stringify(samples) + ';';

function escapeScript(src) {
  // Never let a literal </script> close the inline block early.
  return src.replace(/<\/(script)/gi, '<\\/$1');
}

let html = template;
html = html.replace('{{CSS}}', () => css);
html = html.replace('{{SAMPLES}}', () => escapeScript(samplesScript));
html = html.replace('{{MODEL}}', () => escapeScript(model));
html = html.replace('{{APP}}', () => escapeScript(app));

if (/\{\{[A-Z]+\}\}/.test(html)) {
  console.error('unreplaced placeholder:', html.match(/\{\{[A-Z]+\}\}/g));
  process.exit(1);
}

fs.writeFileSync(path.join(root, 'index.html'), html);
const kb = (Buffer.byteLength(html) / 1024).toFixed(1);
console.log('wrote index.html (' + kb + ' KiB), trace packets: ' +
  samples.slalom.trace.length + ' + ' + samples.outliers.trace.length);
