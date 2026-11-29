/*
 * 蓝图换版等价求解器（纯 JS，不使用现成图同构库）。
 * 浏览器与 Node 通用：浏览器挂到 window.BlueprintSolver，Node 用 module.exports。
 *
 * 等价规则（见 samples/blueprint-equivalence.json 的 rules）：
 *  - 同类设备才可配；命名外接设备须同名，未命名只配未命名。
 *  - 固定端口（无 group）只能对同名端口；同类型、同方向、同组内可任意双射。
 *  - 边保留方向、频道、重数；允许自环与平行线。
 *  - 设备编号、画布坐标、线的文件顺序不参与等价判定。
 * 多解取规范最小：先按甲方设备编号升序使乙方编号序列最小，
 * 再按（甲方设备编号, 甲方端口名 Unicode 码点序）使乙方端口名序列最小。
 */
(function (global) {
  'use strict';

  var MAX_DEVICES = 80;
  var MAX_EDGES = 320;
  var STEP_LIMIT = 2000000;      // 搜索步数安全阀
  var TIME_LIMIT_MS = 10000;     // 搜索时间安全阀

  /* 按 Unicode 码点比较字符串（JS 默认 sort 按 UTF-16 码元， astral 字符会错） */
  function cmpCodePoints(a, b) {
    var aa = Array.from(String(a)), bb = Array.from(String(b));
    var n = Math.min(aa.length, bb.length);
    for (var i = 0; i < n; i++) {
      var ca = aa[i].codePointAt(0), cb = bb[i].codePointAt(0);
      if (ca !== cb) return ca - cb;
    }
    return aa.length - bb.length;
  }

  function now() {
    return (typeof performance !== 'undefined' && performance.now)
      ? performance.now() : Date.now();
  }

  /* ---------- 型录 ---------- */
  function buildTypes(types) {
    if (!types || typeof types !== 'object') throw new Error('缺少 types 型录');
    var out = {};
    for (var tname in types) {
      if (!Object.prototype.hasOwnProperty.call(types, tname)) continue;
      var ports = types[tname];
      if (!Array.isArray(ports) || ports.length === 0) {
        throw new Error('类型 ' + tname + ' 端口列表为空或非法');
      }
      var info = {
        name: tname, ports: [], dir: {}, group: {},
        fixed: [], classes: {}, classOf: {}
      };
      var seen = {};
      for (var i = 0; i < ports.length; i++) {
        var p = ports[i];
        if (!p || typeof p.name !== 'string') throw new Error('类型 ' + tname + ' 存在非法端口');
        if (seen[p.name]) throw new Error('类型 ' + tname + ' 端口名重复: ' + p.name);
        seen[p.name] = true;
        if (p.dir !== 'in' && p.dir !== 'out') {
          throw new Error('类型 ' + tname + ' 端口 ' + p.name + ' 方向非法（须 in/out）');
        }
        var grp = (p.group === undefined || p.group === null || p.group === '') ? null : String(p.group);
        info.ports.push(p.name);
        info.dir[p.name] = p.dir;
        info.group[p.name] = grp;
        if (grp === null) {
          info.fixed.push(p.name);
        } else {
          var key = p.dir + '|' + grp;
          info.classOf[p.name] = key;
          if (!info.classes[key]) info.classes[key] = [];
          info.classes[key].push(p.name);
        }
      }
      info.ports.sort(cmpCodePoints);
      info.fixed.sort(cmpCodePoints);
      for (var k in info.classes) info.classes[k].sort(cmpCodePoints);
      out[tname] = info;
    }
    return out;
  }

  /* 端口粗标签：固定孔保留名字，组孔只保留 方向+组（映射不变量） */
  function coarsePort(tinfo, port) {
    var g = tinfo.group[port];
    return g === null ? 'F|' + port : 'G|' + tinfo.dir[port] + '|' + g;
  }

  /* ---------- 单侧图规范化与校验 ---------- */
  function buildSide(g, typeInfo, label) {
    if (!g || !Array.isArray(g.devices) || !Array.isArray(g.edges)) {
      throw new Error(label + ' 缺少 devices/edges 数组');
    }
    if (g.devices.length > MAX_DEVICES) throw new Error(label + ' 设备数超过上限 ' + MAX_DEVICES);
    if (g.edges.length > MAX_EDGES) throw new Error(label + ' 线数超过上限 ' + MAX_EDGES);
    var devices = new Map();
    var externals = new Map();
    for (var i = 0; i < g.devices.length; i++) {
      var d = g.devices[i];
      if (!Number.isInteger(d.id)) throw new Error(label + ' 设备编号须为整数: ' + JSON.stringify(d.id));
      if (devices.has(d.id)) throw new Error(label + ' 设备编号重复: ' + d.id);
      var tinfo = typeInfo[d.type];
      if (!tinfo) throw new Error(label + ' 设备 ' + d.id + ' 类型未知: ' + d.type);
      var ext = null;
      if (d.external !== undefined && d.external !== null && d.external !== '') {
        ext = String(d.external);
        if (externals.has(ext)) throw new Error(label + ' 外接名重复: ' + ext);
        externals.set(ext, d.id);
      }
      devices.set(d.id, {
        id: d.id, type: d.type, external: ext,
        xy: (Array.isArray(d.xy) && d.xy.length === 2) ? [Number(d.xy[0]), Number(d.xy[1])] : null
      });
    }
    var edges = [];
    for (var j = 0; j < g.edges.length; j++) {
      var e = g.edges[j];
      if (!Array.isArray(e) || e.length !== 5) throw new Error(label + ' 第 ' + j + ' 条线格式非法（须为 5 元数组）');
      var s = e[0], sp = String(e[1]), t = e[2], tp = String(e[3]), ch = String(e[4]);
      var ds = devices.get(s), dt = devices.get(t);
      if (!ds || !dt) throw new Error(label + ' 第 ' + j + ' 条线引用了不存在的设备');
      var ts = typeInfo[ds.type], tt = typeInfo[dt.type];
      if (!(sp in ts.dir)) throw new Error(label + ' 第 ' + j + ' 条线源端口不存在: ' + sp);
      if (!(tp in tt.dir)) throw new Error(label + ' 第 ' + j + ' 条线目标端口不存在: ' + tp);
      if (ts.dir[sp] !== 'out') throw new Error(label + ' 第 ' + j + ' 条线源端口不是 out: ' + sp);
      if (tt.dir[tp] !== 'in') throw new Error(label + ' 第 ' + j + ' 条线目标端口不是 in: ' + tp);
      edges.push({ s: s, sp: sp, t: t, tp: tp, ch: ch });
    }
    /* 邻接表：每台设备 -> [{dir, other, myPort, otherPort, ch}]，自环产生两条 */
    var adj = new Map();
    devices.forEach(function (_, id) { adj.set(id, []); });
    edges.forEach(function (e) {
      adj.get(e.s).push({ dir: 'out', other: e.t, myPort: e.sp, otherPort: e.tp, ch: e.ch });
      adj.get(e.t).push({ dir: 'in', other: e.s, myPort: e.tp, otherPort: e.sp, ch: e.ch });
    });
    var ids = Array.from(devices.keys()).sort(function (a, b) { return a - b; });
    return { devices: devices, edges: edges, adj: adj, ids: ids };
  }

  /* ---------- WL 颜色精炼（双侧联合，颜色号可跨图比较） ---------- */
  function wlRefine(L, R, typeInfo) {
    function sig0(side, id) {
      var d = side.devices.get(id);
      return d.type + '|' + (d.external === null ? 'U' : 'E|' + d.external);
    }
    function assignColors(sigs) {
      var uniq = {};
      sigs.forEach(function (s) { uniq[s] = true; });
      var sorted = Object.keys(uniq).sort();
      var table = new Map();
      sorted.forEach(function (s, i) { table.set(s, i); });
      var colors = new Map();
      sigs.forEach(function (s, k) { colors.set(k, table.get(s)); });
      return { colors: colors, count: sorted.length };
    }
    var sigs = new Map();
    L.ids.forEach(function (id) { sigs.set('L' + id, sig0(L, id)); });
    R.ids.forEach(function (id) { sigs.set('R' + id, sig0(R, id)); });
    var cur = assignColors(sigs);
    var maxIter = L.ids.length + R.ids.length + 2;
    var prevCount = -1;
    for (var it = 0; it < maxIter; it++) {
      if (cur.count === prevCount) break; // 划分稳定
      prevCount = cur.count;
      var ns = new Map();
      L.ids.forEach(function (id) { ns.set('L' + id, featSig(L, id, cur.colors, 'L', typeInfo)); });
      R.ids.forEach(function (id) { ns.set('R' + id, featSig(R, id, cur.colors, 'R', typeInfo)); });
      cur = assignColors(ns);
    }
    var lc = L.ids.map(function (id) { return cur.colors.get('L' + id); }).sort(function (a, b) { return a - b; });
    var rc = R.ids.map(function (id) { return cur.colors.get('R' + id); }).sort(function (a, b) { return a - b; });
    var ok = lc.length === rc.length;
    if (ok) for (var i = 0; i < lc.length; i++) if (lc[i] !== rc[i]) { ok = false; break; }
    return {
      ok: ok,
      colorL: function (id) { return cur.colors.get('L' + id); },
      colorR: function (id) { return cur.colors.get('R' + id); }
    };

    function featSig(side, id, colors, prefix, tInfo) {
      var d = side.devices.get(id);
      var tinfo = tInfo[d.type];
      var parts = side.adj.get(id).map(function (a) {
        var nbTinfo = tInfo[side.devices.get(a.other).type];
        return a.dir + '|' + a.ch + '|' + coarsePort(tinfo, a.myPort) + '|' +
          coarsePort(nbTinfo, a.otherPort) + '|' + colors.get(prefix + a.other);
      });
      parts.sort();
      return colors.get(prefix + id) + '#' + parts.join(';');
    }
  }

  /* ---------- 主求解 ---------- */
  function solveEquivalence(input) {
    try {
      return solveInner(input);
    } catch (e) {
      return { status: 'error', message: e && e.message ? e.message : String(e) };
    }
  }

  function solveInner(input) {
    var t0 = now();
    var typeInfo = buildTypes(input.types);
    var L = buildSide(input.left, typeInfo, '甲方');
    var R = buildSide(input.right, typeInfo, '乙方');

    function noSol(reason) {
      return { status: 'none', reason: reason, stats: { ms: now() - t0 } };
    }

    if (L.ids.length !== R.ids.length) return noSol('设备数量不同（' + L.ids.length + ' vs ' + R.ids.length + '）');
    if (L.edges.length !== R.edges.length) return noSol('线数量不同（' + L.edges.length + ' vs ' + R.edges.length + '）');

    /* 锁定校验 */
    var lockL = new Map(), lockR = new Map();
    var locks = input.locks || [];
    for (var li = 0; li < locks.length; li++) {
      var lk = locks[li];
      var dl = L.devices.get(lk.left), dr = R.devices.get(lk.right);
      if (!dl) throw new Error('锁定引用了甲方不存在的设备: ' + lk.left);
      if (!dr) throw new Error('锁定引用了乙方不存在的设备: ' + lk.right);
      if (dl.type !== dr.type) throw new Error('锁定类型不符: 甲方 ' + lk.left + '(' + dl.type + ') 与乙方 ' + lk.right + '(' + dr.type + ')');
      if ((dl.external === null) !== (dr.external === null) ||
          (dl.external !== null && dl.external !== dr.external)) {
        throw new Error('锁定外接名不符: 甲方 ' + lk.left + ' 与乙方 ' + lk.right);
      }
      if (lockL.has(lk.left) || lockR.has(lk.right)) throw new Error('锁定冲突：一台设备被锁定多次');
      lockL.set(lk.left, lk.right);
      lockR.set(lk.right, lk.left);
    }

    var wl = wlRefine(L, R, typeInfo);
    if (!wl.ok) return noSol('结构特征不一致（颜色精炼后两侧设备分布不同）');

    /* 候选集：同 WL 颜色（蕴含同类型、外接名规则），再套锁定 */
    var cand = new Map();
    for (var ui = 0; ui < L.ids.length; ui++) {
      var u = L.ids[ui];
      var cu = wl.colorL(u);
      var list = R.ids.filter(function (v) { return wl.colorR(v) === cu; });
      if (lockL.has(u)) {
        list = list.filter(function (v) { return v === lockL.get(u); });
        if (list.length === 0) return noSol('锁定的乙方设备 ' + lockL.get(u) + ' 与甲方 ' + u + ' 结构特征不符');
      } else {
        list = list.filter(function (v) { return !lockR.has(v); });
      }
      cand.set(u, list);
    }

    var assign = new Map();   // 甲方 id -> 乙方 id
    var rassign = new Map();  // 乙方 id -> 甲方 id
    var order = L.ids;        // 甲方编号升序 => 首解即设备序列规范最小
    var steps = 0;
    var result = null;

    /* u->v 的逐类端口签名一致性（仅看已分配邻居，自环视为已分配） */
    function classCheck(u, v) {
      var tinfo = typeInfo[L.devices.get(u).type];
      function sigOf(side, id, port, isL) {
        var list = [];
        var adjs = side.adj.get(id);
        for (var i = 0; i < adjs.length; i++) {
          var a = adjs[i];
          if (a.myPort !== port) continue;
          var mapped;
          if (isL) {
            mapped = (a.other === u) ? v : assign.get(a.other);
          } else {
            mapped = (a.other === v) ? u : rassign.get(a.other);
          }
          if (mapped === undefined) continue;
          var nbTinfo = typeInfo[side.devices.get(a.other).type];
          list.push(a.dir + '|' + a.ch + '|' + coarsePort(nbTinfo, a.otherPort) + '|' +
            (isL ? wl.colorL(a.other) : wl.colorR(a.other)));
        }
        list.sort();
        return list.join(';');
      }
      for (var cls in tinfo.classes) {
        var ports = tinfo.classes[cls];
        var ls = ports.map(function (p) { return sigOf(L, u, p, true); }).sort();
        var rs = ports.map(function (p) { return sigOf(R, v, p, false); }).sort();
        if (ls.join('\n') !== rs.join('\n')) return false;
      }
      return true;
    }

    function dfs(i) {
      if (result) return;
      if (++steps > STEP_LIMIT) throw new Error('搜索超出步数预算，无法在限制内判定');
      if ((steps & 2047) === 0 && now() - t0 > TIME_LIMIT_MS) {
        throw new Error('搜索超出时间预算（' + (TIME_LIMIT_MS / 1000) + 's），无法在限制内判定');
      }
      if (i === order.length) {
        var portMap = solvePorts();
        if (portMap) {
          result = { deviceMap: new Map(assign), portMap: portMap };
        }
        return;
      }
      var u = order[i];
      var list = cand.get(u);
      for (var k = 0; k < list.length; k++) {
        var v = list[k];
        if (rassign.has(v)) continue;
        if (!classCheck(u, v)) continue;
        assign.set(u, v); rassign.set(v, u);
        dfs(i + 1);
        assign.delete(u); rassign.delete(v);
        if (result) return;
      }
    }

    /* 设备映射已定，求规范最小端口映射；失败返回 null */
    function solvePorts() {
      /* 右图自环边多重集：v -> ['sp\t tp\tch', ...] */
      var rSelf = new Map();
      R.edges.forEach(function (e) {
        if (e.s !== e.t) return;
        var k = e.s;
        if (!rSelf.has(k)) rSelf.set(k, []);
        rSelf.get(k).push(e.sp + '\t' + e.tp + '\t' + e.ch);
      });
      rSelf.forEach(function (arr) { arr.sort(); });

      var portAssign = new Map(); // 甲方 id -> Map(左端口 -> 右端口)，含固定孔恒等映射

      /* 端口 p 的精确签名：通向"端口已分配"邻居（不含自环）的边，
         以 方向|频道|已映射邻居设备|已映射对端端口 表示，左右两侧可比 */
      function exactSig(side, devId, port, isL) {
        var list = [];
        var adjs = side.adj.get(devId);
        for (var i = 0; i < adjs.length; i++) {
          var a = adjs[i];
          if (a.myPort !== port) continue;
          if (a.other === devId) continue; // 自环，设备完成时统一校验
          var nbMappedDevice, nbMappedPort;
          if (isL) {
            if (!portAssign.has(a.other)) continue;
            nbMappedDevice = assign.get(a.other);
            nbMappedPort = portAssign.get(a.other).get(a.otherPort);
          } else {
            var nbLeft = rassign.get(a.other);
            if (nbLeft === undefined || !portAssign.has(nbLeft)) continue;
            nbMappedDevice = a.other;
            nbMappedPort = portAssign.get(nbLeft).get(a.otherPort);
          }
          list.push(a.dir + '|' + a.ch + '|' + nbMappedDevice + '|' + nbMappedPort);
        }
        list.sort();
        return list.join(';');
      }

      function selfCheck(u, v, pa) {
        var arr = [];
        L.edges.forEach(function (e) {
          if (e.s !== u || e.t !== u) return;
          arr.push(pa.get(e.sp) + '\t' + pa.get(e.tp) + '\t' + e.ch);
        });
        arr.sort();
        var rarr = rSelf.get(v) || [];
        if (arr.length !== rarr.length) return false;
        for (var i = 0; i < arr.length; i++) if (arr[i] !== rarr[i]) return false;
        return true;
      }

      function recDevice(di) {
        if (di === order.length) return true;
        var u = order[di];
        var v = assign.get(u);
        var tinfo = typeInfo[L.devices.get(u).type];
        var pa = new Map();
        tinfo.fixed.forEach(function (p) { pa.set(p, p); });
        var gports = tinfo.ports.filter(function (p) { return tinfo.group[p] !== null; }); // 已按码点序
        var used = {};
        function enumPorts(j) {
          if (j === gports.length) {
            if (!selfCheck(u, v, pa)) return false;
            portAssign.set(u, pa);
            if (recDevice(di + 1)) return true;
            portAssign.delete(u);
            return false;
          }
          var p = gports[j];
          var cls = tinfo.classOf[p];
          var sigL = exactSig(L, u, p, true);
          var pool = tinfo.classes[cls];
          for (var k = 0; k < pool.length; k++) {
            var r = pool[k];
            if (used[r]) continue;
            if (exactSig(R, v, r, false) !== sigL) continue;
            pa.set(p, r); used[r] = true;
            if (enumPorts(j + 1)) return true;
            pa.delete(p); used[r] = false;
          }
          return false;
        }
        return enumPorts(0);
      }

      return recDevice(0) ? portAssign : null;
    }

    dfs(0);

    if (!result) return noSol(locks.length ? '在当前锁定下无解（锁定可能有误，或两图不等价）' : '两图不等价：不存在满足全部规则的设备与端口一一对应');

    /* 整理输出 */
    var devicePairs = order.map(function (u) { return { left: u, right: result.deviceMap.get(u) }; });
    var portPairs = [];
    order.forEach(function (u) {
      var v = result.deviceMap.get(u);
      var tinfo = typeInfo[L.devices.get(u).type];
      var pa = result.portMap.get(u);
      tinfo.ports.forEach(function (p) {
        portPairs.push({ leftDevice: u, leftPort: p, rightDevice: v, rightPort: pa.get(p) });
      });
    });
    return {
      status: 'equivalent',
      deviceMap: devicePairs,
      portMap: portPairs,
      stats: { ms: now() - t0, steps: steps }
    };
  }

  /* ---------- 对应表重查：验证一份导出的映射是否确实成立 ---------- */
  function verifyMapping(input) {
    try {
      var typeInfo = buildTypes(input.types);
      var L = buildSide(input.left, typeInfo, '甲方');
      var R = buildSide(input.right, typeInfo, '乙方');
      var devMap = new Map(), rDevMap = new Map();
      (input.deviceMap || []).forEach(function (pr) {
        var dl = L.devices.get(pr.left), dr = R.devices.get(pr.right);
        if (!dl) throw new Error('对应表引用了甲方不存在的设备: ' + pr.left);
        if (!dr) throw new Error('对应表引用了乙方不存在的设备: ' + pr.right);
        if (devMap.has(pr.left)) throw new Error('甲方设备 ' + pr.left + ' 被映射多次');
        if (rDevMap.has(pr.right)) throw new Error('乙方设备 ' + pr.right + ' 被映射多次');
        if (dl.type !== dr.type) throw new Error('设备 ' + pr.left + ' 与 ' + pr.right + ' 类型不同');
        if ((dl.external === null) !== (dr.external === null) ||
            (dl.external !== null && dl.external !== dr.external)) {
          throw new Error('设备 ' + pr.left + ' 与 ' + pr.right + ' 外接名规则不符');
        }
        devMap.set(pr.left, pr.right); rDevMap.set(pr.right, pr.left);
      });
      if (devMap.size !== L.ids.length || rDevMap.size !== R.ids.length) {
        throw new Error('设备映射不是一一对应（数量不符）');
      }
      /* 端口映射 */
      var portMap = new Map(); // u -> Map
      (input.portMap || []).forEach(function (pp) {
        var u = pp.leftDevice, v = devMap.get(u);
        if (v === undefined) throw new Error('端口行引用了未映射的甲方设备: ' + u);
        if (pp.rightDevice !== v) throw new Error('端口行右端设备与设备映射不一致: 甲方 ' + u);
        var tinfo = typeInfo[L.devices.get(u).type];
        if (!(pp.leftPort in tinfo.dir)) throw new Error('甲方设备 ' + u + ' 无端口 ' + pp.leftPort);
        if (!(pp.rightPort in tinfo.dir)) throw new Error('乙方设备 ' + v + ' 无端口 ' + pp.rightPort);
        var g = tinfo.group[pp.leftPort];
        if (g === null) {
          if (pp.rightPort !== pp.leftPort) throw new Error('固定端口必须同名: 甲方 ' + u + '.' + pp.leftPort);
        } else if (tinfo.classOf[pp.rightPort] !== tinfo.classOf[pp.leftPort]) {
          throw new Error('端口 ' + pp.leftPort + ' 与 ' + pp.rightPort + ' 不在同一可换组');
        }
        if (!portMap.has(u)) portMap.set(u, new Map());
        var m = portMap.get(u);
        if (m.has(pp.leftPort)) throw new Error('端口被映射多次: 甲方 ' + u + '.' + pp.leftPort);
        m.set(pp.leftPort, pp.rightPort);
      });
      portMap.forEach(function (m, u) {
        var tinfo = typeInfo[L.devices.get(u).type];
        if (m.size !== tinfo.ports.length) throw new Error('甲方设备 ' + u + ' 端口映射不完整');
        var seen = {};
        m.forEach(function (rp) {
          if (seen[rp]) throw new Error('甲方设备 ' + u + ' 两个端口映射到同一右端口 ' + rp);
          seen[rp] = true;
        });
      });
      /* 边多重集 */
      var mapped = L.edges.map(function (e) {
        return devMap.get(e.s) + '|' + portMap.get(e.s).get(e.sp) + '|' +
               devMap.get(e.t) + '|' + portMap.get(e.t).get(e.tp) + '|' + e.ch;
      }).sort();
      var redges = R.edges.map(function (e) {
        return e.s + '|' + e.sp + '|' + e.t + '|' + e.tp + '|' + e.ch;
      }).sort();
      if (mapped.length !== redges.length) throw new Error('线数量不符');
      for (var i = 0; i < mapped.length; i++) {
        if (mapped[i] !== redges[i]) throw new Error('第 ' + i + ' 条映射后的线在乙方不存在（方向/频道/重数不符）');
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, message: e && e.message ? e.message : String(e) };
    }
  }

  var api = {
    solveEquivalence: solveEquivalence,
    verifyMapping: verifyMapping,
    cmpCodePoints: cmpCodePoints,
    MAX_DEVICES: MAX_DEVICES,
    MAX_EDGES: MAX_EDGES
  };
  global.BlueprintSolver = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
