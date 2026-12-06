/* Assemble dist/index.html: page template + engine.js + embedded fixtures.
 * Engine and fixtures are the single source of truth; the page never
 * re-implements AOI math. */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

function readJSON(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }

const page = fs.readFileSync(path.join(ROOT, 'src/page.html'), 'utf8');
const engine = fs.readFileSync(path.join(ROOT, 'src/engine.js'), 'utf8');
const official = readJSON(path.join(ROOT, 'src/sample.json'));
const scenes = readJSON(path.join(ROOT, 'src/scenes.json'));
const demo = readJSON(path.join(ROOT, 'src/demo_crowd.json'));

// Compact scale header: a true 2000 entities / 500 observers / 1000 ticks case.
// Observer 1 sits in the demo crowd cluster so the double-ring has context;
// the other observers spread over the map. The page expands the non-observers
// deterministically when "压测规模" is chosen.
const MS = demo.map_size;
const demoObs = demo.initial_entities.filter(e => e.is_observer);
const OBS_TOTAL = 500;
const ENTITIES_TOTAL = 2000;
const observerPositions = [];
for (let i = 0; i < OBS_TOTAL; i++) {
  if (i < demoObs.length) {
    const o = demoObs[i];
    observerPositions.push({ x: o.x, y: o.y, team: o.team_id, phase: o.phase_mask, detect: o.detect_stealth, priority: o.priority });
  } else {
    // spread the rest on a jittered lattice across the map
    const g = Math.ceil(Math.sqrt(OBS_TOTAL - demoObs.length));
    const k = i - demoObs.length;
    const gx = k % g, gy = Math.floor(k / g);
    observerPositions.push({
      x: Math.round((gx + 0.5) / g * MS), y: Math.round((gy + 0.5) / g * MS),
      team: (k % 5 === 0) ? 6 + (k % 3) : 0, phase: 1, detect: true, priority: 60,
    });
  }
}
const scale = {
  seed: 424242,
  map_size: MS,
  entities: ENTITIES_TOTAL,
  observers: observerPositions,
  ticks: 1000,
  events_per_tick: 6,
  params: demo.params,
};


const data = { official, scenes, scale, demo };

// Inline the engine: strip the CommonJS export line so it just sets window.AOICore.
const engineInline = engine.replace(
  "if (typeof module !== 'undefined' && module.exports) module.exports = AOICore;",
  '/* browser: global AOICore */'
);

let html = page.replace('__EMBEDDED_DATA__', JSON.stringify(data));
// Insert engine just before the page controller script.
html = html.replace('<script>\n/* AOI 滞回校验台',
  '<script>\n/* engine.js — generated from src/engine.js; do not edit here */\n' +
  engineInline + '\n</script>\n\n<script>\n/* AOI 滞回校验台');

// Fonts
const fonts = '<link rel="preconnect" href="https://fonts.googleapis.com">' +
  '<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>' +
  '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600&family=IBM+Plex+Sans:wght@400;500;600&display=swap">';
html = fonts + html;

fs.mkdirSync(path.join(ROOT, 'dist'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'dist/index.html'), html);
console.log('wrote dist/index.html', (html.length / 1024).toFixed(1) + ' KB');
