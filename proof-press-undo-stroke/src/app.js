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
let hist=JSON.parse(localStorage.getItem('印版')||'["'+'0'.repeat(4096)+'"]'),cursor=hist.length-1;function paint(){clear();let c=node('canvas','');c.width=c.height=64;c.style.width='256px';c.style.imageRendering='pixelated';let g=c.getContext('2d');Array.from(hist[cursor]).forEach((v,j)=>{g.fillStyle=v==='0'?'#f0e8ca':'#384046';g.fillRect(j%64,j>>6,1,1)});report('当前步 '+cursor)}const actions=[()=>{for(let k=0;k<id();k++){let a=hist[cursor].split('');let p=(cursor*71)%4089;a.fill('1',p,p+8);hist.push(a.join(''));cursor++}localStorage.setItem('印版',JSON.stringify(hist));paint()},()=>{cursor=Math.max(0,cursor-1);paint()},()=>{report('待重印 '+cursor)}];function boot(){paint()}
window.addEventListener('DOMContentLoaded',async()=>{
  try{await boot();for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
    document.body.dataset.ready='busy';
    try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
  };document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});

