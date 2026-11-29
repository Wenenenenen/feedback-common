const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const E = require('../src/engine.js');

const sample = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples', 'prefab-merge.json'), 'utf8'));
const parse = (arr, label) => {
  const p = E.parseSnapshot(arr, label || 'x');
  assert.ok(p.ok, (p.errors || []).map((e) => e.message).join('; '));
  return p.nodes;
};

const merged = (base, left, right, plan) => {
  const b = parse(base, 'base');
  const l = parse(left, 'left');
  const r = parse(right, 'right');
  const m = E.mergeSnapshots(b, l, r);
  const built = E.buildMerged(m, plan);
  return { m, built };
};

const fieldOf = (built, id, key) => {
  const n = built.byId.get(id);
  return n ? n.fields[key] : undefined;
};
const hasField = (built, id, key) => {
  const n = built.byId.get(id);
  return !!n && Object.prototype.hasOwnProperty.call(n.fields, key);
};

test('sample: one-side changes merge silently; differing changes conflict', () => {
  const { m, built } = merged(sample.base, sample.left, sample.right);
  // color: base white, left blue, right amber -> both changed, conflict
  const colorC = m.conflicts.find((c) => c.type === 'field' && c.id === 2 && c.key === 'color');
  assert.ok(colorC);
  // focus added on right only -> taken
  assert.deepEqual(fieldOf(built, 1, 'focus'), { ref: 2 });
  // unresolved color is omitted from preview, reported
  assert.ok(built.remaining.some((r) => r.type === 'field' && r.key === 'color'));
  assert.ok(!hasField(built, 2, 'color'));
  // name unchanged on both -> present
  assert.equal(fieldOf(built, 2, 'name'), '灯罩');
  assert.equal(built.nodes.length, 2);
});

test('sample: choosing colour, export round-trips', () => {
  const { built } = merged(sample.base, sample.left, sample.right, {
    choices: new Map([['field:2:color', 'right']]),
  });
  assert.equal(fieldOf(built, 2, 'color'), 'amber');
  assert.equal(built.remaining.length, 0);
  const v = E.validateTree(built.nodes);
  assert.ok(v.ok);
  const text = E.serialize(built.nodes);
  const rt = E.roundTripCheck(text, built.nodes);
  assert.ok(rt.ok, rt.reason);
  assert.equal(text, E.serialize(JSON.parse(text)));
});

test('missing key and null value are different, and each side wins one-at-a-time', () => {
  const base = [{ id: 1, parent: null, fields: { a: 1 } }];
  const left = [{ id: 1, parent: null, fields: { a: 1, b: null } }]; // adds b:null
  const right = [{ id: 1, parent: null, fields: { a: 1 } }]; // untouched
  const { built } = merged(base, left, right);
  assert.ok(hasField(built, 1, 'b'));
  assert.equal(fieldOf(built, 1, 'b'), null);

  const left2 = [{ id: 1, parent: null, fields: { a: 1, b: null } }];
  const right2 = [{ id: 1, parent: null, fields: { a: 1, b: 7 } }];
  const r2 = merged(base, left2, right2);
  assert.ok(r2.m.conflicts.some((c) => c.type === 'field' && c.key === 'b'));
});

test('deleting a key on one side is not the same as setting it to null', () => {
  const base = [{ id: 1, parent: null, fields: { a: 1, b: 2 } }];
  const left = [{ id: 1, parent: null, fields: { a: 1 } }];
  const right = [{ id: 1, parent: null, fields: { a: 1, b: 2 } }];
  const { built } = merged(base, left, right);
  assert.ok(!hasField(built, 1, 'b'));

  const rightNull = [{ id: 1, parent: null, fields: { a: 1, b: null } }];
  const rn = merged(base, left, rightNull);
  assert.ok(rn.m.conflicts.some((c) => c.type === 'field' && c.key === 'b'));
});

test('both sides make the same change: taken once', () => {
  const base = [{ id: 1, parent: null, fields: { a: 1 } }];
  const same = [{ id: 1, parent: null, fields: { a: 9 } }];
  const { m, built } = merged(base, same, same);
  assert.equal(m.conflicts.length, 0);
  assert.equal(fieldOf(built, 1, 'a'), 9);
});

