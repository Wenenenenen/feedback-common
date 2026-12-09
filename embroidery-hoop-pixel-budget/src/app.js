const max=96;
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
let mark='';function draw(k,size,css){let c=node('canvas','');c.width=c.height=size;c.style.width=css+'px';let g=c.getContext('2d');g.fillStyle='hsl('+k*21+' 40% 75%)';g.fillRect(0,0,size,size);g.fillStyle='#382438';for(let y=0;y<256;y+=8)g.fillRect((y*7+k)%256,y,4,3);g.fillText('#'+k,5,15);if(mark){let [x,y]=mark.split(',').map(Number);g.fillRect(x,y,6,6)}return c}function rack(){clear();rows(n,i=>draw(i,256,64));report('绷架 '+n)}const actions=[rack,()=>{rack();draw(id(),256,256);report('放大 '+id()+' · '+mark)},()=>{mark=val();actions[1]()}];function boot(){report('针位以横格,纵格填写')}
window.addEventListener('DOMContentLoaded',async()=>{
  try{await boot();for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
    document.body.dataset.ready='busy';
    try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
  };document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});

