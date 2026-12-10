const max=72;
const $=s=>document.querySelector(s),view=$('#view'),item=$('#item'),valueBox=$('#value');
const params=new URLSearchParams(location.search);
const n=Math.min(max,Math.max(1,Math.trunc(Number(params.get('size'))||max)));
const id=()=>Math.max(1,Math.min(n,Math.trunc(Number(item.value))||1)),val=()=>valueBox.value;
const report=t=>{$('#status').textContent=String(t)};
const clear=()=>view.replaceChildren();
const node=(tag,text,parent=view)=>{const e=document.createElement(tag);e.textContent=text;parent.append(e);return e};
item.max=n;$('#scale').textContent='当前规模 '+n;
performance.setResourceTimingBufferSize(5000);

// 底片/字幕各一片，缓存与在途请求都按文件名去重：同一份叠片数据整个会话最多请求一次。
const cache=new Map(),inflight=new Map();
const read=async k=>{
  if(cache.has(k))return cache.get(k);
  if(inflight.has(k))return inflight.get(k);
  const p=fetch('data/'+encodeURIComponent(k)+'.json',{cache:'no-store'})
    .then(async r=>{if(!r.ok)throw Error('无法读取 '+k);const data=await r.json();cache.set(k,data);return data})
    .finally(()=>inflight.delete(k));
  inflight.set(k,p);
  return p;
};

let last,held;
// 每次滑杆操作使用独立世代号：只有最新一次操作的结果可以渲染，迟到的旧响应一律丢弃。
let generation=0;
async function expose(k,token){
  const a=await Promise.all(['底','字'].map(s=>read(s+k)));
  if(token!==generation)return a; // 已有更新的操作，本次结果不得上屏
  last=a;
  clear();
  node('article',a.map(x=>x.片号).join(' + ')+' · '+(a[0].亮度+a[1].亮度)/2);
  report('曝光 '+k);
  return a;
}

// 一次完整滑杆操作的合并策略：经过的中间刻度只记录目标，不发请求；
// 首个刻度立即加载一对（前缘），操作结束后再加载最终刻度一对（尾缘），全程至多 4 个请求。
function sweepTo(target){
  const token=++generation;
  let leading=null;
  for(let k=1;k<=target;k++){
    if(k===1)leading=expose(1,token);
    else item.value=String(k); // 模拟滑杆逐刻度移动：仅更新选中刻度
  }
  const tail=target===1?leading:expose(target,token);
  return Promise.all([leading,tail]);
}

const actions=[
  ()=>sweepTo(id()),
  ()=>{held=last?.[0];report('已固定 '+(held?.片号||''))},
  ()=>{if(held&&last){clear();node('article',held.片号+' + '+last[1].片号)}}
];
function boot(){report('请选择亮度刻度')}

window.addEventListener('DOMContentLoaded',async()=>{
  try{await boot();for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
    document.body.dataset.ready='busy';
    try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
  };document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});
