const max=140;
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
let reeds=rows(n,i=>i%17-8),initial=[...reeds];function paint(){clear();reeds.forEach((v,j)=>{let label=node('label',(j+1)+' · '+(j%2?'拉':'推'));let e=node('input','',label);e.value=v;e.className='reed';e.onfocus=()=>item.value=j+1;e.onchange=()=>{reeds[j]=Number(e.value);paint()}});report('簧片册')}const actions=[paint,()=>{reeds[id()-1]=Number(val());paint()},()=>{let i=(id()-1)&~1;report('推 '+initial[i]+' 拉 '+initial[i+1]+' 差 '+(initial[i]-initial[i+1]))}];function boot(){paint()}
window.addEventListener('DOMContentLoaded',async()=>{
  try{await boot();for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
    document.body.dataset.ready='busy';
    try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
  };document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});

