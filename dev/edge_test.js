'use strict';
const E = require('../src/engine');
// 1) Limit 0: only (0,0) feasible; margin null (single group)
{
  const W=8,H=8; const planes={};
  for(const p of 'CMYK'){ const rows=[]; for(let y=0;y<H;y++){let s='';for(let x=0;x<W;x++)s+=((x+y)%3===0)?'1':'0';rows.push(s);} planes[p]=rows; }
  const p=E.parseInput({planes,windows:[{pair:['C','M'],rect:[0,0,8,8],cap:64,weight:1}],limit:0,locks:{}});
  const r=E.solve(p);
  console.log('limit0 groups',r.groups,'best',JSON.stringify(r.best.M),'margin',r.margin,'second',r.second);
}
// 2) All four locked except C -> single group, margin null
{
  const W=8,H=8; const planes={};
  for(const p of 'CMYK'){ const rows=[]; for(let y=0;y<H;y++){let s='';for(let x=0;x<W;x++)s+=((x*2+y)%4===0)?'1':'0';rows.push(s);} planes[p]=rows; }
  const p=E.parseInput({planes,windows:[{pair:['M','Y'],rect:[0,0,8,8],cap:64,weight:1}],limit:4,locks:{M:[1,1],Y:[2,2],K:[0,0]}});
  const r=E.solve(p);
  console.log('all-locked groups',r.groups,'margin',r.margin,'M',JSON.stringify(r.best.M),'Y',JSON.stringify(r.best.Y));
}
// 3) Tie at best: symmetric input -> many groups score equally; margin should be 0 and key lexicographic
{
  const W=6,H=6; const planes={};
  for(const p of 'CMYK'){ const rows=[]; for(let y=0;y<H;y++) rows.push('000000'); planes[p]=rows; } // empty: every shift scores 0
  const p=E.parseInput({planes,windows:[{pair:['C','M'],rect:[0,0,6,6],cap:36,weight:1},{pair:['C','Y'],rect:[0,0,6,6],cap:36,weight:1},{pair:['C','K'],rect:[0,0,6,6],cap:36,weight:1}],limit:2,locks:{}});
  const r=E.solve(p);
  console.log('empty tie: loss',r.loss,'margin',r.margin,'tied',r.tiedAtBest,'best',JSON.stringify(r.best));
}
// 4) weight/cap: verify weighted sum equals manual with odd caps
{
  const W=10,H=10; const planes={};
  let s=7; const rand=()=>{s=(s*1103515245+12345)&0x7fffffff;return s/0x7fffffff;};
  for(const p of 'CMYK'){ const rows=[]; for(let y=0;y<H;y++){let t='';for(let x=0;x<W;x++)t+=rand()<0.4?'1':'0';rows.push(t);} planes[p]=rows; }
  const p=E.parseInput({planes,windows:[{pair:['C','M'],rect:[1,1,9,9],cap:5,weight:2.5},{pair:['Y','K'],rect:[0,0,10,10],cap:100,weight:0.5}],limit:3,locks:{}});
  const r=E.solve(p);
  const det=E.windowDetails(p,r.best);
  const sum=det.filter(d=>d.enabled).reduce((a,d)=>a+d.weighted,0);
  console.log('weighted sum',sum,'== loss',r.loss, Math.abs(sum-r.loss)<1e-6?'OK':'MISMATCH', 'raw/cap/w', det.map(d=>[d.raw,d.capped,d.weight,d.weighted]));
}
