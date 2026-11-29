'use strict';
const fs = require('fs');
const src = fs.readFileSync(__dirname + '/bench_full.js', 'utf8');
// 复用：直接 require 不行（它会自测），改为内联调用其导出前的函数不可得，
// 因此这里通过子进程获取模型不可行——简单起见重跑 bench 的生成段：
const RPG = require('./helper');
function mulberry(seed){let s=seed>>>0;return function(){s=(s*1664525+1013904223)>>>0;return s/4294967296;};}
const nLabels=80, stride=Math.floor(512/nLabels);
function makePages(rand){const pages=[];for(let p=0;p<8;p++){const g=new Array(512);
for(let r=0;r<512;r++){const row=new Array(512);const slot=Math.floor(r/stride);const isLabel=r%stride===0&&slot<nLabels;
for(let c=0;c<512;c++){if(!isLabel){row[c]=0;continue;}const seg=Math.floor(c/64);
let id=Math.min(nLabels,slot+1+(seg%2));if(rand()<0.03&&id>1)id=id-1;row[c]=id;}g[r]=row;}pages.push(g);}return pages;}
function chain(){const bags=[],te=[];for(let i=0;i<74;i++){const b=[];for(let j=0;j<7;j++)b.push(i+j+1);bags.push(b);}
while(bags.length<160)bags.push([74,75,76,77,78,79,80]);for(let i=1;i<160;i++)te.push([i-1,i]);return{bags,tree_edges:te};}
(async()=>{
const rand=mulberry(42);
const palette=[];for(let k=0;k<6;k++)palette.push([k*50,k*50,255-k*40]);
const model=RPG.model.parse({pages:makePages(rand),palette}).model;
const td=chain();model.bags=td.bags;model.treeEdges=td.tree_edges;
// 每条邻接边阈值 20000（6 色中只有高对比对满足，制造强剪枝）
model.edgeList.forEach(e=>e.minDist=20000);
const v=RPG.bags.validateBags(model);if(!v.valid){console.error(v.errors);process.exit(1);}
const t0=Date.now();
const res=await RPG.solver.solve(model,v.tree,{edgeMin:new Map(model.edgeList.map(e=>[e.a+','+e.b,20000]))},{timeLimit:12000});
console.log('强约束结果',res.status,res.reason||'','耗时',Date.now()-t0+'ms','状态',res.statesScanned);
if(res.status==='ok'){
let bad=0;for(const e of model.edgeList){const d=RPG.util.dist2(model.palette[res.assignment.get(e.a)],model.palette[res.assignment.get(e.b)]);if(d<20000)bad++;}
console.log('违规边',bad,'/',model.edgeList.length);
process.exit(bad===0?0:1);
}
// unsat 也是合法结果（区分于 timeout）
process.exit(res.reason==='timeout'?1:0);
})();
