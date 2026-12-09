const max=96;
const $=s=>document.querySelector(s),view=$('#view'),item=$('#item'),valueBox=$('#value');
const params=new URLSearchParams(location.search);
const n=Math.min(max,Math.max(1,Math.trunc(Number(params.get('size'))||max)));
const rows=(count,fn)=>Array.from({length:count},(_,j)=>fn(j+1));
const id=()=>Math.max(1,Math.min(n,Math.trunc(Number(item.value))||1)),val=()=>valueBox.value;
const report=t=>{$('#status').textContent=String(t)};
const clear=()=>view.replaceChildren();
const node=(tag,text,parent=view)=>{const e=document.createElement(tag);e.textContent=text;parent.append(e);return e};
item.max=n;$('#scale').textContent='当前规模 '+n;
performance.setResourceTimingBufferSize(5000);
// 针位按绣框编号分别保存，互不相同
const marks=new Map();
// 针格固定 256×256；预览画布 64×64。96 框加一只放大镜共 96*64*64+256*256=458752 像素，低于 80 万预算
const GRID=256,PREVIEW=64;
const markOf=k=>{const m=marks.get(k);if(!m)return null;const [x,y]=m.split(',').map(Number);return Number.isFinite(x)&&Number.isFinite(y)?[x,y]:null};
function draw(k,size,css){
  let c=node('canvas','');c.width=c.height=size;c.style.width=c.style.height=css+'px';
  let g=c.getContext('2d');
  const s=size/GRID,cell=v=>Math.max(1,Math.round(v*s));
  g.fillStyle='hsl('+k*21+' 40% 75%)';g.fillRect(0,0,size,size);
  g.fillStyle='#382438';
  for(let y=0;y<GRID;y+=8)g.fillRect(Math.round((y*7+k)%GRID*s),Math.round(y*s),cell(4),cell(3));
  g.font=Math.max(9,Math.round(10*s))+'px sans-serif';g.fillText('#'+k,5,Math.round(15*s)+4);
  const p=markOf(k);
  if(p){g.fillStyle='#c2185b';g.fillRect(Math.round(p[0]*s),Math.round(p[1]*s),cell(6),cell(6))}
  return c
}
function rack(){clear();rows(n,i=>draw(i,PREVIEW,64));report('绷架 '+n)}
const actions=[
  rack,
  ()=>{rack();draw(id(),GRID,GRID);report('放大 '+id()+' · '+(marks.get(id())||'无标记'))},
  ()=>{marks.set(id(),val());actions[1]()}
];
function boot(){report('针位以横格,纵格填写')}
window.addEventListener('DOMContentLoaded',async()=>{
  try{await boot();for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
    document.body.dataset.ready='busy';
    try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
  };document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});
