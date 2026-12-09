const max=48;
const $=s=>document.querySelector(s),view=$('#view'),item=$('#item');
const params=new URLSearchParams(location.search);
const n=Math.min(max,Math.max(1,Math.trunc(Number(params.get('size'))||max)));
const report=t=>{$('#status').textContent=String(t)};
const clear=()=>view.replaceChildren();
const node=(tag,text,parent=view)=>{const e=document.createElement(tag);e.textContent=text;parent.append(e);return e};

// 页数据缓存：键为「帖号+侧」（如 24左）。内容未变且已缓存的页不再发起请求；
// 同一页的并发读取共用同一个在途 Promise，首次查看一帖最多请求左右各一份。
const pageCache=new Map();
const pageInflight=new Map();
const dataUrl=key=>'data/'+encodeURIComponent(key)+'.json';
async function readPage(key){
  if(pageCache.has(key))return pageCache.get(key);
  const pending=pageInflight.get(key);
  if(pending)return pending;
  const job=fetch(dataUrl(key),{cache:'no-store'}).then(r=>{
    if(!r.ok)throw Error('无法读取 '+key);
    return r.json();
  }).then(data=>{
    pageCache.set(key,data);
    pageInflight.delete(key);
    return data;
  }).catch(err=>{
    pageInflight.delete(key);
    throw err;
  });
  pageInflight.set(key,job);
  return job;
}

// 每帖分别记住自己的左右顺序：swapped[i] 为 true 时该帖按 [右页, 左页] 显示。
// 内存表保证换帖、回到目录后保持；localStorage 保证刷新后保持。存储不可用时退化为会话内记忆。
const ORDER_STORE_KEY='folio-twin-spread:order:v1';
const orderPref=new Map();
function loadOrderPref(){
  try{
    const raw=localStorage.getItem(ORDER_STORE_KEY);
    if(!raw)return;
    const obj=JSON.parse(raw);
    if(!obj||typeof obj!=='object')return;
    for(const [k,v] of Object.entries(obj)){
      const i=Math.trunc(Number(k));
      if(Number.isFinite(i)&&i>=1&&i<=max)orderPref.set(i,v===true);
    }
  }catch{/* 存储不可用：仅使用本次会话的内存记忆 */}
}
function saveOrderPref(){
  try{
    const obj={};
    for(const [i,swapped] of orderPref)obj[i]=swapped;
    localStorage.setItem(ORDER_STORE_KEY,JSON.stringify(obj));
  }catch{/* 持久化失败不影响对读 */}
}
loadOrderPref();
const isSwapped=i=>orderPref.get(i)===true;

const id=()=>Math.max(1,Math.min(n,Math.trunc(Number(item.value))||1));
item.max=n;$('#scale').textContent='当前规模 '+n;
performance.setResourceTimingBufferSize(5000);

// 当前视图状态。currentSpread 始终是规范顺序 [{side:'左',data},{side:'右',data}]，
// 显示顺序由该帖独立的 orderPref 决定，因此页号与版记永远对应自身左右页。
let currentId=null;
let currentSpread=null;
let mode='catalog'; // 'catalog' | 'spread'
let openSeq=0;      // 打开代号：只接受最新一次打开的结果，防止慢响应错帖覆盖

function orderedPages(){
  const [left,right]=currentSpread;
  return isSwapped(currentId)?[right,left]:[left,right];
}
function paint(){
  clear();
  if(mode!=='spread'||currentId==null||!currentSpread)return;
  orderedPages().forEach((entry,slot)=>{
    const p=entry.data;
    const article=node('article',p.页号+' 页 · '+p.版记);
    article.dataset.folio=String(currentId);
    article.dataset.side=entry.side;
    article.dataset.slot=String(slot);
  });
  report('双页打样');
}

async function open(){
  const i=id(); // 在发起任何等待前锁定本次打开的帖号
  const seq=++openSeq;
  report('正在读取第 '+i+' 帖…');
  const [leftData,rightData]=await Promise.all([readPage(i+'左'),readPage(i+'右')]);
  if(seq!==openSeq)return; // 已有更新的打开操作，过期结果不得上屏
  currentId=i;
  currentSpread=[{side:'左',data:leftData},{side:'右',data:rightData}];
  mode='spread';
  paint();
}

function swap(){
  if(mode!=='spread'||currentId==null||!currentSpread){report('请先打开书帖');return}
  orderPref.set(currentId,!isSwapped(currentId));
  saveOrderPref();
  paint();
}

function catalog(){
  mode='catalog';
  clear();
  report('目录');
}

function boot(){report('选择书帖')}
const actions=[open,swap,catalog];
window.addEventListener('DOMContentLoaded',async()=>{
  try{await boot();for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
    document.body.dataset.ready='busy';
    try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
  };document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});
