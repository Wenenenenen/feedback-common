const max=720,draftKey='排座草稿',budget=1024;
const $=s=>document.querySelector(s),view=$('#view'),item=$('#item'),valueBox=$('#value');
const params=new URLSearchParams(location.search);
const n=Math.min(max,Math.max(1,Math.trunc(Number(params.get('size'))||max)));
const id=()=>Math.max(1,Math.min(n,Math.trunc(Number(item.value))||1)),val=()=>valueBox.value;
const report=t=>{$('#status').textContent=String(t)};
const clear=()=>view.replaceChildren();
const node=(tag,text,parent=view)=>{const e=document.createElement(tag);e.textContent=text;parent.append(e);return e};
const read=async k=>{const r=await fetch('data/'+encodeURIComponent(k)+'.json',{cache:'no-store'});if(!r.ok)throw Error('无法读取 '+k);return r.json()};
item.max=n;$('#scale').textContent='当前规模 '+n;
performance.setResourceTimingBufferSize(5000);
const base=i=>'第'+i+'席';
// 每座一条独立编辑链:hist[座位号]=[历代名牌, 游标];游标为 0 即默认名牌,游标之后是可重做的记录
let hist={};
try{
  const saved=JSON.parse(localStorage.getItem(draftKey)||'{}');
  if(Array.isArray(saved))saved.forEach((v,j)=>{if(v!==base(j+1))hist[j+1]=[[String(v)],1]});// 兼容旧版整图草稿
  else for(const k in saved)hist[k]=[saved[k][0].map(String),saved[k][1]|0];
}catch(err){console.error(err)}
const current=i=>{const e=hist[i];return e&&e[1]>0?e[0][e[1]-1]:base(i)};
const utf8=s=>new TextEncoder().encode(s).length;
function persist(){// 草稿键值 UTF-8 总量须 ≤1KiB;超限时先裁游标后的失效记录,再裁各链最旧的撤回记录
  for(const k in hist)if(!hist[k][0].length)delete hist[k];
  while(utf8(draftKey+JSON.stringify(hist))>budget){
    let cut='',tail=0;
    for(const k in hist){const t=hist[k][0].length-hist[k][1];if(t>tail){cut=k;tail=t}}
    if(cut){hist[cut][0].length=hist[cut][1];continue}
    let old='',deep=1;
    for(const k in hist)if(hist[k][1]>deep){old=k;deep=hist[k][1]}
    if(old){hist[old][0].shift();hist[old][1]--;continue}
    return false;
  }
  localStorage.setItem(draftKey,JSON.stringify(hist));
  return true;
}
function paint(){
  clear();
  for(let j=1;j<=n;j++){const e=hist[j];node('span',j+' · '+current(j)+(e&&e[1]?'〔可撤'+e[1]+(e[0].length>e[1]?'/可重做'+(e[0].length-e[1]):'')+'〕':'')+' ')}
  report('座图 '+n+' 席,草稿 '+utf8(JSON.stringify(hist))+' 字节(上限 '+(budget-utf8(draftKey))+' )');
}
const edit=()=>{
  const i=id(),v=val();
  if(v===current(i)){report('第'+i+'席名牌未变化');return}
  const backup=JSON.stringify(hist),e=hist[i]||(hist[i]=[[],0]);
  e[0].length=e[1];e[0].push(v);e[1]++;// 新改动切断撤销点之后的失效记录
  if(!persist()){hist=JSON.parse(backup);paint();report('第'+i+'席换牌超出 1KiB 草稿上限,未保存');return}
  paint();report('第'+i+'席更名为「'+v+'」,可撤回 '+e[1]+' 步');
};
const undo=()=>{
  const i=id(),e=hist[i];
  if(!e||!e[1]){report('第'+i+'席没有可撤回的换牌');return}
  e[1]--;persist();paint();
  report('第'+i+'席恢复为「'+current(i)+'」,还可撤回 '+e[1]+' 步、可重做 '+(e[0].length-e[1])+' 步');
};
const redo=()=>{
  const i=id(),e=hist[i];
  if(!e||e[1]>=e[0].length){report('第'+i+'席没有可重做的换牌');return}
  e[1]++;persist();paint();
  report('第'+i+'席重做回「'+current(i)+'」');
};
const actions=[paint,edit,undo,redo];
function boot(){paint()}
window.addEventListener('DOMContentLoaded',async()=>{
  try{await boot();for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
    document.body.dataset.ready='busy';
    try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
  };document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});
