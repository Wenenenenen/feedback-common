const max=72,SIDE=64,CELLS=SIDE*SIDE,KEY='印版';
const $=s=>document.querySelector(s),view=$('#view'),item=$('#item');
const params=new URLSearchParams(location.search);
const n=Math.min(max,Math.max(1,Math.trunc(Number(params.get('size'))||max)));
const id=()=>Math.max(1,Math.min(n,Math.trunc(Number(item.value))||1));
const report=t=>{$('#status').textContent=String(t)};
const clear=()=>view.replaceChildren();
const node=(tag,text,parent=view)=>{const e=document.createElement(tag);e.textContent=text;parent.append(e);return e};

// 印版本身按位压缩存成 base64（64×64=4096 位=512 字节），历史只存每一步变动的墨格。
const toB64=bytes=>{let s='';for(let i=0;i<bytes.length;i++)s+=String.fromCharCode(bytes[i]);return btoa(s)};
const fromB64=s=>{const bin=atob(s),out=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)out[i]=bin.charCodeAt(i);return out};
const pack=bits=>{const out=new Uint8Array(CELLS>>3);for(let i=0;i<CELLS;i++)if(bits[i])out[i>>3]|=1<<(i&7);return out};
const unpack=s=>{const src=fromB64(s);if(src.length!==(CELLS>>3))return null;const bits=new Uint8Array(CELLS);for(let i=0;i<CELLS;i++)bits[i]=(src[i>>3]>>(i&7))&1;return bits};

// 唯一持久状态：baseBits 为空版，history[j] 是从第 j 步到第 j+1 步的墨格差异 [格号, 旧值, 新值]。
// cursor 恒等于 history.length，因此持久数据里只会有从空版到当前步这一条有效路径。
let baseBits=new Uint8Array(CELLS),bits=new Uint8Array(CELLS),history=[],cursor=0;
const saveState=()=>localStorage.setItem(KEY,JSON.stringify({v:1,p:toB64(pack(baseBits)),h:history}));
function restore(){
  let raw=null;
  try{raw=localStorage.getItem(KEY)}catch(err){return true}
  if(raw==null)return true;
  let data=null;
  try{data=JSON.parse(raw)}catch(err){return false}
  if(Array.isArray(data)){
    if(!restoreLegacy(data))return false;
    saveState();return true;
  }
  if(!data||data.v!==1||typeof data.p!=='string'||!Array.isArray(data.h))return false;
  const base=unpack(data.p);
  if(!base)return false;
  const work=base.slice(),hist=[];
  for(const step of data.h){
    if(!Array.isArray(step))return false;
    const cells=[];
    for(const e of step){
      if(!Array.isArray(e)||e.length!==3)return false;
      const i=Number(e[0]),old=Number(e[1]),neu=Number(e[2]);
      if(!Number.isInteger(i)||i<0||i>=CELLS||(old!==0&&old!==1)||(neu!==0&&neu!==1))return false;
      cells.push([i,old,neu]);work[i]=neu;
    }
    hist.push(cells);
  }
  baseBits=base;bits=work;history=hist;cursor=hist.length;
  return true;
}

// 旧版把整块版逐帧存成 ["0101…", …]；载入时换算成同一套差异表示，随后只写紧凑格式。
function restoreLegacy(snaps){
  const frames=[];
  for(const s of snaps){
    if(typeof s!=='string'||s.length!==CELLS)return false;
    const frame=new Uint8Array(CELLS);
    for(let i=0;i<CELLS;i++){
      const ch=s[i];
      if(ch!=='0'&&ch!=='1')return false;
      frame[i]=ch==='1'?1:0;
    }
    frames.push(frame);
  }
  if(!frames.length)return false;
  const base=frames[0].slice(),work=base.slice(),hist=[];
  for(let j=1;j<frames.length;j++){
    const step=[];
    for(let i=0;i<CELLS;i++){
      const old=work[i],neu=frames[j][i];
      if(old!==neu){step.push([i,old,neu]);work[i]=neu}
    }
    hist.push(step);
  }
  baseBits=base;bits=work;history=hist;cursor=hist.length;
  return true;
}

function paint(){
  clear();
  const c=node('canvas','');
  c.width=c.height=SIDE;
  c.style.width='256px';
  c.style.imageRendering='pixelated';
  const g=c.getContext('2d');
  for(let i=0;i<CELLS;i++){
    g.fillStyle=bits[i]?'#384046':'#f0e8ca';
    g.fillRect(i%SIDE,i>>6,1,1);
  }
  report('当前步 '+cursor);
}

// 滚印一步：当前步号决定这一行墨格的位置，因此同一组动作从空版重走结果总是相同。
function advance(){
  if(cursor>=n)return false;
  const start=(cursor*71)%4089;
  const step=[];
  for(let i=start;i<start+8;i++){
    if(bits[i]!==1){step.push([i,bits[i],1]);bits[i]=1}
  }
  history.push(step);cursor++;
  return true;
}

// 滚印至所选步：只补到目标步号为止；已在目标步或更后面时不改动画面。
function stampTo(target){
  const goal=Math.max(1,Math.min(n,Math.trunc(Number(target))||1));
  while(cursor<goal&&advance()){}
  saveState();paint();
}

function undoStep(){
  if(cursor===0){paint();return}
  const step=history.pop();
  for(const [i,old] of step)bits[i]=old;
  cursor--;
  saveState();paint();
}

const actions=[()=>stampTo(id()),()=>undoStep(),()=>{advance();saveState();paint()}];
function boot(){
  const loaded=restore();
  if(!loaded){baseBits=new Uint8Array(CELLS);bits=new Uint8Array(CELLS);history=[];cursor=0;saveState()}
  item.max=n;$('#scale').textContent='当前规模 '+n;paint();
}
window.addEventListener('DOMContentLoaded',async()=>{
  performance.setResourceTimingBufferSize(5000);
  try{await boot();for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
    document.body.dataset.ready='busy';
    try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
  };document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});
