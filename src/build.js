/**
 * Build: inject src/solver.js into src/page.html.
 * Output: haptic-duty-conformer.html (single self-contained page).
 */
'use strict';
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const page = fs.readFileSync(path.join(root, 'src', 'page.html'), 'utf8');
const solver = fs.readFileSync(path.join(root, 'src', 'solver.js'), 'utf8');

if (solver.includes('</script')) throw new Error('solver.js must not contain </script');
if (!page.includes('/*__SOLVER__*/')) throw new Error('page.html is missing the solver placeholder');

const out = page.replace('/*__SOLVER__*/', () => solver);
const target = path.join(root, 'haptic-duty-conformer.html');
fs.writeFileSync(target, out);
console.log('wrote', path.relative(root, target), (out.length / 1024).toFixed(1) + ' KB');
