#!/usr/bin/env node
/* Build dist/index.html from src parts. */
'use strict';
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const page = read('src/page.html')
  .replace('/*STYLE*/', () => read('src/style.css'))
  .replace('/*ENGINE*/', () => read('src/engine.js'))
  .replace('/*APP*/', () => read('src/app.js'));
fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
fs.writeFileSync(path.join(root, 'dist/index.html'), page);
console.log('dist/index.html', (page.length / 1024).toFixed(1) + ' KB');
