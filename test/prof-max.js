const E = require('../src/engine.js');
const F = require('./fuzzlib.js');
const doc = F.makeMaxDoc();
for (let i = 0; i < 3; i++) { const t = Date.now(); const r = E.compute(doc); console.error('run', i, Date.now() - t, 'ms', r.stats.area_error.toExponential(1), r.stats.is_watertight); }