test('parent is merged the same way: one side changes, both change apart', () => {
  const base = [
    { id: 1, parent: null, fields: {} },
    { id: 2, parent: null, fields: {} },
    { id: 3, parent: 1, fields: {} },
    { id: 4, parent: 1, fields: {} },
  ];
  const left = [
    { id: 1, parent: null, fields: {} },
    { id: 2, parent: null, fields: {} },
    { id: 3, parent: 2, fields: {} },
    { id: 4, parent: 1, fields: {} },
  ];
  const right = [
    { id: 1, parent: null, fields: {} },
    { id: 2, parent: null, fields: {} },
    { id: 3, parent: 1, fields: {} },
    { id: 4, parent: 2, fields: {} },
  ];
  const { m, built } = merged(base, left, right);
  assert.equal(built.byId.get(3).parent, 2);
  assert.equal(built.byId.get(4).parent, 2);
  const both = [
    ...base.map((n) => (n.id === 3 ? { ...n, parent: 2 } : n)),
    { id: 4, parent: 1, fields: {} },
  ];
  const rightTwice = [
    { id: 1, parent: null, fields: {} },
    { id: 2, parent: null, fields: {} },
    { id: 3, parent: 4, fields: {} },
    { id: 4, parent: 1, fields: {} },
  ];
  const rB = merged(base, left, rightTwice);
  assert.ok(rB.m.conflicts.some((c) => c.type === 'parent' && c.id === 3));
  const choice = merged(base, left, rightTwice, { choices: new Map([['parent:3', 'right']]) });
  assert.equal(choice.built.byId.get(3).parent, 4);
  void both;
});

test('delete against modification is a conflict; delete against untouched deletes', () => {
  const base = [
    { id: 1, parent: null, fields: {} },
    { id: 2, parent: 1, fields: { name: 'x' } },
  ];
  const left = [{ id: 1, parent: null, fields: {} }]; // delete 2
  const right = [
    { id: 1, parent: null, fields: {} },
    { id: 2, parent: 1, fields: { name: 'y' } }, // modify 2
  ];
  const { m, built } = merged(base, left, right);
  assert.equal(m.conflicts.filter((c) => c.type === 'delete').length, 1);
  assert.ok(built.remaining.some((r) => r.type === 'delete' && r.id === 2));

  // Resolve: keep modded branch
  const keep = merged(base, left, right, { choices: new Map([['delete:2', 'right']]) });
  assert.ok(keep.built.byId.has(2));
  assert.equal(keep.built.byId.get(2).fields.name, 'y');
  // Resolve: accept deletion
  const del = merged(base, left, right, { choices: new Map([['delete:2', 'left']]) });
  assert.ok(!del.built.byId.has(2));

  // Delete against untouched: silent deletion
  const rightUntouched = base;
  const silent = merged(base, left, rightUntouched);
  assert.equal(silent.m.conflicts.length, 0);
  assert.ok(!silent.built.byId.has(2));
});

