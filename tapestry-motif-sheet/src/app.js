const max=144;
const $=s=>document.querySelector(s),view=$('#view'),item=$('#item'),valueBox=$('#value');
const params=new URLSearchParams(location.search);
const n=Math.min(max,Math.max(1,Math.trunc(Number(params.get('size'))||max)));
const rows=(count,fn)=>Array.from({length:count},(_,j)=>fn(j+1));
const id=()=>Math.max(1,Math.min(n,Math.trunc(Number(item.value))||1)),val=()=>valueBox.value;
const report=t=>{$('#status').textContent=String(t)};
const clear=()=>view.replaceChildren();
const node=(tag,text,parent=view)=>{const e=document.createElement(tag);e.textContent=text;parent.append(e);return e};
const read=async k=>{const r=await fetch('data/'+encodeURIComponent(k)+'.json',{cache:'no-store'});if(!r.ok)throw Error('无法读取 '+k);return r.json()};
item.max=n;$('#scale').textContent='当前规模 '+n;
performance.setResourceTimingBufferSize(5000);
const pieces=rows(n,i=>({i,m:(i-1)%4+1,turn:0}));async function lay(){clear();await Promise.all(pieces.map(async(p,j)=>{let card=node('span',p.i+' ');let img=node('img','',card);img.width=48;img.style.transform='rotate('+p.turn+'deg)';img.src='data/m'+p.m+'.svg?slot='+j;await img.decode()}));report('铺好 '+pieces.length+' 片')}const actions=[lay,async()=>{let p=pieces[id()-1];if(p)p.turn+=90;await lay()},async()=>{pieces.splice(id()-1,1);await lay()}];function boot(){report('四种母纹')}
window.addEventListener('DOMContentLoaded',async()=>{
  try{await boot();for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
    document.body.dataset.ready='busy';
    try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
  };document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});

