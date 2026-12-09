const max=60;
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
let vers=rows(n,()=>1),deck=[];async function readDeck(){deck=await Promise.all(rows(n,i=>read(i+'v'+vers[i-1])));clear();deck.forEach(c=>node('p','卡 '+c.卡+' · '+c.纹.map(x=>x?'●':'○').join('')));report('孔数 '+deck.flatMap(c=>c.纹).reduce((a,b)=>a+b,0))}const actions=[readDeck,async()=>{let i=id()-1;vers[i]=3-vers[i];await readDeck()},()=>report('总孔数 '+deck.flatMap(c=>c.纹).reduce((a,b)=>a+b,0))];function boot(){report('整套孔卡待核')} 
window.addEventListener('DOMContentLoaded',async()=>{
  try{await boot();for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
    document.body.dataset.ready='busy';
    try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
  };document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});

