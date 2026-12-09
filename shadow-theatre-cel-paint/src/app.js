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
let pieces=[],colors=rows(n,i=>'hsl('+i*49+' 58% 45%)');function draw(){pieces.forEach((c,j)=>{let g=c.getContext('2d');g.clearRect(0,0,96,96);g.fillStyle=colors[j];g.fillRect(j*8%60,j*6%55,32,35)})}function stage(){clear();let st=node('div','');st.style.cssText='position:relative;height:112px';pieces=rows(n,i=>{let c=node('canvas','',st);c.className='part';c.width=c.height=96;c.style.cssText='position:absolute;left:0;top:0';return c});draw();report('已铺开 '+n+' 件')}const actions=[stage,()=>{colors[id()-1]=val();draw();report('调色 '+id())},()=>{let c=node('canvas','');c.width=c.height=96;let g=c.getContext('2d');[...pieces].reverse().forEach(p=>g.drawImage(p,0,0));report('已留样')}];function boot(){stage();valueBox.value='#b64636'}
window.addEventListener('DOMContentLoaded',async()=>{
  try{await boot();for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
    document.body.dataset.ready='busy';
    try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
  };document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});

