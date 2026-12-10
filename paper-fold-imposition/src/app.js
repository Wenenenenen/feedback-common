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
let side='长边';function spread(i,back){let f=node('iframe','');f.title='纸 '+i+(back?' 背':' 正');let p=4*n-(2*i-2),q=2*i-1;let pair=back?[q+1,p-1]:[p,q];if(side==='短边')pair.reverse();f.srcdoc='<body style="font:24px serif">'+pair.join(' ｜ ')+' · 书脊左</body>'}function paint(){clear();rows(n,i=>{node('b','第 '+i+' 张');spread(i,false);spread(i,true)});report(side)}const actions=[paint,()=>{paint();view.querySelectorAll('iframe')[(id()-1)*2].scrollIntoView();report('印张 '+id())},()=>{side=side==='长边'?'短边':'长边';paint()}];function boot(){report('选印张看正背面')}
window.addEventListener('DOMContentLoaded',async()=>{
  try{await boot();for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
    document.body.dataset.ready='busy';
    try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
  };document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});

