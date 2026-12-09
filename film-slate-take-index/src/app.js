const max=40;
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
let matches=[],selected=new Set;async function all(){return Promise.all(rows(n,i=>read(i)))}function paint(list){clear();matches=list;for(const r of list){let b=node('button','日 '+r.日+' · '+r.板+' · 条 '+r.条+(selected.has(r.板)?' 入选':''));b.onclick=()=>{selected.add(r.板);paint(matches)}}report('共 '+list.length+' 条')}const actions=[async()=>paint((await all())[id()-1]),async()=>paint((await all()).flat().filter(r=>r.板===val())),()=>{if(matches[0])selected.add(matches[0].板);paint(matches)}];function boot(){valueBox.value='山门';report('可按板号追查')}
window.addEventListener('DOMContentLoaded',async()=>{
  try{await boot();for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
    document.body.dataset.ready='busy';
    try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
  };document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});

