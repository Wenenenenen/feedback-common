/* AOI hysteresis engine — self-contained, no third-party spatial index.
 * Works in the browser (global AOICore) and in Node (module.exports).
 *
 * Contract (see samples/spec.md):
 *  - tick: apply all events first, then resolve every live observer.
 *  - visibility premise: phase intersection AND (!stealth || observer.detect).
 *  - forced visible team: same non-zero team, premise holds, ignores distance,
 *    does not consume the normal cap K.
 *  - normal candidates: retained (was visible previous tick) survive inside
 *    r_out and gain h_bonus; newcomers must be inside r_in.
 *  - rank by eff priority desc, squared distance asc, id asc, keep top K.
 *  - event stream: ascending Leave ids first, then ascending Enter ids.
 */
(function (root) {
  'use strict';

  const MAX_MAP = 4096;
  const MAX_ENTITIES = 2000;
  const MAX_OBSERVERS = 500;
  const MAX_TICKS = 1000;

  class AoiError extends Error {
    constructor(message, list) {
      super(message);
      this.name = 'AoiError';
      this.list = list || [message];
    }
  }

  const isInt = (v) => typeof v === 'number' && Number.isFinite(v) && Math.floor(v) === v;
  const isNonNegInt = (v) => isInt(v) && v >= 0;
  const isBool = (v) => typeof v === 'boolean';
  const isMask = (v) => isInt(v) && v >= 0 && v <= 0xffffffff;

  const ENTITY_FIELDS = [
    'id', 'x', 'y', 'is_observer', 'team_id', 'phase_mask',
    'stealth', 'detect_stealth', 'priority',
  ];

  function validateEntityRaw(e, where, errs) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) {
      errs.push(where + ': 实体必须是对象');
      return false;
    }
    for (const f of ENTITY_FIELDS) {
      if (!(f in e)) { errs.push(where + ': 缺少字段 ' + f); return false; }
    }
    if (!isInt(e.id) || e.id <= 0) errs.push(where + ': id 必须是正整数');
    if (!isInt(e.x) || !isInt(e.y)) errs.push(where + ': 坐标必须是整数');
    if (!isBool(e.is_observer)) errs.push(where + ': is_observer 必须是布尔');
    if (!isNonNegInt(e.team_id)) errs.push(where + ': team_id 必须是非负整数');
    if (!isMask(e.phase_mask)) errs.push(where + ': phase_mask 必须是 32 位非负整数');
    if (!isBool(e.stealth)) errs.push(where + ': stealth 必须是布尔');
    if (!isBool(e.detect_stealth)) errs.push(where + ': detect_stealth 必须是布尔');
    if (!isInt(e.priority)) errs.push(where + ': priority 必须是整数');
    return true;
  }

  function validateInput(input, overrideParams) {
    const errs = [];
    if (!input || typeof input !== 'object') {
      return ['输入必须是 JSON 对象'];
    }
    const mapSize = input.map_size;
    if (!isInt(mapSize) || mapSize <= 0 || mapSize > MAX_MAP) {
      errs.push('map_size 必须是 1..' + MAX_MAP + ' 的整数');
    }

    const params = Object.assign({}, input.params, overrideParams || {});
    for (const k of ['r_in', 'r_out', 'cap_k', 'h_bonus']) {
      if (!isNonNegInt(params[k])) errs.push('参数 ' + k + ' 必须是非负整数');
    }
    if (isInt(params.r_in) && params.r_in <= 0) errs.push('r_in 必须是正整数');
    if (isInt(params.r_in) && isInt(params.r_out) && params.r_out < params.r_in) {
      errs.push('r_out 必须不小于 r_in');
    }

    const initials = input.initial_entities;
    if (!Array.isArray(initials)) {
      errs.push('initial_entities 必须是数组');
    } else {
      if (initials.length > MAX_ENTITIES) errs.push('initial_entities 超过 ' + MAX_ENTITIES + ' 个');
      const ids = new Set();
      let obs = 0;
      initials.forEach((e, i) => {
        const where = 'initial_entities[' + i + ']';
        if (!validateEntityRaw(e, where, errs)) return;
        if (ids.has(e.id)) errs.push(where + ': id ' + e.id + ' 重复');
        ids.add(e.id);
        if (isInt(e.x) && isInt(mapSize) && (e.x < 0 || e.x > mapSize || e.y < 0 || e.y > mapSize)) {
          errs.push(where + ': 坐标越出 [0, ' + mapSize + ']');
        }
        if (e.is_observer === true) obs++;
      });
      if (obs > MAX_OBSERVERS) errs.push('观察者超过 ' + MAX_OBSERVERS + ' 名');
    }

    const ticks = input.ticks;
    if (!Array.isArray(ticks)) {
      errs.push('ticks 必须是数组');
    } else {
      if (ticks.length > MAX_TICKS) errs.push('ticks 超过 ' + MAX_TICKS + ' 拍');
      const alive = new Set();
      const everUsed = new Set();
      if (Array.isArray(initials)) {
        for (const e of initials) {
          if (e && isInt(e.id)) { alive.add(e.id); everUsed.add(e.id); }
        }
      }
      ticks.forEach((tk, ti) => {
        const where = 'ticks[' + ti + ']';
        if (!tk || typeof tk !== 'object' || !Array.isArray(tk.events)) {
          errs.push(where + ': 需要 events 数组');
          return;
        }
        tk.events.forEach((ev, ei) => {
          const w = where + '.events[' + ei + ']';
          if (!ev || typeof ev !== 'object') { errs.push(w + ': 事件必须是对象'); return; }
          const id = ev.id;
          if (!isInt(id) || id <= 0) { errs.push(w + ': id 必须是正整数'); return; }
          const op = ev.op;
          switch (op) {
            case 'move': {
              if (!isInt(ev.x) || !isInt(ev.y)) { errs.push(w + ': move 坐标必须是整数'); break; }
              if (isInt(mapSize) && (ev.x < 0 || ev.x > mapSize || ev.y < 0 || ev.y > mapSize)) {
                errs.push(w + ': move 坐标越出 [0, ' + mapSize + ']');
              }
              if (!alive.has(id)) errs.push(w + ': move 目标 id ' + id + ' 不存在');
              break;
            }
            case 'set_phase':
              if (!isMask(ev.phase_mask)) errs.push(w + ': phase_mask 必须是 32 位非负整数');
              if (!alive.has(id)) errs.push(w + ': 目标 id ' + id + ' 不存在');
              break;
            case 'set_stealth':
              if (!isBool(ev.stealth)) errs.push(w + ': stealth 必须是布尔');
              if (!alive.has(id)) errs.push(w + ': 目标 id ' + id + ' 不存在');
              break;
            case 'set_detect':
              if (!isBool(ev.detect_stealth)) errs.push(w + ': detect_stealth 必须是布尔');
              if (!alive.has(id)) errs.push(w + ': 目标 id ' + id + ' 不存在');
              break;
            case 'set_team':
              if (!isNonNegInt(ev.team_id)) errs.push(w + ': team_id 必须是非负整数');
              if (!alive.has(id)) errs.push(w + ': 目标 id ' + id + ' 不存在');
              break;
            case 'set_priority':
              if (!isInt(ev.priority)) errs.push(w + ': priority 必须是整数');
              if (!alive.has(id)) errs.push(w + ': 目标 id ' + id + ' 不存在');
              break;
            case 'spawn': {
              if (everUsed.has(id)) errs.push(w + ': spawn 复用 id ' + id + '（已存在或已销毁）');
              const probe = Object.assign({}, ev);
              delete probe.op;
              validateEntityRaw(probe, w, errs);
              if (isInt(ev.x) && isInt(mapSize) && (ev.x < 0 || ev.x > mapSize || ev.y < 0 || ev.y > mapSize)) {
                errs.push(w + ': spawn 坐标越出 [0, ' + mapSize + ']');
              }
              // Any validation error aborts the whole run, so reserving the id
              // unconditionally only matters for the valid case.
              alive.add(id); everUsed.add(id);
              break;
            }
            case 'despawn':
              if (!alive.has(id)) errs.push(w + ': despawn 目标 id ' + id + ' 不存在');
              else alive.delete(id);
              break;
            default:
              errs.push(w + ': 未知 op "' + op + '"');
          }
        });
      });
    }
    return errs;
  }

  // -------------------------------------------------------------------------
  // Spatial grid: fixed cells of side max(1, r_out). A query covers the 3x3
  // block around the observer's cell, which provably contains every entity
  // with d <= r_out (cell side == r_out).
  // -------------------------------------------------------------------------
  class Grid {
    constructor(mapSize, cellSize) {
      this.cellSize = Math.max(1, cellSize);
      this.w = Math.floor(mapSize / this.cellSize) + 1;
      this.cells = new Map();
    }
    cx(x) { return Math.floor(x / this.cellSize); }
    key(cx, cy) { return cy * this.w + cx; }
    add(e) {
      const k = this.key(this.cx(e.x), this.cx(e.y));
      let arr = this.cells.get(k);
      if (!arr) { arr = []; this.cells.set(k, arr); }
      arr.push(e);
      e._gridKey = k;
      e._gridArr = arr;
    }
    remove(e) {
      const arr = e._gridArr;
      if (!arr) return;
      const i = arr.indexOf(e);
      if (i >= 0) {
        arr[i] = arr[arr.length - 1];
        arr.pop();
      }
      if (arr.length === 0) this.cells.delete(e._gridKey);
      e._gridArr = null;
      e._gridKey = -1;
    }
    move(e) {
      const k = this.key(this.cx(e.x), this.cx(e.y));
      if (k === e._gridKey) return;
      this.remove(e);
      let arr = this.cells.get(k);
      if (!arr) { arr = []; this.cells.set(k, arr); }
      arr.push(e);
      e._gridKey = k;
      e._gridArr = arr;
    }
  }

  // Team index uses swap-removal and a back-reference on the entity.
  class TeamIndex {
    constructor() { this.map = new Map(); }
    add(e) {
      if (e.team_id <= 0) { e._teamArr = null; return; }
      let arr = this.map.get(e.team_id);
      if (!arr) { arr = []; this.map.set(e.team_id, arr); }
      e._teamArr = arr;
      arr.push(e);
    }
    remove(e) {
      const arr = e._teamArr;
      if (!arr) return;
      const i = arr.indexOf(e);
      if (i >= 0) {
        arr[i] = arr[arr.length - 1];
        arr.pop();
      }
      if (arr.length === 0) this.map.delete(e.team_id);
      e._teamArr = null;
    }
    move(e, newTeam) {
      const oldArr = e._teamArr;
      if (oldArr) {
        const i = oldArr.indexOf(e);
        if (i >= 0) { oldArr[i] = oldArr[oldArr.length - 1]; oldArr.pop(); }
        if (oldArr.length === 0) this.map.delete(e.team_id);
        e._teamArr = null;
      }
      e.team_id = newTeam;
      this.add(e);
    }
  }

  function makeEntity(src) {
    return {
      id: src.id, x: src.x, y: src.y,
      is_observer: src.is_observer === true,
      team_id: src.team_id,
      phase_mask: src.phase_mask >>> 0,
      stealth: src.stealth === true,
      detect_stealth: src.detect_stealth === true,
      priority: src.priority,
      alive: true,
      _gridKey: -1, _gridArr: null, _teamArr: null,
    };
  }

  // -------------------------------------------------------------------------
  function run(rawInput, options) {
    options = options || {};
    const override = options.params || null;
    const errs = validateInput(rawInput, override);
    if (errs.length) throw new AoiError(errs[0], errs);

    const mapSize = rawInput.map_size;
    const params = {
      r_in: params0(rawInput.params, override, 'r_in'),
      r_out: params0(rawInput.params, override, 'r_out'),
      cap_k: params0(rawInput.params, override, 'cap_k'),
      h_bonus: params0(rawInput.params, override, 'h_bonus'),
    };
    function params0(base, ov, k) { return (ov && ov[k] !== undefined) ? ov[k] : base[k]; }

    const rIn2 = params.r_in * params.r_in;
    const rOut2 = params.r_out * params.r_out;
    const capK = params.cap_k;
    const bonus = params.h_bonus;

    const entities = new Map();          // alive only
    const observers = [];                // alive observers, sorted by id
    const grid = new Grid(mapSize, params.r_out);
    const teams = new TeamIndex();
    const everUsed = new Set();

    function insertObserver(e) {
      let lo = 0, hi = observers.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (observers[mid].id < e.id) lo = mid + 1; else hi = mid;
      }
      observers.splice(lo, 0, e);
    }
    function removeObserver(e) {
      const i = observers.indexOf(e);
      if (i >= 0) observers.splice(i, 1);
    }

    for (const src of rawInput.initial_entities) {
      const e = makeEntity(src);
      entities.set(e.id, e);
      everUsed.add(e.id);
      grid.add(e);
      teams.add(e);
      if (e.is_observer) insertObserver(e);
    }

    const T = rawInput.ticks.length;
    const t0 = nowMs();
    const verify = options.verify === true;
    const auditStream = options.audit === true;
    const keepReasons = options.keepReasons === true;
    const snapsWanted = options.snapshots || [];
    const snapsIndex = new Map();
    snapsWanted.forEach(t => { if (t >= 0 && t < T) snapsIndex.set(t, true); });

    // Per-observer state: two alternating visible sets (no per-tick allocation)
    // plus the leave timestamps used for the flicker statistic.
    const logs = new Map(); // observer id -> log object (survives despawn)

    function makeLog() {
      return { L: new Array(T).fill(null), E: new Array(T).fill(null), snap: {} };
    }
    function attachObs(ob) {
      ob._st = { cur: new Set(), next: new Set(), pending: new Map() };
      ob._log = makeLog();
      logs.set(ob.id, ob._log);
    }
    for (const ob of observers) attachObs(ob);

    // Dirty-observer tracking. An event dirties an observer only when it could
    // change that observer's result: the moved entity enters the observer's
    // outer cell block, or changes phase/stealth/team while nearby. Observers
    // are re-resolved lazily, right before their tick is logged.
    const dirty = new Set();
    const pendingEvents = [];
    const dirtyTeam = new Map(); // team_id -> {dirty: bool}

    // statistics
    let totalLeaves = 0, totalEnters = 0;
    let forcedTotal = 0;
    let visibleSum = 0, visibleSamples = 0;
    let maxVisible = 0, minVisible = Infinity;
    let flicker = 0;
    const flickerLastLeave = new Map(); // `${oid}:${eid}` -> tick
    let verifyMismatches = 0, verifyChecks = 0;
    const leaveReasons = new Map(); // tick:observer -> Map(eid -> reason) for UI
    // Reusable buffers for candidate triples (eff, d2, id).
    let capBuf = 0, capEff = new Int32Array(1024), capD2 = new Float64Array(1024), capId = new Int32Array(1024);
    // O(1)-allocation scratch for the bounded top-K scan.
    let slotsEff = new Int32Array(64), slotsD2 = new Float64Array(64), slotsId = new Int32Array(64);
    let selectOrder = new Int32Array(1024);
    // Replay sets for the post-run stream audit.
    const replay = auditStream ? new Map() : null;
    for (const ob of observers) if (replay) replay.set(ob.id, new Set());
    // A tick only re-resolves observers whose result the events can change.
    // Static observers keep their previous visible set, so no events are
    // emitted for them.
    const dirtyObs = new Set();
    function markObsNearby(x, y) {
      const cx = grid.cx(x), cy = grid.cx(y), W = grid.w, cells = grid.cells;
      for (let gy = cy - 1; gy <= cy + 1; gy++) {
        if (gy < 0 || gy >= W) continue;
        for (let gx = cx - 1; gx <= cx + 1; gx++) {
          if (gx < 0 || gx >= W) continue;
          const arr = cells.get(gy * W + gx);
          if (!arr) continue;
          for (let i = 0; i < arr.length; i++) if (arr[i].is_observer) dirtyObs.add(arr[i]);
        }
      }
    }
    for (const ob of observers) dirtyObs.add(ob);

    // Per-observer cached forced team pack. Rebuilt only when the observer's
    // own team/phase/detect changes, or when any same-team entity changes
    // (membership, phase, stealth, or life state). A version counter on the
    // team group makes that invalidation O(1).
    const teamVersion = new Map(); // team_id -> int
    const teamVersionAny = { v: 0 };
    function bumpTeam(teamId) {
      if (teamId > 0) teamVersion.set(teamId, (teamVersion.get(teamId) || 0) + 1);
      teamVersionAny.v++;
      // Forced visibility ignores distance, so every observer on this team
      // must recompute even if it is nowhere near the changed entity.
      if (teamId > 0) {
        const arr = teams.map.get(teamId);
        if (arr) for (let i = 0; i < arr.length; i++) if (arr[i].is_observer) dirtyObs.add(arr[i]);
      }
    }
    // Forced packs are shared per (team, phase, detect) group, not per
    // observer, so a crowd of same-team observers pays for one scan.
    const forcedGroups = new Map(); // team -> Map(groupKey -> {entry, ver})
    const tidyStamp = (() => { let s = 0; return () => ++s; })();
    function forcedEntry(ob) {
      if (ob.team_id <= 0) return null;
      let groups = forcedGroups.get(ob.team_id);
      if (!groups) { groups = new Map(); forcedGroups.set(ob.team_id, groups); }
      const key = ob.phase_mask + '|' + (ob.detect_stealth ? 1 : 0);
      const ver = teamVersion.get(ob.team_id) || 0;
      const hit = groups.get(key);
      if (hit && hit.ver === ver) return hit.entry;
      const members = teams.map.get(ob.team_id);
      const list = [];
      if (members) {
        for (let i = 0; i < members.length; i++) {
          const e = members[i];
          if (e.alive && (!e.stealth || ob.detect_stealth) &&
              (ob.phase_mask & e.phase_mask) !== 0) list.push(e.id);
        }
      }
      list.sort(ascId);
      const ids = new Set(list);
      const entry = { list, ids };
      groups.set(key, { ver, entry });
      return entry;
    }

    // per tick
    for (let t = 0; t < T; t++) {
      // 1) apply events in order
      const events = rawInput.ticks[t].events;
      for (let i = 0; i < events.length; i++) {
        const ev = events[i];
        const id = ev.id;
        switch (ev.op) {
          case 'move': {
            const e = entities.get(id);
            if (e.is_observer) dirtyObs.add(e);
            markObsNearby(e.x, e.y);        // observers that had it in range
            e.x = ev.x; e.y = ev.y;
            grid.move(e);
            markObsNearby(e.x, e.y);        // observers that now have it in range
            break;
          }
          case 'set_phase': {
            const e = entities.get(id);
            markObsNearby(e.x, e.y);
            bumpTeam(e.team_id);
            if (e.is_observer) dirtyObs.add(e);
            e.phase_mask = ev.phase_mask >>> 0;
            break;
          }
          case 'set_stealth': {
            const e = entities.get(id);
            markObsNearby(e.x, e.y);
            bumpTeam(e.team_id);
            e.stealth = ev.stealth === true;
            break;
          }
          case 'set_detect': {
            const e = entities.get(id);
            if (e.is_observer) {
              dirtyObs.add(e);
              // the observer's own detect change can reveal stealthy
              // candidates anywhere in its radius
              markObsNearby(e.x, e.y);
            }
            e.detect_stealth = ev.detect_stealth === true;
            break;
          }
          case 'set_team': {
            const e = entities.get(id);
            markObsNearby(e.x, e.y);
            bumpTeam(e.team_id);            // losing forced visibility
            teams.move(e, ev.team_id);
            bumpTeam(e.team_id);            // gaining forced visibility
            if (e.is_observer) dirtyObs.add(e);
            break;
          }
          case 'set_priority': {
            const e = entities.get(id);
            markObsNearby(e.x, e.y);
            if (e.is_observer) dirtyObs.add(e);
            e.priority = ev.priority;
            break;
          }
          case 'spawn': {
            const src = {
              id, x: ev.x, y: ev.y, is_observer: ev.is_observer,
              team_id: ev.team_id, phase_mask: ev.phase_mask, stealth: ev.stealth,
              detect_stealth: ev.detect_stealth, priority: ev.priority,
            };
            const e = makeEntity(src);
            entities.set(id, e);
            everUsed.add(id);
            grid.add(e);
            teams.add(e);
            markObsNearby(e.x, e.y);
            if (e.is_observer) {
              insertObserver(e);
              attachObs(e);
              dirtyObs.add(e);
            }
            bumpTeam(e.team_id);
            break;
          }
          case 'despawn': {
            const e = entities.get(id);
            if (e.is_observer) removeObserver(e);
            markObsNearby(e.x, e.y);
            bumpTeam(e.team_id);
            grid.remove(e);
            teams.remove(e);
            e.alive = false;
            entities.delete(id);
            break;
          }
        }
      }

      // (forced-team packing is cached per observer; see forcedEntry)

      // 2) resolve each live observer whose result the events can change
      for (let oi = 0; oi < observers.length; oi++) {
        const ob = observers[oi];
        if (!dirtyObs.has(ob)) {
          // Clean observers keep last tick's set. Still capture a requested
          // snapshot so the UI and the audit see the real visible set.
          if (snapsIndex.has(t)) {
            const st0 = ob._st;
            if (st0 && st0.cur.size) {
              const arr = [];
              st0.cur.forEach(id => arr.push(id));
              arr.sort(ascId);
              ob._log.snap[t] = arr;
            } else {
              ob._log.snap[t] = [];
            }
          }
          continue;
        }
        const obId = ob.id;
        const st = ob._st;
        const log = ob._log;
        const prevSet = st.cur;
        const cur = st.next;
        const pending = st.pending;
        cur.clear();
        const forced = forcedEntry(ob);
        let forcedCount = 0;
        if (forced) {
          for (let i = 0; i < forced.list.length; i++) {
            const id = forced.list[i];
            if (id !== obId) { cur.add(id); forcedCount++; }
          }
        }
        forcedTotal += forcedCount;

        // candidate collection from the 3x3 grid block
        const phase = ob.phase_mask;
        const detect = ob.detect_stealth;
        const ox = ob.x, oy = ob.y;
        const cx = grid.cx(ox), cy = grid.cx(oy);
        const W = grid.w;
        const cells = grid.cells;
        const forcedIds = forced ? forced.ids : null;
        capBuf = 0;
        for (let gy = cy - 1; gy <= cy + 1; gy++) {
          if (gy < 0 || gy >= W) continue;
          for (let gx = cx - 1; gx <= cx + 1; gx++) {
            if (gx < 0 || gx >= W) continue;
            const arr = cells.get(gy * W + gx);
            if (!arr) continue;
            for (let j = 0; j < arr.length; j++) {
              const e = arr[j];
              if (e === ob) continue;
              if (forcedIds !== null && forcedIds.has(e.id)) continue;
              if (e.stealth && !detect) continue;
              if ((phase & e.phase_mask) === 0) continue;
              const dx = ox - e.x, dy = oy - e.y;
              const d2 = dx * dx + dy * dy;
              // was_visible is the previous tick's membership; keep it while
              // the set is still readable, before we rebuild `cur`.
              const was = prevSet.has(e.id);
              let eff;
              if (was) {
                if (d2 > rOut2) {
                  continue;
                }
                eff = e.priority + bonus;
              } else {
                if (d2 > rIn2) continue;
                eff = e.priority;
              }
              if (capBuf >= capEff.length) {
                const n = capEff.length << 1;
                const ne = new Int32Array(n), nd = new Float64Array(n), ni = new Int32Array(n);
                ne.set(capEff); nd.set(capD2); ni.set(capId);
                capEff = ne; capD2 = nd; capId = ni;
              }
              capEff[capBuf] = eff; capD2[capBuf] = d2; capId[capBuf] = e.id;
              capBuf++;
            }
          }
        }

        // Select the top K by (eff desc, d2 asc, id asc). With small K a
        // bounded scan beats a full sort; for large K fall back to sorting.
        let take;
        if (capK === 0) {
          take = 0;
        } else if (capBuf <= capK) {
          take = capBuf;
          for (let i = 0; i < take; i++) cur.add(capId[i]);
        } else if (capK <= 32) {
          // Maintain an insertion-sorted top-K window in scratch arrays.
          let len = 0;
          for (let i = 0; i < capBuf; i++) {
            const eff = capEff[i], d2 = capD2[i], id = capId[i];
            if (len < capK) {
              let pos = len;
              while (pos > 0 && better(eff, d2, id, slotsEff[pos - 1], slotsD2[pos - 1], slotsId[pos - 1])) {
                slotsEff[pos] = slotsEff[pos - 1]; slotsD2[pos] = slotsD2[pos - 1]; slotsId[pos] = slotsId[pos - 1];
                pos--;
              }
              slotsEff[pos] = eff; slotsD2[pos] = d2; slotsId[pos] = id;
              len++;
            } else if (better(eff, d2, id, slotsEff[len - 1], slotsD2[len - 1], slotsId[len - 1])) {
              let pos = len - 1;
              while (pos > 0 && better(eff, d2, id, slotsEff[pos - 1], slotsD2[pos - 1], slotsId[pos - 1])) {
                slotsEff[pos] = slotsEff[pos - 1]; slotsD2[pos] = slotsD2[pos - 1]; slotsId[pos] = slotsId[pos - 1];
                pos--;
              }
              slotsEff[pos] = eff; slotsD2[pos] = d2; slotsId[pos] = id;
            }
          }
          for (let i = 0; i < len; i++) cur.add(slotsId[i]);
          take = len;
        } else {
          // large K: full sort of the candidate buffer
          const order = selectOrder;
          for (let i = 0; i < capBuf; i++) order[i] = i;
          const buf = Array.prototype.slice.call(order.subarray(0, capBuf));
          buf.sort((a, b) => better(capEff[a], capD2[a], capId[a], capEff[b], capD2[b], capId[b]) ? -1
            : (better(capEff[b], capD2[b], capId[b], capEff[a], capD2[a], capId[a]) ? 1 : 0));
          take = capK < capBuf ? capK : capBuf;
          for (let i = 0; i < take; i++) cur.add(capId[buf[i]]);
        }

        // 3) incremental stream, computed while the old set is intact
        const leaves = [];
        prevSet.forEach(id => {
          if (!cur.has(id)) {
            leaves.push(id);
            if (keepReasons && !pending.has(id)) pending.set(id, 'cap');
          }
        });
        leaves.sort(ascId);
        const enters = [];
        cur.forEach(id => { if (!prevSet.has(id)) enters.push(id); });
        enters.sort(ascId);

        if (leaves.length) {
          log.L[t] = leaves;
          totalLeaves += leaves.length;
          for (let i = 0; i < leaves.length; i++) flickerLastLeave.set(obId + ':' + leaves[i], t);
          if (keepReasons) {
            const rmap = new Map();
            for (let i = 0; i < leaves.length; i++) {
              const id = leaves[i];
              const e = entities.get(id);
              let reason;
              if (!e) reason = 'despawn';
              else if ((phase & e.phase_mask) === 0 || (e.stealth && !detect)) reason = 'premise';
              else if (pending.has(id)) reason = pending.get(id);
              else {
                const dx = ox - e.x, dy = oy - e.y;
                reason = (dx * dx + dy * dy) > rOut2 ? 'radius' : 'cap';
              }
              rmap.set(id, reason);
            }
            leaveReasons.set(t + ':' + obId, rmap);
          }
        }
        pending.clear();
        if (enters.length) {
          log.E[t] = enters;
          totalEnters += enters.length;
          for (let i = 0; i < enters.length; i++) {
            const key = obId + ':' + enters[i];
            const lt = flickerLastLeave.get(key);
            if (lt !== undefined) {
              if (t - lt <= 1) flicker++;
              flickerLastLeave.delete(key);
            }
          }
        }

        const vcount = cur.size;
        visibleSum += vcount; visibleSamples++;
        if (vcount > maxVisible) maxVisible = vcount;
        if (vcount < minVisible) minVisible = vcount;

        if (snapsIndex.has(t)) {
          const arr = [];
          cur.forEach(id => arr.push(id));
          arr.sort(ascId);
          log.snap[t] = arr;
        }

        // Record this tick's visible set in the replay ledger: apply the
        // emitted stream from the empty set, then compare per tick.
        if (auditStream) {
          const rset = replay.get(obId);
          for (let i = 0; i < leaves.length; i++) rset.delete(leaves[i]);
          for (let i = 0; i < enters.length; i++) rset.add(enters[i]);
          verifyChecks++;
          if (rset.size !== vcount) {
            verifyMismatches++;
          } else {
            let bad = false;
            cur.forEach(id => { if (!rset.has(id)) { bad = true; } });
            if (bad) verifyMismatches++;
          }
        }

        // rotate: this tick's set becomes the next tick's previous set
        prevSet.clear();
        st.cur = cur;
        st.next = prevSet;
      }
      dirtyObs.clear();
    }

    // (the replay audit above already covers the event stream; nothing else
    // to do here)
    const elapsed = nowMs() - t0;
    if (minVisible === Infinity) minVisible = 0;

    // Build observer records. Iterate over ever-created observers (including
    // ones despawned mid-run) so their partial logs survive.
    const obsRecords = [];
    const seenObs = new Set();
    // logs map holds every observer that existed at any resolution, but a
    // spawned-then-despawned observer never resolves a tick; still expose id.
    const allObsIds = new Set();
    for (const src of rawInput.initial_entities) {
      if (src.is_observer) allObsIds.add(src.id);
    }
    for (let t = 0; t < T; t++) {
      const events = rawInput.ticks[t].events;
      for (const ev of events) {
        if (ev.op === 'spawn' && ev.is_observer) allObsIds.add(ev.id);
      }
    }
    for (const id of allObsIds) {
      const log = logs.get(id);
      if (!log) continue;
      const perTick = [];
      for (let t = 0; t < T; t++) {
        const L = log.L[t], E = log.E[t];
        if (L || E) perTick.push({ t, leave: L || [], enter: E || [] });
      }
      obsRecords.push({
        id,
        events: perTick,
        visible_snapshot: log.snap,
      });
    }

    const summary = {
      map_size: mapSize,
      tick_count: T,
      entities_initial: rawInput.initial_entities.length,
      observers: observers.length,
      observers_ever: allObsIds.size,
      total_leaves: totalLeaves,
      total_enters: totalEnters,
      total_events: totalLeaves + totalEnters,
      avg_visible_per_observer_tick: visibleSamples ? +(visibleSum / visibleSamples).toFixed(2) : 0,
      max_visible: maxVisible,
      min_visible: minVisible,
      flicker_reentries: flicker,
      forced_visible_total: forcedTotal,
      verify_event_stream: auditStream ? (verifyMismatches === 0 ? 'pass' : 'fail') : 'skipped',
      verify_checks: verifyChecks,
      verify_mismatches: verifyMismatches,
      compute_ms: +elapsed.toFixed(1),
    };

    return {
      params,
      map_size: mapSize,
      tick_count: T,
      summary,
      observers: obsRecords,
      _internal: {
        entities, observers, grid, teams, logs, leaveReasons, params,
      },
      explain(observerId, tick) {
        const key = tick + ':' + observerId;
        const rmap = leaveReasons.get(key);
        if (!rmap) return null;
        const out = {};
        rmap.forEach((v, k) => { out[k] = v; });
        return out;
      },
      snapshotAt(observerId, tick) {
        const log = logs.get(observerId);
        return log && log.snap[tick] ? log.snap[tick].slice() : null;
      },
    };
  }

  function better(effA, d2A, idA, effB, d2B, idB) {
    if (effA !== effB) return effA > effB;
    if (d2A !== d2B) return d2A < d2B;
    return idA < idB;
  }
  const ascId = (a, b) => a - b;

  function nowMs() {
    if (typeof performance !== 'undefined' && performance.now) return performance.now();
    return Date.now();
  }

  // Build a compact export object from a run result.
  function exportResult(result, opts) {
    opts = opts || {};
    const observers = result.observers.map(o => ({
      id: o.id,
      events: o.events,
      visible_snapshot: o.visible_snapshot,
    }));
    return {
      params: result.params,
      map_size: result.map_size,
      tick_count: result.tick_count,
      summary: result.summary,
      observers,
      generated_by: 'aoi-hysteresis-bench',
      version: 1,
    };
  }

  const AOICore = {
    validateInput,
    run,
    exportResult,
    AoiError,
    limits: { MAX_MAP, MAX_ENTITIES, MAX_OBSERVERS, MAX_TICKS },
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = AOICore;
  root.AOICore = AOICore;
})(typeof window !== 'undefined' ? window : globalThis);