test('no implicit cascade delete of descendants', () => {
  const base = [
    { id: 1, parent: null, fields: {} },
    { id: 2, parent: 1, fields: {} },
    { id: 3, parent: 2, fields: {} },
  ];
  // Left deletes 2 and reparents 3 to 1 (a valid snapshot: no orphan).
  const left = [
    { id: 1, parent: null, fields: {} },
    { id: 3, parent: 1, fields: {} },
  ];
  // Right modifies 2, leaving 3 alone.
  const right = [
    { id: 1, parent: null, fields: {} },
    { id: 2, parent: 1, fields: { name: 'changed' } },
    { id: 3, parent: 2, fields: {} },
  ];
  const { m, built } = merged(base, left, right);
  assert.ok(m.conflicts.some((c) => c.type === 'delete' && c.id === 2));
  // Accepting the deletion must not take 3 with it.
  const accepted = merged(base, left, right, { choices: new Map([['delete:2', 'left']]) });
  assert.ok(!accepted.built.byId.has(2));
  assert.ok(accepted.built.byId.has(3));
  assert.equal(accepted.built.byId.get(3).parent, 1);
  assert.ok(built.byId.has(3)); // preview keeps the survivor too

  // A parent choice can point at a node the other branch deleted silently.
  // base: 4 -> 1.  Left: 4 -> 2, deletes 3.  Right: 4 -> 3, deletes 2.
  // Each input is valid on its own; the merged tree is not.
  const cross = [
    { id: 1, parent: null, fields: {} },
    { id: 2, parent: null, fields: {} },
    { id: 3, parent: null, fields: {} },
    { id: 4, parent: 1, fields: {} },
  ];
  const crossLeft = [
    { id: 1, parent: null, fields: {} },
    { id: 2, parent: null, fields: {} },
    { id: 4, parent: 2, fields: {} },
  ];
  const crossRight = [
    { id: 1, parent: null, fields: {} },
    { id: 3, parent: null, fields: {} },
    { id: 4, parent: 3, fields: {} },
  ];
  const c = merged(cross, crossLeft, crossRight, { choices: new Map([['parent:4', 'left']]) });
  assert.deepEqual(E.validateTree(c.built.nodes).orphaned, [4]);
  const c2 = merged(cross, crossLeft, crossRight, { choices: new Map([['parent:4', 'right']]) });
  assert.deepEqual(E.validateTree(c2.built.nodes).orphaned, [4]);
  const rehang = E.buildMerged(c.m, {
    choices: new Map([['parent:4', 'left']]),
    parentOverrides: new Map([[4, 1]]),
  });
  assert.equal(E.validateTree(rehang.nodes).orphaned.length, 0);
});

test('same-id new nodes with identical content merge silently, differing content conflicts', () => {
  const base = [{ id: 1, parent: null, fields: {} }];
  const left = [...base, { id: 5, parent: 1, fields: { name: 'a' } }];
  const right = [...base, { id: 5, parent: 1, fields: { name: 'a' } }];
  const same = merged(base, left, right);
  assert.equal(same.m.conflicts.length, 0);
  assert.equal(same.built.byId.get(5).fields.name, 'a');

  const rightDiff = [...base, { id: 5, parent: 1, fields: { name: 'b' } }];
  const diff = merged(base, left, rightDiff);
  assert.equal(diff.m.conflicts.filter((c) => c.type === 'add').length, 1);
  assert.ok(diff.built.remaining.some((r) => r.type === 'add'));
  const pick = merged(base, left, rightDiff, { choices: new Map([['add:5', 'right']]) });
  assert.equal(pick.built.byId.get(5).fields.name, 'b');
});

test('field order inside a node is ignored when comparing', () => {
  const base = [{ id: 1, parent: null, fields: { a: 1, b: 2 } }];
  const left = [{ id: 1, parent: null, fields: { b: 2, a: 1 } }];
  const right = [{ id: 1, parent: null, fields: { a: 1, b: 3 } }];
  const { m, built } = merged(base, left, right);
  assert.equal(m.conflicts.length, 0);
  assert.equal(fieldOf(built, 1, 'b'), 3);
});

test('export orders ids ascending and field keys by codepoint', () => {
  const snap = [
    { id: 10, parent: null, fields: { z: 1, a: 2, 'é': 3, '😀': 4 } },
    { id: 2, parent: 10, fields: {} },
  ];
  const text = E.serialize(snap);
  const parsed = JSON.parse(text);
  assert.equal(parsed[0].id, 2);
  assert.equal(parsed[1].id, 10);
  assert.deepEqual(Object.keys(parsed[1].fields), ['a', 'z', 'é', '😀']);
  // Integer-like keys must not be hoisted by JSON.stringify.
  const numeric = E.serialize([{ id: 1, parent: null, fields: { '10': 'ten', '2': 'two', a: 'a' } }]);
  assert.deepEqual(Object.keys(JSON.parse(numeric)[0].fields), ['2', '10', 'a']);
});

test('round trip: exported product reimports as all-sides-identical and equals itself', () => {
  const { built } = merged(sample.base, sample.left, sample.right, {
    choices: new Map([['field:2:color', 'left']]),
  });
  const text = E.serialize(built.nodes);
  const again = E.parseSnapshot(text, '成品');
  assert.ok(again.ok);
  const m = E.mergeSnapshots(again.nodes, again.nodes, again.nodes);
  assert.equal(m.conflicts.length, 0);
  const b = E.buildMerged(m, {});
  assert.deepEqual(b.nodes, built.nodes);
});

