const max=3200;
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
const marked=new Set();view.style.cssText='height:600px;overflow:auto';function paint(only){clear();rows(n,i=>i).filter(i=>!only||marked.has(i)).forEach((i,j)=>{let r=node('div',(only?j+1:i)+' 号 · 缸 '+(1+Math.floor((i-1)/8)));r.className='swatch';r.style.cssText='height:32px;border-left:22px solid hsl('+i*13+' 55% 50%)';r.onclick=()=>{item.value=i;report('定位 '+i)}});report('显示色带')}const actions=[()=>paint(false),()=>{marked.add(id());report('已标 '+id())},()=>paint(true)];function boot(){report('选择色阶')}
window.addEventListener('DOMContentLoaded',async()=>{
  try{await boot();for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
    document.body.dataset.ready='busy';
    try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
  };document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});

