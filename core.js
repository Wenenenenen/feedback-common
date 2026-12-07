/* ============================================================
   图块重编核对台 — 纯逻辑核心（无 DOM 依赖，可在 Node 中测试）
   解析校验 / 索引 / 命中 / 闭包 / 多源字典序 BFS 冲突链
   ============================================================ */
"use strict";
(function (global) {
  const MAX_ITEMS = 300000;
  const CELL_PROBE_BUDGET = 4_000_000;

  const isInt = Number.isInteger;
  function fail(msg){ throw new Error(msg); }

  /* ---------------- 解析与校验 ---------------- */
  function parseData(raw, name){
    let d;
    try{ d = JSON.parse(raw); }
    catch(e){ fail("JSON 解析失败：" + e.message); }
    if(!d || typeof d !== "object") fail("根节点必须是对象。");
    const tiles = d.tiles, refs = d.refs ?? [], marks = d.marks ?? [], locks = d.locks ?? [];
    if(!Array.isArray(tiles)) fail("缺少 tiles 数组。");
    if(!Array.isArray(refs)) fail("refs 必须是数组。");
    if(!Array.isArray(marks)) fail("marks 必须是数组。");
    if(!Array.isArray(locks)) fail("locks 必须是数组。");
    const total = tiles.length + refs.length + marks.length + locks.length;
    if(total > MAX_ITEMS) fail(`合计 ${total} 项，超过上限 ${MAX_ITEMS}（tiles+refs+marks+locks）。`);

    const tArr = [];
    const posSeen = new Set();
    const idSeen = new Set();
    for(let i=0;i<tiles.length;i++){
      const t = tiles[i];
      if(!Array.isArray(t) || t.length < 4) fail(`tiles[${i}] 至少需要 [id,帧,横格,纵格]。`);
      const [id,f,x,y,gRaw] = t;
      if(!isInt(id) || id < 0) fail(`tiles[${i}] 的 id 必须为非负整数。`);
      if(!isInt(f) || f < 0 || !isInt(x) || x < 0 || !isInt(y) || y < 0)
        fail(`tiles[${i}] 的帧/横格/纵格必须为非负整数。`);
      if(idSeen.has(id)) fail(`图块 id ${id} 重复。`);
      idSeen.add(id);
      const posKey = f + ":" + x + "," + y;
      if(posSeen.has(posKey)) fail(`图块位置不唯一：帧${f} 格(${x},${y}) 被重复占用。`);
      posSeen.add(posKey);
      const g = (gRaw === undefined || gRaw === null || gRaw === "") ? "" : String(gRaw);
      tArr.push({id,f,x,y,g});
    }
    if(tArr.length === 0) fail("tiles 为空，无可核对图块。");

    const idIndex = new Map();
    tArr.forEach((t,i)=>idIndex.set(t.id,i));

    const refOut = tArr.map(()=>[]);
    const refPairs = new Map();
    for(let i=0;i<refs.length;i++){
      const r = refs[i];
      if(!Array.isArray(r) || r.length !== 2) fail(`refs[${i}] 必须是 [被引用编号,引用方编号]。`);
      const [a,b] = r;
      if(!isInt(a) || !isInt(b)) fail(`refs[${i}] 的编号必须是整数。`);
      if(!idIndex.has(a)) fail(`refs[${i}] 引用了不存在的图块 ${a}。`);
      if(!idIndex.has(b)) fail(`refs[${i}] 引用了不存在的图块 ${b}。`);
      const ia = idIndex.get(a), ib = idIndex.get(b);
      if(!(ia < ib)) fail(`refs[${i}] 方向错误：引用必须沿 tiles 列表前进（被引用方下标 ${ia} 应小于引用方 ${ib}）。`);
      refOut[ia].push(ib);
      refPairs.set(ia + "->" + ib, true);
    }

    const mArr = [];
    for(let i=0;i<marks.length;i++){
      const m = marks[i];
      if(!Array.isArray(m) || m.length !== 6) fail(`marks[${i}] 必须是 6 个数 [起帧,止帧,x0,y0,x1,y1]。`);
      const [f0,f1,x0,y0,x1,y1] = m;
      [f0,f1,x0,y0,x1,y1].forEach((v,k)=>{ if(!isInt(v)) fail(`marks[${i}] 第${k+1}个数必须是整数。`); });
      if(f1<=f0 || x1<=x0 || y1<=y0) fail(`marks[${i}] 半开区间必须满足 止>起（帧与两轴均左闭右开）。`);
      if(f0<0||x0<0||y0<0) fail(`marks[${i}] 起点不能为负。`);
      mArr.push({f0,f1,x0,y0,x1,y1,imported:true});
    }

    const lockSet = new Set();
    for(let i=0;i<locks.length;i++){
      const id = locks[i];
      if(!isInt(id)) fail(`locks[${i}] 必须是整数图块编号。`);
      if(!idIndex.has(id)) fail(`locks[${i}] 锁定了不存在的图块 ${id}。`);
      if(lockSet.has(id)) fail(`locks 中图块 ${id} 重复。`);
      lockSet.add(id);
    }

    return {tiles:tArr, refOut, refPairs, marks:mArr, importedLocks:lockSet, name:name||""};
  }

  /* ---------------- 引擎 ---------------- */
  function createEngine(parsed){
    const E = {
      MAX_ITEMS,
      name: parsed.name,
      tiles: parsed.tiles,
      n: parsed.tiles.length,
      idIndex: new Map(),
      refOut: parsed.refOut,
      refPairs: parsed.refPairs,
      groups: new Map(),
      frames: [],
      frameTiles: new Map(),
      frameGrid: new Map(),
      marks: parsed.marks,
      locks: new Set(),
      importedLocks: parsed.importedLocks,
      hit: new Set(),
      reenc: new Set(),
      conflict: new Set(),
      chains: new Map(),
    };
    E.tiles.forEach((t,i)=>E.idIndex.set(t.id,i));

    const frameSeen = new Set();
    for(let i=0;i<E.n;i++){
      const t = E.tiles[i];
      if(t.g){
        if(!E.groups.has(t.g)) E.groups.set(t.g, []);
        E.groups.get(t.g).push(i);
      }
      if(!frameSeen.has(t.f)){ frameSeen.add(t.f); E.frames.push(t.f); }
      if(!E.frameTiles.has(t.f)) E.frameTiles.set(t.f, []);
      E.frameTiles.get(t.f).push(i);
    }
    E.frames.sort((a,b)=>a-b);
    for(const f of E.frames){
      const idxs = E.frameTiles.get(f);
      let w=0,h=0; const key = new Map();
      for(const i of idxs){
        const t = E.tiles[i];
        if(t.x>=w)w=t.x+1; if(t.y>=h)h=t.y+1;
        key.set(t.x + "," + t.y, i);
      }
      const cells = w*h;
      const dense = cells <= idxs.length * 6 && cells <= 2_000_000;
      E.frameGrid.set(f, {key,w,h,dense,cells});
    }
    for(const arr of E.refOut) arr.sort((a,b)=>E.tiles[a].id - E.tiles[b].id);
    for(const arr of E.groups.values()) arr.sort((a,b)=>E.tiles[a].id - E.tiles[b].id);

    // 连边：同组（无向）+ 正向引用（被引用 -> 引用方）。无反向引用边。
    function neighbors(i, out){
      const t = E.tiles[i];
      if(t.g){ for(const j of E.groups.get(t.g)) if(j!==i) out.push(j); }
      for(const j of E.refOut[i]) out.push(j);
      return out;
    }
    E.neighbors = neighbors;

    /* 命中：半开补画框 ∩ 图块格位（原地更新，保持外部引用有效） */
    function recomputeHits(){
      const hit = E.hit;
      hit.clear();
      if(E.marks.length === 0) return;
      let probeCost = 0;
      for(const m of E.marks){
        for(let f=m.f0; f<m.f1; f++){
          const g = E.frameGrid.get(f);
          if(g) probeCost += g.dense ? g.cells : (m.x1-m.x0)*(m.y1-m.y0);
        }
      }
      if(probeCost <= CELL_PROBE_BUDGET){
        for(const m of E.marks){
          for(let f=m.f0; f<m.f1; f++){
            const grid = E.frameGrid.get(f);
            if(!grid) continue;
            for(let x=m.x0;x<m.x1;x++) for(let y=m.y0;y<m.y1;y++){
              const i = grid.key.get(x+","+y);
              if(i !== undefined) hit.add(i);
            }
          }
        }
      }else{
        for(let i=0;i<E.n;i++){
          const t = E.tiles[i];
          for(const m of E.marks){
            if(t.f>=m.f0 && t.f<m.f1 && t.x>=m.x0 && t.x<m.x1 && t.y>=m.y0 && t.y<m.y1){
              hit.add(i); break;
            }
          }
        }
      }
    }

    /* 闭包：命中点 + 同组 + 正向引用反复直至齐全（原地更新） */
    function recomputeClosure(){
      const reenc = E.reenc;
      reenc.clear();
      const q = [];
      const nb = [];
      for(const s of E.hit) if(!reenc.has(s)){ reenc.add(s); q.push(s); }
      let head = 0;
      while(head < q.length){
        const i = q[head++];
        nb.length = 0;
        neighbors(i, nb);
        nb.sort((a,b)=>E.tiles[a].id - E.tiles[b].id);
        let prev = -1;
        for(const j of nb){
          if(j===prev) continue;
          prev = j;
          if(!reenc.has(j)){ reenc.add(j); q.push(j); }
        }
      }
    }

    /* 多源 BFS：源=全部命中点（id 有序），邻接按 id 字典序展开 →
       每个节点得到编号序列字典序最小的最短路径（集合原地更新） */
    function recomputeConflicts(){
      E.conflict.clear();
      E.chains.clear();
      const allLocks = new Set([...E.importedLocks, ...E.locks]);
      if(allLocks.size === 0 || E.hit.size === 0) return;

      const dist = new Int32Array(E.n).fill(-1);
      const pred = new Int32Array(E.n).fill(-1);
      const q = [];
      const seeds = [...E.hit].sort((a,b)=>E.tiles[a].id - E.tiles[b].id);
      for(const s of seeds){ dist[s]=0; q.push(s); }
      const nb = [];
      let head = 0;
      while(head < q.length){
        const i = q[head++];
        nb.length = 0;
        neighbors(i, nb);
        nb.sort((a,b)=>E.tiles[a].id - E.tiles[b].id);
        let prev = -1;
        for(const j of nb){
          if(j===prev) continue;
          prev = j;
          if(dist[j] === -1){
            dist[j] = dist[i] + 1;
            pred[j] = i;
            q.push(j);
          }
        }
      }
      for(const id of allLocks){
        const i = E.idIndex.get(id);
        if(dist[i] !== -1){
          E.conflict.add(id);
          const chain = [];
          let cur = i;
          while(cur !== -1){ chain.push(cur); cur = pred[cur]; }
          chain.reverse();
          E.chains.set(id, chain);
        }
      }
    }

    E.recompute = function(){
      recomputeHits();
      recomputeClosure();
      recomputeConflicts();
      return E;
    };

    E.edgeLabel = function(a, b){
      if(E.refPairs.has(a + "->" + b)) return {kind:"ref", text:"正向引用"};
      const ta = E.tiles[a], tb = E.tiles[b];
      if(ta.g && ta.g === tb.g) return {kind:"group", text:"同组 " + ta.g};
      return {kind:"?", text:"关联"};
    };

    return E;
  }

  global.TRCore = {parseData, createEngine, MAX_ITEMS};
})(typeof globalThis !== "undefined" ? globalThis : this);
