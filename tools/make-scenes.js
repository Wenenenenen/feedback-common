/* Compact illustrative cases for the page's "查事件 / 双环" views. */
const fs = require('fs');
function build(name, spec) { return { name, ...spec }; }
const E = (id, x, y, extra) => Object.assign(
  { id, x, y, is_observer:false, team_id:0, phase_mask:1, stealth:false, detect_stealth:false, priority:50 }, extra);

const cases = [];

// 1. Hysteresis band: an entity oscillates across r_in/r_out -> stays visible.
cases.push(build('滞回带：徘徊不闪', {
  map_size: 512,
  params: { r_in: 100, r_out: 130, cap_k: 3, h_bonus: 10 },
  initial_entities: [
    E(1, 200, 200, { is_observer:true, phase_mask:3, team_id:10 }),
    E(2, 290, 200, { priority: 40 }),
  ],
  ticks: [
    { tick:0, events:[] },
    { tick:1, events:[{op:'move', id:2, x:320, y:200}] },   // out to 120 (< r_out), retained
    { tick:2, events:[{op:'move', id:2, x:340, y:200}] },   // 140 > r_out -> leaves
    { tick:3, events:[{op:'move', id:2, x:315, y:200}] },   // 115 > r_in -> newcomer stays out
    { tick:4, events:[{op:'move', id:2, x:295, y:200}] },   // 95 < r_in -> enters
    { tick:5, events:[{op:'move', id:2, x:325, y:200}] },   // 125 retained
  ],
}));

// 2. Cap churn: five same-priority entities crowd the boundary of K=3.
cases.push(build('上限 K=3：路人互挤', {
  map_size: 512,
  params: { r_in: 100, r_out: 130, cap_k: 3, h_bonus: 10 },
  initial_entities: [
    E(1, 200, 200, { is_observer:true, phase_mask:3 }),
    E(2, 260, 200, { priority:60 }),
    E(3, 270, 200, { priority:55 }),
    E(4, 280, 200, { priority:50 }),
    E(5, 290, 200, { priority:45 }),
    E(6, 300, 200, { priority:40 }),
  ],
  ticks: [
    { tick:0, events:[] },
    { tick:1, events:[{op:'set_priority', id:6, priority:99}] },  // 6 jumps top -> displaces 5
    { tick:2, events:[{op:'set_priority', id:6, priority:40}] },  // back down, 5 has h_bonus
    { tick:3, events:[{op:'move', id:2, x:500, y:500}] },          // 2 leaves range
  ],
}));

// 3. Phase / stealth / detect toggles.
cases.push(build('位面、隐身与反隐', {
  map_size: 512,
  params: { r_in: 100, r_out: 130, cap_k: 4, h_bonus: 10 },
  initial_entities: [
    E(1, 200, 200, { is_observer:true, phase_mask:3 }),
    E(2, 250, 200, { phase_mask:1 }),
    E(3, 260, 210, { phase_mask:2, stealth:true }),
    E(4, 270, 190, { phase_mask:4 }),
  ],
  ticks: [
    { tick:0, events:[] },
    { tick:1, events:[{op:'set_phase', id:4, phase_mask:8}] },      // leaves: phase disjoint
    { tick:2, events:[{op:'set_detect', id:1, detect_stealth:true}] }, // 3 (stealth) appears
    { tick:3, events:[{op:'set_stealth', id:2, stealth:true}] },     // 2 vanishes (detect on? no -> stays since detect now true)
    { tick:4, events:[{op:'set_detect', id:1, detect_stealth:false}] }, // 2 and 3 leave
  ],
}));

// 4. Team forced visibility ignores distance and cap.
cases.push(build('同队强制可见', {
  map_size: 1024,
  params: { r_in: 100, r_out: 130, cap_k: 2, h_bonus: 10 },
  initial_entities: [
    E(1, 200, 200, { is_observer:true, team_id:10, phase_mask:3 }),
    E(2, 900, 900, { team_id:10 }),                                 // far teammate
    E(3, 250, 200, { priority:90 }),
    E(4, 260, 200, { priority:80 }),
    E(5, 270, 200, { priority:70 }),
    E(6, 280, 200, { priority:60 }),
  ],
  ticks: [
    { tick:0, events:[] },
    { tick:1, events:[{op:'set_team', id:2, team_id:0}] },          // far one drops, near crowd fills K
    { tick:2, events:[{op:'set_team', id:4, team_id:10}] },         // 4 forced, frees a normal slot
    { tick:3, events:[{op:'set_stealth', id:2, stealth:true}] },
  ],
}));

// 5. Despawn and spawn ids.
cases.push(build('生成与销毁', {
  map_size: 512,
  params: { r_in: 100, r_out: 130, cap_k: 3, h_bonus: 10 },
  initial_entities: [
    E(1, 200, 200, { is_observer:true }),
    E(2, 250, 200, { priority:80 }),
    E(3, 270, 200, { priority:60 }),
  ],
  ticks: [
    { tick:0, events:[] },
    { tick:1, events:[{op:'despawn', id:2}] },
    { tick:2, events:[{op:'spawn', id:10, x:260, y:200, is_observer:false, team_id:0, phase_mask:1, stealth:false, detect_stealth:false, priority:70}] },
    { tick:3, events:[{op:'despawn', id:10}] },
  ],
}));

fs.writeFileSync(__dirname + '/../src/scenes.json', JSON.stringify({ cases }));
console.log('wrote scenes.json', cases.length, 'cases');
