const max=72;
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
let pieces=[],colors=rows(n,i=>'hsl('+i*49+' 58% 45%)');
// 只把指定部件的绘图面整面清除后重描，其余部件画布原样保留
function paintPiece(j){
  const g=pieces[j].getContext('2d');
  g.clearRect(0,0,96,96);
  g.fillStyle=colors[j];
  g.fillRect(j*8%60,j*6%55,32,35);
}
function stage(){
  clear();
  const st=node('div','');
  st.style.cssText='position:relative;height:112px';
  pieces=rows(n,i=>{
    const c=node('canvas','',st);
    c.className='part';
    c.width=c.height=96;
    // 重叠区始终按编号从小到大叠放：编号小的在下层
    c.style.cssText='position:absolute;left:0;top:0;z-index:'+i;
    return c;
  });
  pieces.forEach((_,j)=>paintPiece(j));
  report('已铺开 '+n+' 件');
}
// 调色只改变该部件：仅这一块画布被擦除重画，其他部件与留样均不受影响
function recolor(){
  const k=id()-1;
  colors[k]=val();
  paintPiece(k);
  report('调色 '+id());
}
// 合成留样：按编号从小到大依次叠放，把当前影人状态烤进一块独立快照画布
function snapshot(){
  const c=node('canvas','');
  c.width=c.height=96;
  c.className='sample';
  c.style.cssText='position:relative;margin:4px';
  const g=c.getContext('2d');
  pieces.forEach(p=>g.drawImage(p,0,0));
  report('已留样');
}
const actions=[stage,recolor,snapshot];
function boot(){stage();valueBox.value='#b64636'}
window.addEventListener('DOMContentLoaded',async()=>{
  try{await boot();for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
    document.body.dataset.ready='busy';
    try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
  };document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});