test('validation finds cycles, missing parents and dangling refs', () => {
  const nodes = [
    { id: 1, parent: 2, fields: {} },
    { id: 2, parent: 1, fields: {} },
    { id: 3, parent: 99, fields: {} },
    { id: 4, parent: null, fields: { link: { ref: 77 }, self: { ref: 4 } } },
  ];
  const v = E.validateTree(nodes);
  assert.equal(v.cycles.length, 1);
  assert.deepEqual(v.cycles[0].slice().sort(), [1, 2]);
  assert.deepEqual(v.orphaned, [3]);
  assert.deepEqual(v.dangling, [{ id: 4, key: 'link', target: 77 }]);
});

test('reparent/detach and field repairs feed into the build', () => {
  // Both inputs are valid, but the merge picks left's new ref (to node 3)
  // while node 3 is silently removed because only right deleted it.
  const base = [
    { id: 1, parent: null, fields: { r: { ref: 2 } } },
    { id: 2, parent: null, fields: {} },
    { id: 3, parent: null, fields: {} },
  ];
  const left = [
    { id: 1, parent: null, fields: { r: { ref: 3 } } },
    { id: 2, parent: null, fields: {} },
    { id: 3, parent: null, fields: {} },
  ];
  const right = [
    { id: 1, parent: null, fields: { r: { ref: 2 } } },
    { id: 2, parent: null, fields: {} },
  ];
  const { m } = merged(base, left, right);
  const preview = E.buildMerged(m, {});
  const v = E.validateTree(preview.nodes);
  assert.deepEqual(v.dangling, [{ id: 1, key: 'r', target: 3 }]);

  // Clear the ref by hand -> clean.
  const fo = new Map([[1, new Map([['r', { present: false }]])]]);
  const fixed = E.buildMerged(m, { fieldOverrides: fo });
  assert.equal(E.validateTree(fixed.nodes).dangling.length, 0);

  // Reparent by hand repairs a cycle without touching either input.
  // Two independently valid branches each re-root the other's node:
  // left makes 1 a child of 2, right makes 2 a child of 1. Merged => 2-cycle.
  const cycBase = [
    { id: 1, parent: null, fields: {} },
    { id: 2, parent: null, fields: {} },
    { id: 3, parent: 1, fields: {} },
  ];
  const one = [
    { id: 1, parent: 2, fields: {} },
    { id: 2, parent: null, fields: {} },
    { id: 3, parent: 1, fields: {} },
  ];
  const two = [
    { id: 1, parent: null, fields: {} },
    { id: 2, parent: 1, fields: {} },
    { id: 3, parent: 2, fields: {} },
  ];
  const cm = merged(cycBase, one, two);
  const built = cm.built;
  const loops = E.validateTree(built.nodes).cycles;
  assert.equal(loops.length, 1);
  assert.deepEqual(loops[0].slice().sort(), [1, 2]);
  const repaired = E.buildMerged(cm.m, { parentOverrides: new Map([[1, null]]) });
  assert.equal(E.validateTree(repaired.nodes).cycles.length, 0);
});

test('bad snapshots report version and offending node', () => {
  const bad = E.parseSnapshot({ version: 'v7', nodes: [{ id: 1, parent: 9, fields: {} }] }, '右分支');
  assert.equal(bad.ok, false);
  assert.equal(bad.version, 'v7');
  assert.equal(bad.errors[0].version, 'v7');
  assert.equal(bad.errors[0].id, 1);
  assert.match(bad.errors[0].message, /右分支/);

  const dup = E.parseSnapshot({ version: 3, nodes: [{ id: 1, parent: null, fields: {} }, { id: 1, parent: null, fields: {} }] }, '左');
  assert.equal(dup.ok, false);
  assert.deepEqual(dup.errors.map((e) => [e.code, e.id, e.version]), [['dup-id', 1, 3]]);

  const badField = E.parseSnapshot([{ id: 1, parent: null, fields: { x: { ref: 2, y: 1 } } }], '基');
  assert.equal(badField.ok, false);

  const cyc = E.parseSnapshot([{ id: 1, parent: 2, fields: {} }, { id: 2, parent: 1, fields: {} }], '基');
  assert.equal(cyc.ok, false);
  assert.equal(cyc.errors[0].code, 'cycle');
});

