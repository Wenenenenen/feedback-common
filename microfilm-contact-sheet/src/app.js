const max=64;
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
let selected=1;async function picture(i,side){let r=await fetch('data/'+i+'.bin',{cache:'no-store'});let b=new Uint8Array(await r.arrayBuffer());let c=node('canvas','');c.width=c.height=side;let g=c.getContext('2d');for(let y=0;y<side;y++)for(let x=0;x<side;x++){let v=b[Math.floor(y*64/side)*64+Math.floor(x*64/side)];g.fillStyle='rgb('+v+' '+v+' '+v+')';g.fillRect(x,y,1,1)}c.title='格 '+i;c.onclick=()=>{selected=i;item.value=i;report('选择 '+i)}}async function sheet(){clear();selected=1;await Promise.all(rows(n,i=>picture(i,16)));report('印样 · 当前 '+selected)}const actions=[sheet,async()=>{clear();selected=id();await picture(selected,64);report('原格 '+selected)},sheet];function boot(){report('胶卷已装入')}
window.addEventListener('DOMContentLoaded',async()=>{
  try{await boot();for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
    document.body.dataset.ready='busy';
    try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
  };document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});

