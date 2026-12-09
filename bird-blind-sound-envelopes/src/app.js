const max=48;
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
let sounds=[],mark='',audio;function draw(i){let a=sounds[i-1],c=node('canvas','');c.width=128;c.height=48;let g=c.getContext('2d');g.fillStyle='#527c68';for(let k=0;k<32;k++){let h=Math.max(...Array.from(a.slice(k*128,(k+1)*128),Math.abs))/1000;g.fillRect(k*4,24-h,3,h*2)}c.title='声段 '+i;c.onclick=()=>{item.value=i;report('选中 '+i+' · 峰点 '+mark)}}async function album(){sounds=await Promise.all(rows(n,async i=>new Int16Array(await(await fetch('data/'+i+'.bin',{cache:'no-store'})).arrayBuffer())));clear();rows(n,i=>draw(i));report('波形册')}const actions=[album,async()=>{if(!sounds.length)await album();audio??=new AudioContext();await audio.resume();let b=audio.createBuffer(1,4096,8000);b.copyToChannel(Float32Array.from(sounds[id()-1],x=>x/32768),0);let s=audio.createBufferSource();s.buffer=b;s.connect(audio.destination);s.start();report('试听 '+id()+' · 峰点 '+mark)},()=>{mark=val();report('标记 '+id()+' · '+mark)}];function boot(){report('每段含 32 个区间')}
window.addEventListener('DOMContentLoaded',async()=>{
  try{await boot();for(let i=0;i<actions.length;i++)$('#b'+(i+1)).onclick=async()=>{
    document.body.dataset.ready='busy';
    try{await actions[i]();document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
  };document.body.dataset.ready='yes'}catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});

