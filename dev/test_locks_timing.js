'use strict';
const E=require('../src/engine');
function rng(seed){let s=seed>>>0;return()=>(s=(s*1664525+1013904223)>>>0)/4294967296;}
// locks test
const r=rng(99); const W=20,H=20;
const planes={}; for(const p of 'CMYK'){const rows=[];for(let y=0;y<H;y++){let s='';for(let x=0;x<W;x++)s+=r()<0.2?'1':'0';rows.push(s);}planes[p]=rows;}
const windows=[{pair:['M','Y'],rect:[2,2,15,15],cap:80,weight:1,enabled:true},{pair:['C','K'],rect:[0,0,20,20],cap:50,weight:2,enabled:true}];
for(const locks of [{},{M:[3,-2]},{Y:[0,1],K:[-4,4]},{M:[0,0],Y:[0,0],K:[0,0]}]){
  const p=E.parseInput({planes,windows,limit:4,locks});
  const s=E.solve(p);
  console.log('locks',JSON.stringify(locks),'->',s.loss,s.margin,s.best.M,s.best.Y,s.best.K,'groups',s.groups);
}
// worst-case timing: 384x384, 24 windows (max weights), L=8
const W2=384,H2=384;
const pl={}; for(const p of 'CMYK'){const d=new Uint8Array(W2*H2); let s=12345; for(let i=0;i<d.length;i++){s=(s*1103515245+12345)&0x7fffffff;d[i]=(s>>>17)&1;} pl[p]={w:W2,h:H2,data:d};}
const pairs=[['C','M'],['C','Y'],['C','K'],['M','Y'],['M','K'],['Y','K']];
const wins=[];
// 24 windows, each ~6144 px -> 147456 total
for(let i=0;i<24;i++){const pr=pairs[i%6];const x0=(i*13)%293,y0=(i*29)%293;wins.push({pair:pr,rect:[x0,y0,x0+96,y0+64],cap:6000,weight:1+(i%3),enabled:true});}
const parsed={planes:pl,windows:wins.map((w,i)=>({...w,i,pair:w.pair,rect:w.rect,cap:w.cap,weight:w.weight,enabled:true,label:'w'+i})),limit:8,locks:{},W:W2,H:H2};
const now=()=>performance.now();
const t0=now(); const tb=E.buildTables(pl,parsed.windows,8); const t1=now();
const s=E.solve(parsed); const t2=now();
console.log('worst-case build ms',(t1-t0).toFixed(1),'solve total ms',(t2-t0).toFixed(1),'breakdown',s.buildMs.toFixed(1),s.solveMs.toFixed(1),'groups',s.groups);
