const max=32;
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
let band=[],baseHeight=0,latest,version=0;const worker=new Worker('data/worker.js');function loadBand(){version++;band=rows(n,i=>Float32Array.from(rows(1024,j=>(i*7+j*3+version)%97)));report('带号 '+version)}async function calc(){let res=await new Promise(resolve=>{worker.onmessage=e=>resolve(e.data);worker.postMessage({rows:band,index:id()-1})});latest=res.med;clear();node('article','断面 '+id()+' · 中位 '+res.med+' · 最高点号 '+res.peak+' · 高差 '+(res.med-baseHeight));report('已重算')}const actions=[loadBand,calc,()=>{baseHeight=latest||0;report('钉选基准 '+baseHeight)}];function boot(){loadBand()}
window.addEventListener('DOMContentLoaded',async()=>{
  try{await boot();for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
    document.body.dataset.ready='busy';
    try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
  };document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});

