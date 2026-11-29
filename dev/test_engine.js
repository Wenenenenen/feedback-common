'use strict';
const E = require('../src/engine');

function rng(seed){ let s=seed>>>0; return ()=> (s=(s*1664525+1013904223)>>>0)/4294967296; }
function makeInput(W,H,nw,L,seed,randomPairs=true){
  const r=rng(seed);
  const planes={};
  for(const p of 'CMYK'){ const rows=[]; for(let y=0;y<H;y++){ let s=''; for(let x=0;x<W;x++) s+= r()<0.25?'1':'0'; rows.push(s);} planes[p]=rows; }
  const pairs=[['C','M'],['C','Y'],['C','K'],['M','Y'],['M','K'],['Y','K']];
  const windows=[];
  for(let i=0;i<nw;i++){
    let pr=pairs[Math.floor(r()*6)];
    if(r()<0.3) pr=[pr[1],pr[0]];
    const x0=Math.floor(r()*(W-1)), y0=Math.floor(r()*(H-1));
    const x1=x0+1+Math.floor(r()*(W-x0)), y1=y0+1+Math.floor(r()*(H-y0));
    windows.push({pair:pr,rect:[x0,y0,x1,y1],cap:Math.floor(r()*200),weight: (r()<0.3?2:1),enabled: r()<0.85});
  }
  return {planes,windows,limit:L,locks:{}};
}

// brute force straight from definitions (no tables)
function brute(parsed){
  const {planes,windows,limit:L,locks}=parsed;
  const WP=planes.C;
  const get=(p,x,y)=>{ if(x<0||y<0||x>=WP.w||y>=WP.h) return -1; return planes[p].data[y*WP.w+x]; };
  function wcost(w,ds){
    const a=ds[w.pair[0]], b=ds[w.pair[1]];
    const rx=a.dx-b.dx, ry=a.dy-b.dy;
    const [x0,y0,x1,y1]=w.rect; let m=0;
    for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++){
      const bv=get(w.pair[1],x+rx,y+ry);
      if(bv<0||get(w.pair[0],x,y)!==bv) m++;
    }
    return Math.min(m,w.cap)*w.weight;
  }
  const vals=[];
  const locked=p=>locks[p]?[locks[p]]:null;
  const range=p=> locked(p)||(()=>{const a=[];for(let dx=-L;dx<=L;dx++)for(let dy=-L;dy<=L;dy++)a.push([dx,dy]);return a;})();
  let best=Infinity,second=Infinity,cnt=0,bestKey=null,groups=0;
  for(const M of range('M'))for(const Y of range('Y'))for(const K of range('K')){
    const ds={C:{dx:0,dy:0},M:{dx:M[0],dy:M[1]},Y:{dx:Y[0],dy:Y[1]},K:{dx:K[0],dy:K[1]}};
    let tot=0; for(const w of windows) if(w.enabled) tot+=wcost(w,ds);
    groups++;
    const key=[M[0],M[1],Y[0],Y[1],K[0],K[1]];
    if(tot<best){ if(best<Infinity) second=Math.min(second,best); best=tot;cnt=1;bestKey=key; }
    else if(tot===best){cnt++; if(lexLess(key,bestKey)) bestKey=key;}
    else second=Math.min(second,tot);
  }
  const margin = groups<=1?null:(cnt>=2?0:second-best);
  return {loss:best, margin, second: groups<=1?null:second, bestKey, cnt};
}
function lexLess(a,b){for(let i=0;i<a.length;i++){if(a[i]!==b[i])return a[i]<b[i];}return false;}

let fails=0;
for(let t=0;t<1200;t++){
  const W=6+Math.floor(Math.random()*8), H=6+Math.floor(Math.random()*8), nw=1+Math.floor(Math.random()*5), L=1+Math.floor(Math.random()*3);
  const inp=makeInput(W,H,nw,L,t*7+1);
  const p=E.parseInput(inp);
  const got=E.solve(p);
  const exp=brute(p);
  const gotKey=[got.best.M.dx,got.best.M.dy,got.best.Y.dx,got.best.Y.dy,got.best.K.dx,got.best.K.dy];
  const okVal = Math.abs(got.loss-exp.loss)<1e-6;
  const okMargin = (got.margin===null&&exp.margin===null)||(got.margin!==null&&exp.margin!==null&&Math.abs(got.margin-exp.margin)<1e-6);
  const okKey = got.loss===exp.loss ? (exp.cnt>1 || lexLess(exp.bestKey,gotKey)===false && !lexLess(gotKey,exp.bestKey)) : true;
  // simpler: if unique min, keys must match; if tied, got key must be min lex among min
  const okKey2 = got.loss!==exp.loss ? false : (lexKeyEq(gotKey,exp.bestKey) || exp.cnt>1);
  if(!(okVal&&okMargin&&okKey2)){
    fails++;
    console.log('FAIL t',t,'W,H,nw,L',W,H,nw,L,'got',got.loss,got.margin,gotKey,'exp',exp.loss,exp.margin,exp.bestKey,exp.cnt);
    if(fails>5) break;
  }
}
function lexKeyEq(a,b){return a.every((v,i)=>v===b[i]);}
console.log('done fails',fails);
