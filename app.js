/* ============================================================
   图块重编核对台 — 交互与渲染层（算法见 core.js 的 TRCore）
   ============================================================ */
"use strict";

/* ---------------- 内置样本（与 samples/tile-reencode.json 同源） ---------------- */
const SAMPLE = {"约定":["tiles每项为[id,帧,横格,纵格,组号]，每个图块位置唯一，空组号为独立图块。","refs每对为[被引用编号,引用方编号]，原始引用方向沿tiles列表前进。","marks每项为[起帧,止帧,x0,y0,x1,y1]，帧和两轴均左闭右开。","locks列必须复制原码的图块编号。证据以某一命中标记的图块为首，经同组或正向引用连到冲突图块。"],"tiles":[[0,0,0,0,""],[1,1,0,0,"A"],[2,1,1,0,"A"],[3,2,1,0,""]],"refs":[[0,1],[2,3]],"marks":[[0,1,0,0,1,1]],"locks":[]};

const TABLE_CAP = 400; // 列表渲染上限，超出转聚合提示

/* ---------------- 全局状态（字段在载入后指向引擎结构） ---------------- */
const S = {
  engine:null, loaded:false, name:"",
  tiles:[], n:0, idIndex:new Map(), refOut:[], refPairs:new Map(),
  groups:new Map(), frames:[], frameTiles:new Map(), frameGrid:new Map(),
  marks:[], locks:new Set(), importedLocks:new Set(),
  hit:new Set(), reenc:new Set(), conflict:new Set(), chains:new Map(),
  curFrame:0, tool:"select", selected:null, frameTab:"reenc",
  drag:null, cell:46, pad:24,
};

