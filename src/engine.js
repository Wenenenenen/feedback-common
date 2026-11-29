/*
 * prefab-merge engine
 * -------------------
 * Dependency-free three-way merge for prefab snapshots.
 *
 * Snapshot: array of { id:number, parent:number|null, fields:{name: scalar|{ref:id}} }
 * Nodes are aligned by stable id, never by tree path.
 *
 * Runs unchanged under Node (tests) and inside the page (window.PrefabMerge).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PrefabMerge = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ---------------- helpers ---------------- */

  const isPlainObject = (v) =>
    v !== null && typeof v === 'object' && !Array.isArray(v);

  const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

  function canon(v) {
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
    return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  }

  const valEq = (a, b) => canon(a) === canon(b);

  function isRefObject(v) {
    if (!isPlainObject(v)) return false;
    const keys = Object.keys(v);
    return keys.length === 1 && keys[0] === 'ref' && Number.isSafeInteger(v.ref) && v.ref >= 0;
  }

  function isScalar(v) {
    return v === null || typeof v === 'string' || typeof v === 'boolean' ||
      (typeof v === 'number' && Number.isFinite(v));
  }

  const isFieldValue = (v) => isScalar(v) || isRefObject(v);
  const refTarget = (v) => (isRefObject(v) ? v.ref : null);

  function cmpCodepoint(a, b) {
    const ia = a[Symbol.iterator]();
    const ib = b[Symbol.iterator]();
    for (;;) {
      const ca = ia.next();
      const cb = ib.next();
      if (ca.done || cb.done) return ca.done && cb.done ? 0 : ca.done ? -1 : 1;
      const pa = ca.value.codePointAt(0);
      const pb = cb.value.codePointAt(0);
      if (pa !== pb) return pa < pb ? -1 : 1;
    }
  }

  const cmpId = (a, b) => a - b;
  // Null-prototype objects so field names like "__proto__" stay plain data.
  const emptyFields = () => Object.create(null);
  const cloneFields = (f) => {
    const out = emptyFields();
    Object.keys(f).forEach((k) => {
      out[k] = isRefObject(f[k]) ? { ref: f[k].ref } : f[k];
    });
    return out;
  };
  const nodeContent = (n) => ({ parent: n.parent, fields: n.fields });
  const contentEqual = (a, b) => valEq(nodeContent(a), nodeContent(b));

  /* ---------------- parsing / validation ---------------- */

  /**
   * Validates one snapshot. Accepts a bare node array, or { version, nodes }.
   * Returns { ok, version, nodes, byId, errors:[{ code, version, id, index, message }] }.
   */
  function parseSnapshot(raw, label) {
    label = label || '快照';
    const errors = [];
    const add = (code, message, id, index, version) =>
      errors.push({ code, message, id: id == null ? null : id, index: index == null ? null : index, version: version == null ? null : version });

    let payload;
    let version = null;

    if (typeof raw === 'string') {
      if (raw.length > 64 * 1024 * 1024) {
        add('too-large', label + ' 超过 64MB 上限');
        return { ok: false, version: null, errors };
      }
      try {
        payload = JSON.parse(raw);
      } catch (e) {
        add('json', label + ' 不是合法 JSON：' + e.message);
        return { ok: false, version: null, errors };
      }
    } else {
      payload = raw;
    }

    let list = payload;
    if (isPlainObject(payload)) {
      if (has(payload, 'version')) {
        if (typeof payload.version === 'string' || (typeof payload.version === 'number' && Number.isFinite(payload.version))) {
          version = payload.version;
        } else {
          add('bad-version', label + ' 的 version 必须是字符串或数字');
          return { ok: false, version: null, errors };
        }
      }
      if (!Array.isArray(payload.nodes)) {
        if (has(payload, 'base') || has(payload, 'left') || has(payload, 'right')) {
          add('package', label + ' 是一个三边整包，请用「整包导入」一次载入基版与两份分支');
        } else {
          add('shape', label + ' 必须是节点数组，或 { version, nodes } 对象');
        }
        return { ok: false, version, errors };
      }
      list = payload.nodes;
    }

    if (!Array.isArray(list)) {
      add('shape', label + ' 顶层必须是节点数组');
      return { ok: false, version, errors };
    }
    if (list.length > 20000) {
      add('too-many', label + ' 有 ' + list.length + ' 个节点，超过每份 20000 个的上限', null, null, version);
      return { ok: false, version, errors };
    }

    const byId = new Map();
    const order = [];

    list.forEach((node, i) => {
      const n = i + 1;
      if (!isPlainObject(node)) {
        add('node-shape', label + ' 第 ' + n + ' 项不是对象', null, i, version);
        return;
      }
      const id = node.id;
      if (!Number.isSafeInteger(id) || id < 0) {
        add('bad-id', label + ' 第 ' + n + ' 项的 id 必须是非负整数', null, i, version);
        return;
      }
      if (byId.has(id)) {
        add('dup-id', label + ' 第 ' + n + ' 项的编号重复', id, i, version);
        return;
      }

      const problems = [];
      const parent = node.parent === undefined ? null : node.parent;
      if (parent !== null && (!Number.isSafeInteger(parent) || parent < 0)) {
        problems.push('parent 必须是 null（根）或非负整数编号');
      }
      const fields = node.fields === undefined ? {} : node.fields;
      if (!isPlainObject(fields)) {
        problems.push('fields 必须是对象');
      } else {
        Object.keys(fields).forEach((k) => {
          if (k === '') problems.push('字段名不能为空');
          if (!isFieldValue(fields[k])) {
            problems.push('字段 "'.concat(k, '" 的值必须是 JSON 标量，或只含 ref 的引用对象'));
          }
        });
      }
      if (problems.length) {
        problems.forEach((m) => add('bad-node', label + ' 编号 ' + id + '：' + m, id, i, version));
        return;
      }

      byId.set(id, { id, parent, fields: cloneFields(fields) });
      order.push(id);
    });

    if (!errors.length) {
      byId.forEach((node) => {
        if (node.parent !== null && !byId.has(node.parent)) {
          add('missing-parent', label + ' 编号 ' + node.id + ' 的父编号 ' + node.parent + ' 不在本快照中', node.id, null, version);
        }
        Object.keys(node.fields).forEach((k) => {
          const t = refTarget(node.fields[k]);
          if (t !== null && !byId.has(t)) {
            add('dangling-ref', label + ' 编号 ' + node.id + ' 的字段 "' + k + '" 引用了不存在的节点 ' + t, node.id, null, version);
          }
        });
      });
    }

    if (!errors.length) {
      const cycle = findCycle(byId);
      if (cycle) {
        add('cycle', label + ' 编号 ' + cycle.concat(cycle[0]).join(' → ') + ' 构成父链循环', cycle[0], null, version);
      }
    }

    if (errors.length) return { ok: false, version, errors };
    const nodes = order.map((id) => byId.get(id));
    return { ok: true, version, nodes, byId, order: order.slice().sort(cmpId) };
  }

  function findCycle(byId) {
    const done = new Set();
    for (const start of byId.keys()) {
      if (done.has(start)) continue;
      const path = [];
      const pos = new Map();
      let cur = start;
      while (cur !== null && cur !== undefined && byId.has(cur) && !done.has(cur)) {
        if (pos.has(cur)) return rotateToMin(path.slice(pos.get(cur)));
        pos.set(cur, path.length);
        path.push(cur);
        cur = byId.get(cur).parent;
      }
      path.forEach((id) => done.add(id));
    }
    return null;
  }

  function rotateToMin(cycle) {
    if (!cycle.length) return cycle;
    let at = 0;
    for (let i = 1; i < cycle.length; i++) if (cycle[i] < cycle[at]) at = i;
    return cycle.slice(at).concat(cycle.slice(0, at));
  }

  /* ---------------- merge ---------------- */

  const fieldState = (node, key) => {
    if (!node || !has(node.fields, key)) return { present: false, value: undefined };
    return { present: true, value: node.fields[key] };
  };

  function sameState(a, b) {
    if (a.present !== b.present) return false;
    return !a.present || valEq(a.value, b.value);
  }

  /** Three-way pick over {present,value} states. Missing key ≠ null value. */
  function decideState(base, left, right) {
    if (sameState(left, right)) return { kind: 'same', state: left };
    if (sameState(left, base)) return { kind: 'right', state: right };
    if (sameState(right, base)) return { kind: 'left', state: left };
    return { kind: 'conflict' };
  }

  const conflictKey = (c) =>
    c.type === 'field' ? 'field:' + c.id + ':' + c.key :
    c.type === 'add' ? 'add:' + c.id :
    c.type === 'parent' ? 'parent:' + c.id :
    c.type === 'delete' ? 'delete:' + c.id : 'x';

  /**
   * Aligns three snapshots by id and decides every item.
   * Returns { entries: Map<id, Entry>, conflicts: Conflict[], order:[id] }.
   */
  function mergeSnapshots(base, left, right) {
    const B = new Map(base.map((n) => [n.id, n]));
    const L = new Map(left.map((n) => [n.id, n]));
    const R = new Map(right.map((n) => [n.id, n]));
    const ids = [...new Set([...B.keys(), ...L.keys(), ...R.keys()])].sort(cmpId);
    const entries = new Map();
    const conflicts = [];

    for (const id of ids) {
      const b = B.get(id) || null;
      const l = L.get(id) || null;
      const r = R.get(id) || null;
      const entry = {
        id, base: b, left: l, right: r,
        presence: null,
        nodeAddConflict: false,
        deleted: { left: !!b && !l, right: !!b && !r },
        modified: { left: null, right: null },
        parentStates: {
          base: b ? { present: true, value: b.parent } : { present: false, value: undefined },
          left: l ? { present: true, value: l.parent } : { present: false, value: undefined },
          right: r ? { present: true, value: r.parent } : { present: false, value: undefined },
        },
        parentDecision: null,
        fields: new Map(),
      };

      if (b) {
        if (l && r) {
          entry.presence = 'base';
        } else if (!l && !r) {
          entry.presence = 'deleted';
        } else {
          const survivor = l || r;
          const changed = !contentEqual(survivor, b);
          entry.presence = changed ? 'conflict' : 'deleted';
          entry.modified[survivor === l ? 'left' : 'right'] = changed;
          if (changed) {
            conflicts.push({
              type: 'delete', id, keyString: 'delete:' + id,
              deletedSide: l ? 'right' : 'left',
              modifiedSide: l ? 'left' : 'right',
            });
          }
        }
      } else if (l && r) {
        entry.presence = 'both';
        entry.nodeAddConflict = !contentEqual(l, r);
        if (entry.nodeAddConflict) conflicts.push({ type: 'add', id, keyString: 'add:' + id });
      } else if (l) {
        entry.presence = 'left';
      } else {
        entry.presence = 'right';
      }

      // Parent decision when both sides carry the node.
      if (entry.presence === 'base' || entry.presence === 'both') {
        entry.parentDecision = decideState(entry.parentStates.base, entry.parentStates.left, entry.parentStates.right);
        if (entry.parentDecision.kind === 'conflict' && !entry.nodeAddConflict) {
          conflicts.push({ type: 'parent', id, keyString: 'parent:' + id });
        }
      } else if (entry.presence === 'left' || entry.presence === 'right') {
        entry.parentDecision = { kind: entry.presence, state: entry.parentStates[entry.presence] };
      } else {
        entry.parentDecision = { kind: 'none' };
      }

      // Field decisions only where both branches carry the node and node-level
      // add conflict does not already swallow the comparison.
      if ((entry.presence === 'base' || entry.presence === 'both') && !entry.nodeAddConflict) {
        const keys = new Set();
        [b, l, r].forEach((n) => { if (n) Object.keys(n.fields).forEach((k) => keys.add(k)); });
        [...keys].sort(cmpCodepoint).forEach((key) => {
          const fe = {
            key,
            base: fieldState(b, key),
            left: fieldState(l, key),
            right: fieldState(r, key),
          };
          fe.decision = decideState(fe.base, fe.left, fe.right);
          entry.fields.set(key, fe);
          if (fe.decision.kind === 'conflict') {
            conflicts.push({ type: 'field', id, key, keyString: 'field:' + id + ':' + key });
          }
        });
      }

      entries.set(id, entry);
    }

    conflicts.sort((a, b) => {
      if (a.id !== b.id) return a.id - b.id;
      const rank = { delete: 0, add: 1, parent: 2, field: 3 };
      if (rank[a.type] !== rank[b.type]) return rank[a.type] - rank[b.type];
      return cmpCodepoint(a.key || '', b.key || '');
    });

    return { entries, conflicts, order: ids };
  }

  /* ---------------- build ---------------- */

  /**
   * Applies choices and hand repairs to produce a preview snapshot.
   * Unresolved items are left out (field) or previewed at a conservative
   * fallback (parent, whole-node presence) and reported in `remaining`.
   *
   * plan = {
   *   choices: Map<keyString,'left'|'right'>,
   *   parentOverrides: Map<id, number|null>,
   *   fieldOverrides: Map<id, Map<key, {present, value}>>,
   * }
   */
  function buildMerged(merge, plan) {
    plan = plan || {};
    const choices = plan.choices || new Map();
    const parentOverrides = plan.parentOverrides || new Map();
    const fieldOverrides = plan.fieldOverrides || new Map();
    const remaining = [];
    const pending = new Map();
    const nodes = [];
    const nodeById = new Map();

    const pendingFor = (id) => {
      if (!pending.has(id)) pending.set(id, { presence: false, parent: false, add: false, fields: new Set() });
      return pending.get(id);
    };

    const applyRepairs = (id, node) => {
      if (parentOverrides.has(id)) node.parent = parentOverrides.get(id);
      const fo = fieldOverrides.get(id);
      if (fo) {
        fo.forEach((v, key) => {
          if (v.present) node.fields[key] = isRefObject(v.value) ? { ref: v.value.ref } : v.value;
          else delete node.fields[key];
        });
      }
      return node;
    };

    const fromSide = (sideNode) => ({
      id: sideNode.id,
      parent: sideNode.parent,
      fields: cloneFields(sideNode.fields),
    });

    for (const [id, entry] of merge.entries) {
      let node = null;
      let parentSource = 'merge';

      if (entry.presence === 'deleted') {
        continue;
      } else if (entry.presence === 'conflict') {
        const chosen = choices.get('delete:' + id);
        if (!chosen) {
          pendingFor(id).presence = true;
          remaining.push({ type: 'delete', id, keyString: 'delete:' + id });
          node = fromSide(entry.left || entry.right);
          parentSource = 'preview';
        } else {
          const sideNode = chosen === 'left' ? entry.left : entry.right;
          if (!sideNode) continue; // chose the deleting side
          node = fromSide(sideNode);
          parentSource = chosen;
        }
      } else if (entry.presence === 'add' /* unused */) {
        continue;
      } else if (entry.presence === 'left') {
        node = fromSide(entry.left);
        parentSource = 'left';
      } else if (entry.presence === 'right') {
        node = fromSide(entry.right);
        parentSource = 'right';
      } else if (entry.presence === 'both') {
        if (entry.nodeAddConflict) {
          const chosen = choices.get('add:' + id);
          if (!chosen) {
            pendingFor(id).add = true;
            remaining.push({ type: 'add', id, keyString: 'add:' + id });
            node = fromSide(entry.left);
          } else {
            node = fromSide(chosen === 'left' ? entry.left : entry.right);
          }
          parentSource = chosen || 'preview';
        } else {
          node = fromSide(entry.left);
        }
      } else {
        // presence 'base': field + parent merge
        node = { id, parent: null, fields: emptyFields() };

        // parent
        if (parentOverrides.has(id)) {
          node.parent = parentOverrides.get(id);
          parentSource = 'hand';
        } else {
          const d = entry.parentDecision;
          if (d.kind === 'conflict') {
            const chosen = choices.get('parent:' + id);
            if (!chosen) {
              // Preview with the base parent while flagged as pending.
              node.parent = entry.parentStates.base.present
                ? entry.parentStates.base.value
                : entry.parentStates.left.present ? entry.parentStates.left.value : null;
              parentSource = 'preview';
              pendingFor(id).parent = true;
              remaining.push({ type: 'parent', id, keyString: 'parent:' + id });
            } else {
              node.parent = chosen === 'left' ? entry.parentStates.left.value : entry.parentStates.right.value;
              parentSource = chosen;
            }
          } else if (d.kind === 'same') {
            node.parent = entry.parentStates.left.value;
          } else {
            node.parent = d.state.value;
            parentSource = d.kind;
          }
        }

        // fields
        const fo = fieldOverrides.get(id);
        for (const [key, fe] of entry.fields) {
          if (fo && fo.has(key)) {
            const ov = fo.get(key);
            if (ov.present) node.fields[key] = isRefObject(ov.value) ? { ref: ov.value.ref } : ov.value;
            continue;
          }
          if (fe.decision.kind === 'conflict') {
            const chosen = choices.get('field:' + id + ':' + key);
            if (!chosen) {
              pendingFor(id).fields.add(key);
              remaining.push({ type: 'field', id, key, keyString: 'field:' + id + ':' + key });
              continue;
            }
            const side = chosen === 'left' ? fe.left : fe.right;
            if (side.present) node.fields[key] = isRefObject(side.value) ? { ref: side.value.ref } : side.value;
            continue;
          }
          const st = fe.decision.kind === 'same' ? fe.left
            : fe.decision.kind === 'left' ? fe.left : fe.right;
          if (st.present) node.fields[key] = isRefObject(st.value) ? { ref: st.value.ref } : st.value;
        }
      }

      if (!node) continue;
      applyRepairs(id, node);
      nodes.push(node);
      nodeById.set(id, node);
      if (parentSource === 'hand') {
        // parent came from a repair; nothing extra to flag
      }
    }

    nodes.sort((a, b) => a.id - b.id);
    remaining.sort((a, b) => {
      if (a.id !== b.id) return a.id - b.id;
      const rank = { delete: 0, add: 1, parent: 2, field: 3 };
      if (rank[a.type] !== rank[b.type]) return rank[a.type] - rank[b.type];
      return cmpCodepoint(a.key || '', b.key || '');
    });

    return { nodes, remaining, pending, byId: nodeById };
  }

  /* ---------------- structural validation ---------------- */

  function validateTree(nodes) {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const dangling = [];
    for (const n of nodes) {
      Object.keys(n.fields).forEach((k) => {
        const t = refTarget(n.fields[k]);
        if (t !== null && !byId.has(t)) dangling.push({ id: n.id, key: k, target: t });
      });
    }
    dangling.sort((a, b) => a.id - b.id || cmpCodepoint(a.key, b.key));

    const cycles = [];
    const cycleKeys = new Set();
    const done = new Set();
    for (const n of nodes) {
      if (done.has(n.id)) continue;
      const path = [];
      const pos = new Map();
      let cur = n.id;
      while (cur !== null && cur !== undefined && byId.has(cur) && !done.has(cur)) {
        if (pos.has(cur)) {
          const cyc = rotateToMin(path.slice(pos.get(cur)));
          const k = cyc.slice().sort(cmpId).join(',');
          if (!cycleKeys.has(k)) { cycleKeys.add(k); cycles.push(cyc); }
          break;
        }
        pos.set(cur, path.length);
        path.push(cur);
        cur = byId.get(cur).parent;
      }
      path.forEach((id) => done.add(id));
    }
    cycles.sort((a, b) => Math.min(...a) - Math.min(...b));

    const orphaned = [];
    for (const n of nodes) {
      let cur = n.id;
      const seen = new Set();
      let bad = false;
      while (cur !== null && cur !== undefined) {
        if (seen.has(cur)) { bad = false; break; }
        seen.add(cur);
        const nd = byId.get(cur);
        if (!nd) { bad = true; break; }
        cur = nd.parent;
      }
      if (bad) orphaned.push(n.id);
    }
    orphaned.sort(cmpId);

    return {
      orphaned,
      cycles,
      dangling,
      ok: orphaned.length === 0 && cycles.length === 0 && dangling.length === 0,
      count: orphaned.length + cycles.length + dangling.length,
    };
  }

  /* ---------------- export ---------------- */

  // Manual serialization: JSON.stringify on objects would hoist integer-like
  // keys, breaking the codepoint field order the contract requires.
  function serializeValue(v) {
    if (isRefObject(v)) return '{"ref":' + String(v.ref) + '}';
    return JSON.stringify(v);
  }

  function serialize(snapshot) {
    const lines = snapshot.slice().sort((a, b) => a.id - b.id).map((n) => {
      const keys = Object.keys(n.fields).sort(cmpCodepoint);
      const parent = n.parent === undefined ? null : n.parent;
      if (!keys.length) {
        return '  {"id":' + n.id + ',"parent":' + (parent === null ? 'null' : parent) + ',"fields":{}}';
      }
      const body = keys
        .map((k) => '      ' + JSON.stringify(k) + ':' + serializeValue(n.fields[k]))
        .join(',\n');
      return '  {"id":' + n.id + ',"parent":' + (parent === null ? 'null' : parent) + ',"fields":{\n' + body + '\n    }}';
    });
    return '[\n' + lines.join(',\n') + '\n]\n';
  }

  /** Parses exported text and proves it matches the intended snapshot. */
  function roundTripCheck(text, snapshot) {
    const parsed = parseSnapshot(text, '成品');
    if (!parsed.ok) return { ok: false, reason: '成品无法重新解析', errors: parsed.errors };
    const expected = snapshot.slice().sort((a, b) => a.id - b.id);
    if (!valEq(parsed.order, expected.map((n) => n.id))) {
      return { ok: false, reason: '重新解析的节点编号与合并结果不一致' };
    }
    if (!valEq(parsed.nodes, expected)) {
      return { ok: false, reason: '重新解析的节点内容与合并结果不一致' };
    }
    const v = validateTree(parsed.nodes);
    if (!v.ok) return { ok: false, reason: '成品重新解析后结构不一致', validation: v };
    return { ok: true };
  }

  return {
    canon, valEq, cmpCodepoint, cmpId,
    isRefObject, isScalar, isFieldValue, refTarget,
    parseSnapshot, findCycle, fieldState, decideState,
    mergeSnapshots, buildMerged, conflictKey,
    validateTree, serialize, roundTripCheck,
  };
});
