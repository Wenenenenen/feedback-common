#!/usr/bin/env node
/* Build the Artifact-publishable fragment from the single source index.html.
 *
 * The repository page (index.html) is a complete standards-mode document so it
 * renders correctly when opened via file:// or any static server. The Artifact
 * publish pipeline wraps the page in its own skeleton, so for that channel we
 * emit the inner fragment (head contents + body markup + scripts) to
 * .artifact/artifact.html. Supporting files (engine.js, app.js,
 * samples/diffuse-coating-cases.json) are passed to the Artifact publish call.
 *
 * Run: node tools/build_artifact.js
 */
'use strict';
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const src = path.join(root, 'index.html');
const outDir = path.join(root, '.artifact');
const out = path.join(outDir, 'artifact.html');

let html = fs.readFileSync(src, 'utf8');
html = html.replace(/^\s*<!DOCTYPE html>\s*/i, '');
html = html.replace(/<html[^>]*>\s*/i, '');
html = html.replace(/<head[^>]*>\s*/i, '');
html = html.replace(/<\/head>\s*<body[^>]*>/i, '');
html = html.replace(/\s*<\/body>\s*<\/html>\s*$/i, '\n');

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(out, html, 'utf8');
console.log('wrote', path.relative(root, out), '(' + html.length + ' bytes)');