const $ = id => document.getElementById(id);
/* 自由字符串（组号等）注入 innerHTML 前转义，数字 id 无需转义 */
function esc(s){
  return String(s).replace(/[&<>"']/g, c =>
    ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}

/* 同步引擎结果到 S（引擎原地更新这些集合，引用保持不变） */
function syncFromEngine(){
  const E = S.engine;
  S.tiles=E.tiles; S.n=E.n; S.idIndex=E.idIndex; S.refOut=E.refOut;
  S.refPairs=E.refPairs; S.groups=E.groups; S.frames=E.frames;
  S.frameTiles=E.frameTiles; S.frameGrid=E.frameGrid;
  S.marks=E.marks; S.locks=E.locks; S.importedLocks=E.importedLocks;
  S.hit=E.hit; S.reenc=E.reenc; S.conflict=E.conflict; S.chains=E.chains;
}
function recomputeAll(){ if(S.engine) S.engine.recompute(); }
function edgeLabel(a,b){ return S.engine.edgeLabel(a,b); }

/* ============================================================
   画布渲染
   ============================================================ */
const canvas = $("tileCanvas"), cctx = canvas.getContext("2d");
const mini = $("minimap"), mctx = mini.getContext("2d");
const scroll = $("canvasScroll");
const tooltip = $("tooltip");

function css(name){ return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }

function fitCanvas(){
  const grid = S.frameGrid.get(S.curFrame);
  if(!grid) return;
  const availW = Math.max(280, scroll.clientWidth - 24);
  const cellByW = Math.floor((availW - 48) / grid.w);
  const cellByH = Math.floor((window.innerHeight * 0.5) / grid.h);
  let cell = Math.max(14, Math.min(54, cellByW, cellByH || 54));
  if(grid.w > 60) cell = Math.max(10, cell);
  S.cell = cell; S.pad = 24;
  const dpr = window.devicePixelRatio || 1;
  const w = grid.w * cell + S.pad*2;
  const h = grid.h * cell + S.pad*2;
  canvas.style.width = w + "px";
  canvas.style.height = h + "px";
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  cctx.setTransform(dpr,0,0,dpr,0,0);
  drawCanvas();
}

function tileState(i){
  const t = S.tiles[i];
  const locked = S.importedLocks.has(t.id) || S.locks.has(t.id);
  return {
    locked,
    isConflict: S.conflict.has(t.id),
    isHit: S.hit.has(i),
    isReenc: S.reenc.has(i),
    selected: S.selected===i,
  };
}

function drawCanvas(){
  const grid = S.frameGrid.get(S.curFrame);
  if(!grid) return;
  const {cell,pad} = S;
  const W = grid.w*cell + pad*2, H = grid.h*cell + pad*2;
  cctx.clearRect(0,0,W,H);
  cctx.fillStyle = css("--bg-canvas");
  cctx.fillRect(0,0,W,H);

  // 补画框（琥珀虚线半开框）
  for(const m of S.marks){
    if(S.curFrame < m.f0 || S.curFrame >= m.f1) continue;
    const x0 = pad + m.x0*cell, y0 = pad + m.y0*cell;
    const w = (m.x1-m.x0)*cell, h = (m.y1-m.y0)*cell;
    cctx.save();
    cctx.globalAlpha = .55;
    cctx.fillStyle = css("--mark-soft");
    cctx.fillRect(x0,y0,w,h);
    cctx.globalAlpha = 1;
    cctx.strokeStyle = css("--mark-line");
    cctx.lineWidth = 1.6;
    cctx.setLineDash([6,4]);
    cctx.strokeRect(x0+.8,y0+.8,w-1.6,h-1.6);
    cctx.setLineDash([]);
    cctx.fillStyle = css("--mark-line");
    cctx.font = "600 10px " + css("--font-mono");
    cctx.fillText(`[${m.x0},${m.x1})×[${m.y0},${m.y1})`, x0+4, y0+12);
    cctx.restore();
  }

  // 图块
  for(const i of S.frameTiles.get(S.curFrame)){
    const t = S.tiles[i];
    const st = tileState(i);
    const px = pad + t.x*cell, py = pad + t.y*cell;
    let fill, stroke, ink;
    if(st.isConflict){ fill = css("--danger-soft"); stroke = css("--danger"); ink = css("--danger"); }
    else if(st.locked){ fill = css("--bg-elev"); stroke = css("--danger"); ink = css("--fg-2"); }
    else if(st.selected){ fill = css("--accent-soft"); stroke = css("--accent"); ink = css("--accent-ink"); }
    else if(st.isHit){ fill = css("--mark-soft"); stroke = css("--mark"); ink = css("--mark"); }
    else if(st.isReenc){ fill = css("--reenc-soft"); stroke = css("--reenc-line"); ink = css("--reenc"); }
    else { fill = css("--bg-elev"); stroke = css("--line"); ink = css("--fg-3"); }

    cctx.fillStyle = fill;
    cctx.fillRect(px+1.5, py+1.5, cell-3, cell-3);
    cctx.strokeStyle = stroke;
    cctx.lineWidth = st.selected || st.isConflict ? 2.2 : 1.2;
    cctx.strokeRect(px+1.5, py+1.5, cell-3, cell-3);

    // 锁形标记（形状编码，不只靠颜色）
    if(st.locked){
      cctx.fillStyle = css("--danger");
      const lx = px+cell-11, ly = py+4;
      cctx.fillRect(lx, ly+3, 7, 6);
      cctx.strokeStyle = css("--danger");
      cctx.lineWidth = 1.4;
      cctx.beginPath();
      cctx.arc(lx+3.5, ly+3, 2.6, Math.PI, 0);
      cctx.stroke();
    }
    cctx.textAlign = "center"; cctx.textBaseline = "middle";
    if(cell >= 22){
      cctx.fillStyle = st.locked && !st.isConflict ? css("--fg") : ink;
      cctx.font = `600 ${Math.min(13,cell*0.42)}px ` + css("--font-mono");
      cctx.fillText(String(t.id), px+cell/2, py+cell/2 + (cell>=34?5:1));
      if(cell >= 40){
        cctx.font = `10px ` + css("--font-mono");
        cctx.fillStyle = css("--fg-3");
        cctx.fillText(t.g || "·", px+cell/2, py+cell-9);
      }
    }else{
      cctx.fillStyle = ink;
      cctx.font = `600 9px ` + css("--font-mono");
      cctx.fillText(String(t.id), px+cell/2, py+cell/2+3);
    }
    cctx.textAlign = "start"; cctx.textBaseline = "alphabetic";
  }

  // 框选橡皮筋
  if(S.drag && S.drag.now){
    const {start,now} = S.drag;
    const x = Math.min(start.x,now.x), y = Math.min(start.y,now.y);
    const w = Math.abs(now.x-start.x), h = Math.abs(now.y-start.y);
    cctx.save();
    cctx.globalAlpha = .5;
    cctx.fillStyle = css("--accent-soft");
    cctx.fillRect(x,y,w,h);
    cctx.globalAlpha = 1;
    cctx.strokeStyle = css("--accent");
    cctx.lineWidth = 1.6; cctx.setLineDash([5,3]);
    cctx.strokeRect(x,y,w,h);
    cctx.setLineDash([]);
    cctx.restore();
  }
}

function pickTile(mx,my){
  const grid = S.frameGrid.get(S.curFrame);
  if(!grid) return null;
  const {cell,pad} = S;
  const gx = Math.floor((mx-pad)/cell), gy = Math.floor((my-pad)/cell);
  if(gx<0||gy<0||gx>=grid.w||gy>=grid.h) return null;
  const i = grid.key.get(gx+","+gy);
  return i === undefined ? null : i;
}
function evtPos(e){
  const r = canvas.getBoundingClientRect();
  return {x:e.clientX-r.left, y:e.clientY-r.top};
}

/* ---------------- 画布交互 ---------------- */
canvas.addEventListener("mousemove", e=>{
  const p = evtPos(e);
  if(S.drag && S.tool==="mark"){ S.drag.now = p; drawCanvas(); return; }
  const i = pickTile(p.x,p.y);
  canvas.style.cursor = S.tool==="mark" ? "crosshair" : (i===null ? "default" : "pointer");
  if(i===null){ tooltip.style.display="none"; return; }
  showTooltip(i, e.clientX, e.clientY);
});
canvas.addEventListener("mouseleave", ()=>{ tooltip.style.display="none"; });

canvas.addEventListener("mousedown", e=>{
  if(e.button !== 0) return;
  if(S.tool === "mark") S.drag = {start:evtPos(e), now:evtPos(e)};
});
canvas.addEventListener("mouseup", e=>{
  if(e.button !== 0) return;
  const p = evtPos(e);
  if(S.tool === "mark" && S.drag){
    const {start} = S.drag;
    S.drag = null;
    const grid = S.frameGrid.get(S.curFrame);
    const {cell,pad} = S;
    const gx0 = Math.floor((Math.min(start.x,p.x)-pad)/cell);
    const gy0 = Math.floor((Math.min(start.y,p.y)-pad)/cell);
    const gx1 = Math.floor((Math.max(start.x,p.x)-pad)/cell) + 1;
    const gy1 = Math.floor((Math.max(start.y,p.y)-pad)/cell) + 1;
    const x0 = Math.max(0,gx0), y0 = Math.max(0,gy0);
    const x1 = Math.min(grid.w, gx1), y1 = Math.min(grid.h, gy1);
    if(x1>x0 && y1>y0) addMark({f0:S.curFrame, f1:S.curFrame+1, x0,y0,x1,y1, imported:false});
    else { drawCanvas(); toast("框选范围为空，未添加补画框", true); }
    return;
  }
  const i = pickTile(p.x,p.y);
  if(i===null) return;
  if(S.tool === "lock") toggleLock(i);
  else { S.selected = i; drawCanvas(); renderSide(); }
});

function showTooltip(i, cx, cy){
  const t = S.tiles[i];
  const st = tileState(i);
  const tags = [];
  if(st.isHit) tags.push("补画命中");
  if(st.isReenc) tags.push("必重编");
  if(st.locked) tags.push(S.importedLocks.has(t.id) ? "导入锁" : "手动锁");
  if(st.isConflict) tags.push("锁冲突");
  tooltip.innerHTML =
    `<div class="tt-title">图块 #${t.id}</div>` +
    `<div class="tt-row"><span>帧 / 格位</span><b>${t.f} · (${t.x},${t.y})</b></div>` +
    `<div class="tt-row"><span>组</span><b>${esc(t.g || "独立")}</b></div>` +
    `<div class="tt-row"><span>状态</span><b>${tags.join(" / ") || "未入选"}</b></div>`;
  tooltip.style.display = "block";
  const tw = tooltip.offsetWidth, th = tooltip.offsetHeight;
  let left = cx + 14, top = cy + 14;
  if(left + tw > window.innerWidth - 8) left = cx - tw - 14;
  if(top + th > window.innerHeight - 8) top = cy - th - 14;
  tooltip.style.left = left + "px";
  tooltip.style.top = top + "px";
}

/* ============================================================
   缩略导航
   ============================================================ */
function drawMinimap(){
  const W = mini.width, H = mini.height;
  mctx.clearRect(0,0,W,H);
  mctx.fillStyle = css("--bg-elev");
  mctx.fillRect(0,0,W,H);
  const nf = S.frames.length;
  if(nf === 0) return;
  const bw = W / nf;
  for(let k=0;k<nf;k++){
    const f = S.frames[k];
    const idxs = S.frameTiles.get(f);
    let re=0,hit=0,conf=0;
    for(const i of idxs){
      if(S.reenc.has(i))re++;
      if(S.hit.has(i))hit++;
      if(S.conflict.has(S.tiles[i].id))conf++;
    }
    const total = idxs.length || 1;
    const x = k*bw;
    mctx.fillStyle = css("--line");
    mctx.fillRect(x, H-8, Math.max(1,bw-1), 6);
    const fracRe = re/total, fracHit = hit/total, fracConf = conf/total;
    mctx.fillStyle = css("--reenc");
    mctx.fillRect(x, H-8-Math.round(fracRe*(H-16)), Math.max(1,bw-1), Math.round(fracRe*(H-16)));
    if(fracHit>0){ mctx.fillStyle = css("--mark"); mctx.fillRect(x, H-10, Math.max(1,bw-1), 2); }
    if(fracConf>0){ mctx.fillStyle = css("--danger"); mctx.fillRect(x, 2, Math.max(1,bw-1), 3); }
    if(f === S.curFrame){
      mctx.strokeStyle = css("--accent");
      mctx.lineWidth = 2;
      mctx.strokeRect(x+.5, 1, Math.max(1,bw-2), H-2);
    }
  }
}
function minimapFrameAt(mx){
  const k = Math.min(S.frames.length-1, Math.max(0, Math.floor(mx / (mini.width / S.frames.length))));
  return S.frames[k];
}
mini.addEventListener("click", e=>{
  const r = mini.getBoundingClientRect();
  setFrame(minimapFrameAt(e.clientX-r.left));
});
mini.addEventListener("mousemove", e=>{
  if(e.buttons !== 1) return;
  const r = mini.getBoundingClientRect();
  setFrame(minimapFrameAt(e.clientX-r.left));
});

/* ============================================================
   增删操作
   ============================================================ */
function addMark(m){
  if(!(m.f1>m.f0 && m.x1>m.x0 && m.y1>m.y0)){ toast("补画框需满足半开区间 止>起", true); return false; }
  if(m.f0<0||m.x0<0||m.y0<0){ toast("起点不能为负", true); return false; }
  S.marks.push(m);
  afterChange();
  toast("已添加补画框");
  return true;
}
function removeMark(idx){
  S.marks.splice(idx,1);
  afterChange();
  toast("已删除补画框并按余框重算");
}
function toggleLock(i){
  const id = S.tiles[i].id;
  if(S.importedLocks.has(id)){ toast("该锁来自导入文件，不可在此解除", true); return; }
  if(S.locks.has(id)){ S.locks.delete(id); toast("已解除图块 #"+id+" 的锁"); }
  else { S.locks.add(id); toast("已锁定图块 #"+id); }
  afterChange();
}
function addLockById(id){
  if(!S.idIndex.has(id)){ toast("图块编号 "+id+" 不存在", true); return; }
  if(S.importedLocks.has(id) || S.locks.has(id)){ toast("图块 #"+id+" 已在锁中", true); return; }
  S.locks.add(id);
  afterChange();
  toast("已锁定图块 #"+id);
}
function removeLock(id){
  if(S.importedLocks.has(id)){ toast("导入锁不可删除", true); return; }
  S.locks.delete(id);
  afterChange();
  toast("已删除锁并重算");
}

let rafPending = false;
function afterChange(){
  recomputeAll();
  if(rafPending) return;
  rafPending = true;
  requestAnimationFrame(()=>{ rafPending = false; renderAll(); });
}

/* ============================================================
   渲染：状态条 / 列表 / 帧表
   ============================================================ */
function renderStats(){
  $("statTiles").textContent = S.n;
  $("statRefs").textContent = S.refPairs.size;
  $("statMarks").textContent = S.marks.length;
  $("statHit").textContent = S.hit.size;
  $("statReenc").textContent = S.reenc.size;
  $("statConflict").textContent = S.conflict.size;
  const idxs = S.frameTiles.get(S.curFrame) || [];
  let re=0,hit=0,lock=0;
  for(const i of idxs){
    if(S.reenc.has(i))re++;
    if(S.hit.has(i))hit++;
    const id = S.tiles[i].id;
    if(S.importedLocks.has(id)||S.locks.has(id))lock++;
  }
  $("fsTiles").textContent = idxs.length;
  $("fsReenc").textContent = re;
  $("fsHit").textContent = hit;
  $("fsLock").textContent = lock;
}

function renderMarkList(){
  const ul = $("markList");
  ul.innerHTML = "";
  $("markEmpty").hidden = S.marks.length>0;
  $("markCountPill").textContent = S.marks.length;
  S.marks.slice(0, TABLE_CAP).forEach((m, k)=>{
    const li = document.createElement("li");
    li.className = "row-card";
    li.innerHTML =
      `<div class="rc-main">
         <div class="rc-title">帧[${m.f0},${m.f1}) · 格[${m.x0},${m.x1})×[${m.y0},${m.y1})</div>
         <div class="rc-sub">${m.imported ? '<span class="pill imported">导入</span>' : '<span class="pill mark">手动</span>'}</div>
       </div>
       <button type="button" aria-label="删除补画框" data-del-mark="${k}">✕</button>`;
    ul.appendChild(li);
  });
  if(S.marks.length > TABLE_CAP){
    const li = document.createElement("li");
    li.className = "empty-note";
    li.textContent = `另有 ${S.marks.length-TABLE_CAP} 个补画框未列出，仍参与计算。`;
    ul.appendChild(li);
  }
  ul.querySelectorAll("[data-del-mark]").forEach(b=>{
    b.addEventListener("click", ()=>removeMark(Number(b.dataset.delMark)));
  });
}

function renderLockList(){
  const ul = $("lockList");
  ul.innerHTML = "";
  const all = [...new Set([...S.importedLocks, ...S.locks])].sort((a,b)=>a-b);
  $("lockEmpty").hidden = all.length>0;
  $("lockCountPill").textContent = all.length;
  for(const id of all.slice(0, TABLE_CAP)){
    const i = S.idIndex.get(id);
    const t = S.tiles[i];
    const imported = S.importedLocks.has(id);
    const conf = S.conflict.has(id);
    const li = document.createElement("li");
    li.className = "row-card";
    li.innerHTML =
      `<div class="rc-main">
         <div class="rc-title">#${id} <span style="font-weight:400;color:var(--fg-3)">帧${t.f} (${t.x},${t.y})</span></div>
         <div class="rc-sub">
           ${imported ? '<span class="pill imported">导入锁</span>' : '<span class="pill lock">手动锁</span>'}
           ${conf ? '<span class="pill lock" style="margin-left:5px">冲突</span>' : ''}
         </div>
       </div>
       <button type="button" aria-label="删除锁" data-del-lock="${id}" ${imported?"disabled":""}>✕</button>`;
    ul.appendChild(li);
  }
  if(all.length > TABLE_CAP){
    const li = document.createElement("li");
    li.className = "empty-note";
    li.textContent = `另有 ${all.length-TABLE_CAP} 个锁未列出，仍参与计算。`;
    ul.appendChild(li);
  }
  ul.querySelectorAll("[data-del-lock]").forEach(b=>{
    b.addEventListener("click", ()=>removeLock(Number(b.dataset.delLock)));
  });
}

function renderConflict(){
  const has = S.conflict.size > 0;
  $("okBanner").hidden = has;
  $("conflictContent").hidden = !has;
  $("conflictCount").textContent = S.conflict.size;
  $("exportBtn").disabled = has;
}

function renderFrameTable(){
  const tb = $("frameTableBody");
  tb.innerHTML = "";
  let idxs = S.frameTiles.get(S.curFrame) || [];
  if(S.frameTab === "reenc") idxs = idxs.filter(i=>S.reenc.has(i));
  idxs = idxs.slice().sort((a,b)=>S.tiles[a].id - S.tiles[b].id);
  const shown = idxs.slice(0, TABLE_CAP);
  for(const i of shown){
    const t = S.tiles[i];
    const st = tileState(i);
    const tags = [];
    if(st.isHit) tags.push('<span class="pill mark">命中</span>');
    if(st.isReenc) tags.push('<span class="pill reenc">重编</span>');
    if(st.locked) tags.push(`<span class="pill lock">${S.importedLocks.has(t.id)?"导入锁":"锁"}</span>`);
    if(st.isConflict) tags.push('<span class="pill lock">冲突</span>');
    const tr = document.createElement("tr");
    tr.innerHTML =
      `<td class="mono"><span class="dot" style="background:${st.isConflict?css('--danger'):st.isHit?css('--mark'):st.isReenc?css('--reenc'):css('--line-strong')}"></span>${t.id}</td>` +
      `<td class="mono">(${t.x}, ${t.y})</td>` +
      `<td class="mono">${esc(t.g || "—")}</td>` +
      `<td>${tags.join(" ") || '<span style="color:var(--fg-3)">原样保留</span>'}</td>`;
    tr.addEventListener("click", ()=>{ S.selected=i; drawCanvas(); renderSide(); });
    tb.appendChild(tr);
  }
  if(idxs.length === 0){
    const tr = document.createElement("tr");
    tr.innerHTML = `<td colspan="4" style="color:var(--fg-3)">${S.frameTab==="reenc"?"本帧无需重编的图块。":"本帧无图块。"}</td>`;
    tb.appendChild(tr);
  }else if(idxs.length > TABLE_CAP){
    const tr = document.createElement("tr");
    tr.innerHTML = `<td colspan="4" style="color:var(--fg-3)">仅显示前 ${TABLE_CAP} 项，共 ${idxs.length} 项。</td>`;
    tb.appendChild(tr);
  }
}

function renderSide(){ renderMarkList(); renderLockList(); renderConflict(); renderFrameTable(); }
function renderAll(){
  renderStats(); renderSide(); drawCanvas(); drawMinimap(); updateFrameNav();
}

/* ============================================================
   帧导航
   ============================================================ */
function setFrame(f){
  if(!S.frames.includes(f)) return;
  S.curFrame = f;
  S.selected = null;
  $("frameLabel").textContent = f;
  $("frameRange").value = String(S.frames.indexOf(f));
  fitCanvas();
  renderStats();
  renderFrameTable();
  drawMinimap();
}
function updateFrameNav(){
  $("frameRange").value = String(S.frames.indexOf(S.curFrame));
  $("frameLabel").textContent = S.curFrame;
}

/* ============================================================
   证据链弹层
   ============================================================ */
function openChainModal(){
  const host = $("modalHost");
  const ids = [...S.conflict].sort((a,b)=>a-b);
  const blocks = ids.map(id=>{
    const chain = S.chains.get(id);
    const flow = [];
    for(let k=0;k<chain.length;k++){
      const i = chain[k];
      const t = S.tiles[i];
      const cls = k===0 ? "chain-node seed" : (k===chain.length-1 ? "chain-node target" : "chain-node");
      flow.push(`<span class="chain-node ${cls}" title="帧${t.f} (${t.x},${t.y})">#${t.id}</span>`);
      if(k < chain.length-1){
        const lab = edgeLabel(chain[k], chain[k+1]);
        flow.push(`<span class="chain-edge"><span>${esc(lab.text)}</span><span class="arr">→</span></span>`);
      }
    }
    const seedT = S.tiles[chain[0]], targetT = S.tiles[chain[chain.length-1]];
    return `<div class="chain-block">
      <div class="cb-head">
        <strong style="font-family:var(--font-mono)">冲突锁 #${id}</strong>
        <span class="pill lock">长度 ${chain.length-1} 跳</span>
        <span class="hint" style="color:var(--fg-3)">自命中图块 #${seedT.id}（帧${seedT.f}）到锁图块 #${targetT.id}（帧${targetT.f}）的最短路；同长已取编号字典序最小</span>
      </div>
      <div class="chain-flow">${flow.join("")}</div>
      <div class="chain-detail">边类型：同组为无向连边，正向引用为「被引用 → 引用方」有向边。点击节点可跳转该帧。</div>
    </div>`;
  }).join("");
  host.innerHTML = `<div class="modal-back" id="chainModalBack">
    <div class="modal" role="dialog" aria-modal="true" aria-label="锁冲突最短证据链">
      <div class="modal-head">
        <h2>锁冲突最短证据链</h2>
        <span class="spacer"></span>
        <button class="icon-btn" id="chainClose" type="button">关闭</button>
      </div>
      <div class="modal-body">
        <p class="hint" style="margin:0 0 12px">每条链从某个被补画框命中的图块出发，经同组或正向引用抵达必须保留原码、却被牵连入选的锁图块。存在冲突时不可导出。</p>
        ${blocks}
      </div>
      <div class="modal-foot">
        <span class="hint">共 ${ids.length} 个冲突锁</span>
        <span style="flex:1"></span>
        <button class="small-btn primary" id="chainClose2" type="button">知道了</button>
      </div>
    </div>
  </div>`;
  const close = ()=>{ host.innerHTML=""; };
  $("chainClose").onclick = close;
  $("chainClose2").onclick = close;
  $("chainModalBack").addEventListener("click", e=>{ if(e.target.id==="chainModalBack") close(); });
  const flat = [];
  ids.forEach(id=>{ S.chains.get(id).forEach(i=>flat.push(i)); });
  host.querySelectorAll(".chain-node").forEach((node,k)=>{
    const i = flat[k];
    node.style.cursor = "pointer";
    node.addEventListener("click", ()=>{
      close();
      setFrame(S.tiles[i].f);
      S.selected = i;
      drawCanvas(); renderSide();
    });
  });
}

/* ============================================================
   导出
   ============================================================ */
function buildExport(){
  const reencIds = [...S.reenc].map(i=>S.tiles[i].id).sort((a,b)=>a-b);
  const byFrame = {};
  for(const i of S.reenc){
    const t = S.tiles[i];
    (byFrame[t.f] ??= []).push(t.id);
  }
  Object.values(byFrame).forEach(arr=>arr.sort((a,b)=>a-b));
  return {
    导出时间: new Date().toISOString(),
    工程: S.name,
    统计: {
      图块总数: S.n,
      补画框数: S.marks.length,
      命中图块数: S.hit.size,
      必重编数: S.reenc.size,
      锁冲突数: S.conflict.size,
    },
    必重编图块: reencIds,
    按帧重编: byFrame,
    补画框: S.marks.map(m=>({起帧:m.f0,止帧:m.f1,x0:m.x0,y0:m.y0,x1:m.x1,y1:m.y1,来源:m.imported?"导入":"手动"})),
    图块锁: {
      导入: [...S.importedLocks].sort((a,b)=>a-b),
      手动: [...S.locks].sort((a,b)=>a-b),
    },
  };
}
function openExportModal(){
  if(S.conflict.size > 0){ toast("存在锁冲突，需先解除才能导出", true); return; }
  const data = JSON.stringify(buildExport(), null, 2);
  const host = $("modalHost");
  host.innerHTML = `<div class="modal-back" id="expBack">
    <div class="modal" role="dialog" aria-modal="true" aria-label="导出重编清单">
      <div class="modal-head">
        <h2>导出重编清单</h2>
        <span class="spacer"></span>
        <button class="icon-btn" id="expClose" type="button">关闭</button>
      </div>
      <div class="modal-body">
        <p class="hint" style="margin:0 0 10px">无锁冲突。清单含全部必重编图块编号及按帧分组，可复制保存，或尝试下载为 JSON。</p>
        <textarea class="export-box" id="expText" readonly>${data.replace(/</g,"&lt;")}</textarea>
      </div>
      <div class="modal-foot">
        <button class="small-btn primary" id="copyExp" type="button">复制清单</button>
        <button class="small-btn" id="dlExp" type="button">下载 .json</button>
        <span style="flex:1"></span>
        <span class="hint" id="expStat"></span>
      </div>
    </div>
  </div>`;
  const close = ()=>{ host.innerHTML=""; };
  $("expClose").onclick = close;
  $("expBack").addEventListener("click", e=>{ if(e.target.id==="expBack") close(); });
  $("copyExp").onclick = async ()=>{
    try{
      await navigator.clipboard.writeText(data);
      toast("清单已复制到剪贴板");
    }catch(err){
      const ta = $("expText"); ta.focus(); ta.select();
      toast("剪贴板不可用，已全选文本，请手动复制", true);
    }
  };
  $("dlExp").onclick = ()=>{
    try{
      const blob = new Blob([data], {type:"application/json"});
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = (S.name || "tile-reencode") + "-reencode.json";
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(()=>URL.revokeObjectURL(a.href), 4000);
      toast("已触发下载（部分受限环境可能拦截，请用复制）");
    }catch(err){ toast("下载被环境拦截，请改用复制", true); }
  };
  $("expStat").textContent = `${S.reenc.size} 个图块 · ${Object.keys(buildExport().按帧重编).length} 个帧`;
}

/* ============================================================
   Toast / 主题 / 工具切换
   ============================================================ */
let toastTimer = null;
function toast(msg, isErr=false){
  const el = $("toast");
  el.textContent = msg;
  el.className = "toast show" + (isErr ? " err" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(()=>{ el.className = "toast"; }, 2600);
}
function toggleTheme(){
  const root = document.documentElement;
  const cur = root.dataset.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  root.dataset.theme = cur === "dark" ? "light" : "dark";
  try{ localStorage.setItem("trw-theme", root.dataset.theme); }catch{}
  if(S.loaded){ drawCanvas(); drawMinimap(); }
}
function initTheme(){
  let saved = null;
  try{ saved = localStorage.getItem("trw-theme"); }catch{}
  if(saved) document.documentElement.dataset.theme = saved;
}
function setTool(tool){
  S.tool = tool;
  document.querySelectorAll("[data-tool]").forEach(b=>{
    b.setAttribute("aria-pressed", b.dataset.tool===tool ? "true" : "false");
  });
  const hints = {
    select:"选择/查看：点击图块查看详情与状态。",
    mark:"框选补画框：在当前帧拖出半开矩形，自动建 [帧,帧+1) 补画框。",
    lock:"点选加锁：点击图块切换手动锁（导入锁不可解除）。",
  };
  $("toolHint").textContent = hints[tool];
  canvas.style.cursor = tool==="mark" ? "crosshair" : "default";
}

/* ============================================================
   载入与启动
   ============================================================ */
function loadDataset(text, name){
  let parsed;
  try{ parsed = TRCore.parseData(text, name); }
  catch(err){
    const box = $("importError");
    box.hidden = false;
    box.textContent = "导入失败：" + err.message;
    return false;
  }
  S.engine = TRCore.createEngine(parsed);
  S.name = name;
  S.selected = null;
  syncFromEngine();
  S.curFrame = S.frames[0];
  S.loaded = true;
  recomputeAll();

  $("importError").hidden = true;
  $("importScreen").hidden = true;
  $("appScreen").hidden = false;
  $("datasetName").textContent = name;
  $("frameRange").max = String(Math.max(0, S.frames.length-1));
  setTool("select");
  renderAll();
  requestAnimationFrame(fitCanvas);
  toast(`已载入 ${S.n} 个图块、${S.refPairs.size} 条引用`);
  return true;
}

function bindEvents(){
  $("themeBtnA").onclick = toggleTheme;
  $("themeBtnB").onclick = toggleTheme;
  $("loadSampleBtn").onclick = ()=>loadDataset(JSON.stringify(SAMPLE), "内置样本 tile-reencode");
  $("pickFileBtn").onclick = ()=>$("fileInput").click();
  $("fileInput").addEventListener("change", e=>{
    const f = e.target.files[0];
    if(!f) return;
    const reader = new FileReader();
    reader.onload = ()=>loadDataset(String(reader.result), f.name);
    reader.onerror = ()=>toast("读取文件失败", true);
    reader.readAsText(f);
  });
  const dz = $("dropzone");
  ["dragenter","dragover"].forEach(ev=>dz.addEventListener(ev, e=>{
    e.preventDefault(); dz.classList.add("drag");
  }));
  ["dragleave","drop"].forEach(ev=>dz.addEventListener(ev, e=>{
    e.preventDefault(); dz.classList.remove("drag");
  }));
  dz.addEventListener("drop", e=>{
    const f = e.dataTransfer.files[0];
    if(!f) return;
    const reader = new FileReader();
    reader.onload = ()=>loadDataset(String(reader.result), f.name);
    reader.readAsText(f);
  });
  $("reimportBtn").onclick = ()=>{
    S.loaded = false;
    $("appScreen").hidden = true;
    $("importScreen").hidden = false;
    $("importError").hidden = true;
    $("fileInput").value = "";
  };
  $("exportBtn").onclick = openExportModal;
  $("showChainBtn").onclick = openChainModal;

  document.querySelectorAll("[data-tool]").forEach(b=>{
    b.addEventListener("click", ()=>setTool(b.dataset.tool));
  });
  $("prevFrame").onclick = ()=>{
    const k = S.frames.indexOf(S.curFrame);
    if(k>0) setFrame(S.frames[k-1]);
  };
  $("nextFrame").onclick = ()=>{
    const k = S.frames.indexOf(S.curFrame);
    if(k<S.frames.length-1) setFrame(S.frames[k+1]);
  };
  $("frameRange").addEventListener("input", e=>setFrame(S.frames[Number(e.target.value)]));
  document.querySelectorAll("#frameTabs button").forEach(b=>{
    b.addEventListener("click", ()=>{
      S.frameTab = b.dataset.tab;
      document.querySelectorAll("#frameTabs button").forEach(x=>
        x.setAttribute("aria-pressed", x===b ? "true":"false"));
      renderFrameTable();
    });
  });

  $("addMarkFormBtn").onclick = ()=>{
    const v = id=>Number($(id).value);
    const m = {f0:v("mF0"),f1:v("mF1"),x0:v("mX0"),y0:v("mY0"),x1:v("mX1"),y1:v("mY1"),imported:false};
    if([m.f0,m.f1,m.x0,m.y0,m.x1,m.y1].some(x=>!Number.isInteger(x))){
      toast("坐标必须全部填写为整数", true); return;
    }
    if(addMark(m) && S.frames.includes(m.f0)) setFrame(m.f0);
  };
  $("addLockBtn").onclick = ()=>{
    const inp = $("lockIdInput");
    const id = Number(inp.value);
    if(!Number.isInteger(id) || id<0){ toast("请输入非负整数图块编号", true); return; }
    addLockById(id);
    inp.value = "";
  };
  $("lockIdInput").addEventListener("keydown", e=>{
    if(e.key === "Enter") $("addLockBtn").click();
  });

  window.addEventListener("resize", ()=>{ if(S.loaded) fitCanvas(); });
  document.addEventListener("keydown", e=>{
    if(!S.loaded) return;
    if(e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") return;
    if(e.key === "ArrowLeft") $("prevFrame").click();
    if(e.key === "ArrowRight") $("nextFrame").click();
    if(e.key === "Escape"){ $("modalHost").innerHTML=""; setTool("select"); }
    if(e.key === "m" || e.key === "M") setTool("mark");
    if(e.key === "l" || e.key === "L") setTool("lock");
    if(e.key === "v" || e.key === "V") setTool("select");
  });
}

initTheme();
bindEvents();
