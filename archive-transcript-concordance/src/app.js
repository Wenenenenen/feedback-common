const max=24;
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
let hits=[];async function search(){hits=[];clear();for(const term of val().split(',')){let box=node('article',term);await Promise.all(rows(n,async i=>{let lines=await read(i);lines.forEach((s,j)=>{if(s.includes(term)){hits.push({i,j,s});node('button',i+'卷 '+(j+1)+'段',box).onclick=()=>report(hits.find(x=>x.j===j).s)}})}))}report('两栏共 '+hits.length+' 处')}const actions=[search,async()=>{valueBox.value=val().split(',').reverse().join(',');await search()},()=>report(hits.find(h=>h.i===id())?.s||'没有命中')];function boot(){valueBox.value='渡口,石阶';report('输入两个词')}
window.addEventListener('DOMContentLoaded',async()=>{
  try{await boot();for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
    document.body.dataset.ready='busy';
    try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
  };document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});

