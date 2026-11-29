'use strict';
const fs = require('fs');
const path = require('path');

const root = __dirname;
const src = path.join(root, 'src');
const read = (f) => fs.readFileSync(path.join(src, f), 'utf8');

const template = read('template.html');
const styles = read('styles.css');
const app = read('app.js');
const engine = read('engine.js');

// Sample data: embed the real sample so the page opens populated.
const samplePath = path.join(root, 'samples', 'plate-registration.json');
const sampleRaw = fs.readFileSync(samplePath, 'utf8').trim();
let sampleJson;
try { sampleJson = JSON.parse(sampleRaw); } catch (e) { throw new Error('sample is not valid JSON: ' + e.message); }
// Re-serialize (keeps it one line, valid for embedding in a <script type=json>).
const sampleEmbedded = JSON.stringify(sampleJson).replace(/</g, '\\u003c');

// Guard: embedding engine inside a <script> — make sure no accidental </script>
const safeInline = (s) => s.replace(/<\/script/gi, '<\\/script');

let out = template
  .replace('/*__STYLES__*/', () => styles.trim())
  .replace('/*__SAMPLE__*/', () => sampleEmbedded)
  .replace('/*__ENGINE__*/', () => safeInline(engine))
  .replace('/*__APP__*/', () => safeInline(app));

const outPath = path.join(root, 'index.html');
fs.writeFileSync(outPath, out);
console.log('built', outPath, (out.length / 1024).toFixed(1) + ' KB');
