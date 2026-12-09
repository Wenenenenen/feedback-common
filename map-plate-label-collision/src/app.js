const max=360;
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
let labels=[],pos=rows(n,i=>({x:(i-1)%12*64,y:Math.floor((i-1)/12)*32}));function paint(){clear();view.style.position='relative';labels=pos.map((p,j)=>{let e=node('span','地名'+(j+1));e.style.cssText='position:absolute;width:60px;height:28px;background:#dbe8d0;left:'+p.x+'px;top:'+p.y+'px';e.className='place';return e});view.style.height='420px'}function check(){let rects=labels.map(e=>e.getBoundingClientRect()),a=rects[id()-1];rects.forEach((b,j)=>{labels[j].style.background=(j!==id()-1&&a.right>=b.left&&b.right>=a.left&&a.bottom>=b.top&&b.bottom>=a.top)?'#dd9595':'#dbe8d0'});report('已核对')}const actions=[paint,()=>{let [x,y]=val().split(',').map(Number),p=pos[id()-1];p.x+=x||0;p.y+=y||0;labels[id()-1].style.left=p.x+'px';labels[id()-1].style.top=p.y+'px';check()},check];function boot(){paint()}
window.addEventListener('DOMContentLoaded',async()=>{
  try{await boot();for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
    document.body.dataset.ready='busy';
    try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
  };document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});

