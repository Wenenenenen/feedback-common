const max=48;
const $=s=>document.querySelector(s),view=$('#view'),item=$('#item'),valueBox=$('#value');
const params=new URLSearchParams(location.search);
const n=Math.min(max,Math.max(1,Math.trunc(Number(params.get('size'))||max)));
const rows=(count,fn)=>Array.from({length:count},(_,j)=>fn(j+1));
const id=()=>Math.max(1,Math.min(n,Math.trunc(Number(item.value))||1)),val=()=>valueBox.value;
const keyOf=i=>'data/'+i+'.json';
const report=t=>{$('#status').textContent=String(t)};
const clear=()=>view.replaceChildren();
const node=(tag,text,parent=view)=>{const e=document.createElement(tag);e.textContent=text;parent.append(e);return e};
const read=async k=>{const r=await fetch(encodeURIComponent(k),{cache:'no-store'});if(!r.ok)throw Error('无法读取 '+k);return r.json()};
item.max=n;$('#scale').textContent='当前规模 '+n;
performance.setResourceTimingBufferSize(5000);
let bag;
// 只把当前夹号装入离线袋：CacheStorage 以 URL 为主键，重复装袋会原地覆盖，
// 因此同一站点同一夹的标本正文在缓存中始终只保留一份。
async function pack(){
  const key=keyOf(id());
  await bag.add(key);
  report('当前夹已装袋 '+id());
}
// 离线翻查只查袋内缓存；袋外的夹必须在页面中明确提示未携带。
async function inspect(){
  clear();
  const key=keyOf(id());
  const resp=await bag.match(key);
  if(!resp){
    node('article','标本夹 '+id()+' 未携带（不在离线袋中，断网无法翻查）');
    report('未携带');
    return;
  }
  const d=await resp.json();
  node('article',d.夹号+' · '+d.采集地+' · '+d.叶序.join(' '));
  report('离线袋');
}
// 只取出当前夹，bag.delete 仅移除该夹号对应的一份缓存，不影响袋内其他夹。
async function unpack(){
  const key=keyOf(id());
  await bag.delete(key);
  report('已取出 '+id());
}
const actions=[pack,inspect,unpack];
async function boot(){
  bag=await caches.open('标本袋');
  if('serviceWorker' in navigator){
    try{await navigator.serviceWorker.register('sw.js')}catch(err){console.error(err)}
  }
  report('标本架已装入');
}
window.addEventListener('DOMContentLoaded',async()=>{
  try{await boot();for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
    document.body.dataset.ready='busy';
    try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
  };document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});