test('rejects non-integer ids, arrays as fields, out-of-range values', () => {
  assert.equal(E.parseSnapshot([{ id: 1.5, parent: null, fields: {} }]).ok, false);
  assert.equal(E.parseSnapshot([{ id: -1, parent: null, fields: {} }]).ok, false);
  assert.equal(E.parseSnapshot([{ id: 1, parent: null, fields: { a: [1] } }]).ok, false);
  assert.equal(E.parseSnapshot([{ id: 1, parent: null, fields: { a: { ref: 'x' } } }]).ok, false);
  assert.equal(E.parseSnapshot([{ id: 1, parent: 0, fields: {} }], '基').ok, false);
});

test('large snapshots stay fast (< 20k nodes)', () => {
  const N = 20000;
  const mk = (bump) => {
    const out = [];
    for (let i = 0; i < N; i++) {
      out.push({ id: i, parent: i === 0 ? null : (i - 1) >> 1, fields: { name: 'n' + i, k: 0 } });
    }
    return out;
  };
  const variant = (arr, bump) => arr.map((n) => ({ ...n, fields: { name: n.fields.name, k: n.id % bump } }));
  const t0 = Date.now();
  const b = parse(mk(0));
  const l = parse(variant(mk(0), 3));
  const r = parse(variant(mk(0), 7));
  const m = E.mergeSnapshots(b, l, r);
  const built = E.buildMerged(m, {});
  const v = E.validateTree(built.nodes);
  const dt = Date.now() - t0;
  assert.equal(built.nodes.length, N);
  assert.ok(m.conflicts.filter((c) => c.type === 'field').length > 0);
  assert.ok(v.ok);
  assert.ok(dt < 8000, 'took ' + dt + 'ms');
});

test('node cap is exactly 20000 per snapshot', () => {
  const mk = (n) => Array.from({ length: n }, (_, i) => ({ id: i, parent: i ? 0 : null, fields: {} }));
  assert.equal(E.parseSnapshot(mk(20000)).ok, true);
  const over = E.parseSnapshot(mk(20001), '大');
  assert.equal(over.ok, false);
  assert.equal(over.errors[0].code, 'too-many');
});

test('id 0 and ref 0 are legal', () => {
  const p = E.parseSnapshot([{ id: 0, parent: null, fields: { r: { ref: 0 } } }], '基');
  assert.ok(p.ok);
  const m = E.mergeSnapshots(p.nodes, p.nodes, p.nodes);
  assert.equal(m.conflicts.length, 0);
  assert.equal(E.buildMerged(m, {}).nodes[0].fields.r.ref, 0);
});

test('package-shaped input alone is rejected with a pointer to package import', () => {
  const p = E.parseSnapshot({ base: [], left: [], right: [] }, '基');
  assert.equal(p.ok, false);
  assert.equal(p.errors[0].code, 'package');
});

test('both sides delete the same node: silently gone, no conflict', () => {
  const base = [{ id: 1, parent: null, fields: {} }, { id: 2, parent: 1, fields: {} }];
  const left = [{ id: 1, parent: null, fields: {} }];
  const right = [{ id: 1, parent: null, fields: {} }];
  const { m, built } = merged(base, left, right);
  assert.equal(m.conflicts.length, 0);
  assert.deepEqual(built.nodes.map((n) => n.id), [1]);
});

test('delete vs untouched modification is silent; delete vs real modification conflicts', () => {
  const base = [{ id: 1, parent: null, fields: { name: 'a' } }];
  const del = [];
  const untouched = [{ id: 1, parent: null, fields: { name: 'a' } }];
  const changed = [{ id: 1, parent: null, fields: { name: 'b' } }];
  assert.equal(merged(base, del, untouched).m.conflicts.length, 0);
  assert.equal(merged(base, del, changed).m.conflicts.filter((c) => c.type === 'delete').length, 1);
});
