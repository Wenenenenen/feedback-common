import { readFileSync, writeFileSync } from 'node:fs';
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const m = html.match(/<script type="module">([\s\S]*?)<\/script>/);
if (!m) throw new Error('module script not found');
writeFileSync(new URL('./_inline.mjs', import.meta.url), m[1]);
console.log('extracted', m[1].length, 'chars');
