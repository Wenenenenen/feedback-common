const max=40;
const $=s=>document.querySelector(s),view=$('#view'),item=$('#item'),valueBox=$('#value');
const params=new URLSearchParams(location.search);
const n=Math.min(max,Math.max(1,Math.trunc(Number(params.get('size'))||max)));
const rows=(count,fn)=>Array.from({length:count},(_,j)=>fn(j+1));
const id=()=>Math.max(1,Math.min(n,Math.trunc(Number(item.value))||1)),val=()=>valueBox.value;
const report=t=>{$('#status').textContent=String(t)};
const clear=()=>view.replaceChildren();
const node=(tag,text,parent=view)=>{const e=document.createElement(tag);e.textContent=text;parent.append(e);return e};
const read=async k=>{const r=await fetch('data/'+encodeURIComponent(k)+'.json',{cache:'no-store'});if(!r.ok)throw Error('无法读取 '+k);return r.json()};
const rubbing=i=>i*71%97;
item.max=n;$('#scale').textContent='当前规模 '+n;
performance.setResourceTimingBufferSize(5000);

// 勾选队列：Set 按插入顺序遍历，删除后重新勾选自然排到队尾
const picks=new Set();
let mode='board';

function board(){
  mode='board';
  clear();
  rows(n,i=>node('p',(picks.has(i)?'☑ ':'□ ')+i+' 号碑 · 拓文 '+rubbing(i)));
  report('核对页');
}

// 印单只含当前勾选项，按勾选先后排列；同步重建，屏幕与打印媒体共用同一 DOM
function paper(){
  mode='paper';
  renderPaper();
}

function renderPaper(){
  clear();
  let page=1;
  for(const i of picks){
    node('article','第 '+(page++)+' 页 · 碑 '+i+' · 拓文 '+rubbing(i)).className='sheet';
  }
  report(picks.size?'印单预览 · '+picks.size+' 张':'印单预览 · 未勾选碑面');
}

// 状态变更与渲染在同一个同步任务内完成，无异步间隙，快速连点不会出现陈旧布局
function toggle(){
  const i=id();
  if(picks.has(i))picks.delete(i);else picks.add(i);
  if(mode==='paper')renderPaper();else board();
}

const actions=[board,toggle,paper];
function boot(){board()}
window.addEventListener('DOMContentLoaded',async()=>{
  try{await boot();for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
    document.body.dataset.ready='busy';
    try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
  };document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});
