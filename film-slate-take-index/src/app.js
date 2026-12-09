const max=40;
const $=s=>document.querySelector(s),view=$('#view'),item=$('#item'),valueBox=$('#value');
const params=new URLSearchParams(location.search);
const n=Math.min(max,Math.max(1,Math.trunc(Number(params.get('size'))||max)));
const rows=(count,fn)=>Array.from({length:count},(_,j)=>fn(j+1));
const id=()=>Math.max(1,Math.min(n,Math.trunc(Number(item.value))||1)),val=()=>valueBox.value;
const report=t=>{$('#status').textContent=String(t)};
const clear=()=>view.replaceChildren();
const node=(tag,text,parent=view)=>{const e=document.createElement(tag);e.textContent=text;parent.append(e);return e};
// 只按相对路径读取单个资源；调用方决定读什么，杜绝整包拉取
const read=async k=>{const r=await fetch('data/'+encodeURIComponent(k)+'.json',{cache:'no-store'});if(!r.ok)throw Error('无法读取 '+k);return r.json()};
// 标记绑定具体条次：同板号在不同拍摄日、不同条次之间互不影响
const keyOf=r=>r.日+'#'+r.条;
let matches=[],selected=new Set();
item.max=n;$('#scale').textContent='当前规模 '+n;
performance.setResourceTimingBufferSize(5000);

// 按日浏览：只请求该拍摄日这一份日表正文，等该日条次可选后再渲染
async function openDay(){
  const d=id();
  const list=await read(d);
  paint(list);
}

// 跨日追查同一板号：只读板号索引（命中位置，不含日表正文），列出命中的日期与条号
async function traceBoard(){
  const index=await read('board-index');
  const hits=index[val()]??[];
  paint(hits.filter(p=>p.d<=n).map(p=>({日:p.d,板:val(),条:p.t})));
}

function paint(list){
  clear();
  matches=list;
  for(const r of list){
    const b=node('button','日 '+r.日+' · '+r.板+' · 条 '+r.条+(selected.has(keyOf(r))?' 入选':''));
    b.onclick=()=>{selected.add(keyOf(r));paint(matches)};
  }
  report('共 '+list.length+' 条');
}

const actions=[openDay,traceBoard,()=>{if(matches[0]){selected.add(keyOf(matches[0]));paint(matches)}}];
function boot(){valueBox.value='山门';report('可按板号追查')}

window.addEventListener('DOMContentLoaded',async()=>{
  try{
    await boot();
    for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
      document.body.dataset.ready='busy';
      try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
    };
    document.body.dataset.ready='yes';
  }catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});
