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
const lamps=rows(n,i=>({i,addr:i,info:'',bad:false}));function paint(filter=false){clear();lamps.filter(x=>!filter||x.bad).forEach(x=>node('p','灯 '+x.i+' · 地址 '+x.addr+' '+x.info+(x.bad?' · 冲突':'')))}async function audit(){lamps[id()-1].addr=Number(val());let seen=new Set;await Promise.all(lamps.map(async x=>{x.bad=seen.has(x.addr);seen.add(x.addr);x.info=(await read('c'+(Math.abs(x.addr)%8))).说明}));paint();report('核对完成')}const actions=[()=>paint(),audit,()=>paint(true)];function boot(){paint()}
window.addEventListener('DOMContentLoaded',async()=>{
  try{await boot();for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
    document.body.dataset.ready='busy';
    try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
  };document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});

