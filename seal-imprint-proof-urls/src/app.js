const max=36;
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
let latest='',held='',current=1,serial=0;function make(k){let svg='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><rect width="96" height="96" rx="8" fill="#9e3630"/><path d="M10 '+(15+k%60)+'h76M48 12v72" stroke="white" stroke-width="5"/><text x="8" y="88" fill="white">'+k+'</text></svg>';return URL.createObjectURL(new Blob([svg],{type:'image/svg+xml'}))}async function show(url,k){clear();let img=node('img','');img.width=160;img.src=url;await img.decode();report('印号 '+k)}const actions=[async()=>{for(let i=1;i<=id();i++){current=++serial;latest=make(current);await show(latest,current)}},()=>{held=latest;report('钉选 '+current)},async()=>{if(held)await show(held,current)}];async function boot(){latest=make(current);await show(latest,current);let b=node('button','清掉钉选',document.querySelector('header'));b.onclick=()=>{held='';report('已清钉选')}}
window.addEventListener('DOMContentLoaded',async()=>{
  try{await boot();for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
    document.body.dataset.ready='busy';
    try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
  };document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});

