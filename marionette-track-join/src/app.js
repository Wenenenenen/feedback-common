const max=32;
const $=s=>document.querySelector(s),view=$('#view'),item=$('#item'),valueBox=$('#value');
const params=new URLSearchParams(location.search);
const n=Math.min(max,Math.max(1,Math.trunc(Number(params.get('size'))||max)));
const id=()=>Math.max(1,Math.min(n,Math.trunc(Number(item.value))||1));
const report=t=>{$('#status').textContent=String(t)};
const clear=()=>view.replaceChildren();
const node=(tag,text,parent=view)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=String(text);parent.append(e);return e};

// 母谱正文按手缓存：整个页面使用期间每只手只在首次需要时传输一次。
const scores=new Map();
function read(hand){
  if(!scores.has(hand)){
    const p=fetch('data/'+encodeURIComponent(hand)+'.json').then(r=>{
      if(!r.ok)throw Error('无法读取 '+hand);
      return r.json();
    });
    scores.set(hand,p);
    p.catch(()=>{if(scores.get(hand)===p)scores.delete(hand)});
  }
  return scores.get(hand);
}
const loadBoth=()=>Promise.all([read('左'),read('右')]);

// 把第 k 段的左右手记录按拍合并，同一拍位保留两只手的全部动作。
function beatMap(a,b,k){
  const byBeat=new Map();
  const add=(hand,rows)=>{
    for(const x of rows||[]){
      const key=String(x.拍);
      if(!byBeat.has(key))byBeat.set(key,{拍:x.拍,左:[],右:[]});
      byBeat.get(key)[hand].push(x.线);
    }
  };
  add('左',a[k-1]);
  add('右',b[k-1]);
  return [...byBeat.values()].sort((x,y)=>{
    const p=Number(x.拍),q=Number(y.拍);
    return Number.isFinite(p)&&Number.isFinite(q)?p-q:0;
  });
}

function renderBeats(beats,parent){
  const list=node('ol','',parent);
  list.className='beats';
  for(const b of beats){
    const li=node('li','',list);
    li.dataset.beat=String(b.拍);
    const label=node('span','拍 '+b.拍,li);
    label.className='beat';
    for(const hand of ['左','右'])for(const line of b[hand]){
      const s=node('span',line,li);
      s.className='line';
      s.dataset.hand=hand;
    }
  }
  return list;
}

async function merge(){
  const [a,b]=await loadBoth();
  clear();
  for(let k=1;k<=n;k++){
    const art=node('article','');
    art.dataset.segment=String(k);
    node('h2','第 '+k+' 段',art);
    renderBeats(beatMap(a,b,k),art);
  }
  report('合排完成');
}

async function solo(){
  const k=id(),[a,b]=await loadBoth();
  clear();
  const art=node('article','');
  art.dataset.segment=String(k);
  art.dataset.solo=String(k);
  node('h2','独奏 · 第 '+k+' 段',art);
  renderBeats(beatMap(a,b,k),art);
  report('独奏 第 '+k+' 段');
}

item.max=n;$('#scale').textContent='当前规模 '+n;
performance.setResourceTimingBufferSize(5000);
const actions=[async()=>{await loadBoth();report('谱已到')},merge,solo];
function boot(){report('等待合排')}
window.addEventListener('DOMContentLoaded',async()=>{
  try{await boot();for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
    document.body.dataset.ready='busy';
    try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
  };document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});
