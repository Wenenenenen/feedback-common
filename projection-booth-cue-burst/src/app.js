const max=72;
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
let last,held;async function expose(k){const a=await Promise.all(['底','字'].map(s=>read(s+k)));last=a;clear();node('article',a.map(x=>x.片号).join(' + ')+' · '+(a[0].亮度+a[1].亮度)/2);report('曝光 '+k)}const actions=[async()=>{let ps=[];for(let k=1;k<=id();k++){ps.push(expose(k));await new Promise(r=>setTimeout(r,3))}await Promise.all(ps)},()=>{held=last?.[0];report('已固定 '+(held?.片号||''))},()=>{if(held&&last){clear();node('article',held.片号+' + '+last[1].片号)}}];function boot(){report('请选择亮度刻度')}
window.addEventListener('DOMContentLoaded',async()=>{
  try{await boot();for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
    document.body.dataset.ready='busy';
    try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
  };document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});

