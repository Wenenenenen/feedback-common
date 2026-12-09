const max=96;
const $=s=>document.querySelector(s),view=$('#view'),item=$('#item'),valueBox=$('#value'),statusBox=$('#status');
const params=new URLSearchParams(location.search);
const n=Math.min(max,Math.max(1,Math.trunc(Number(params.get('size'))||max)));
const rows=(count,fn)=>Array.from({length:count},(_,j)=>fn(j+1));
const selectedId=()=>Math.max(1,Math.min(n,Math.trunc(Number(item.value))||1));
const report=t=>{statusBox.textContent=String(t)};
const el=(tag,cls,text)=>{const e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined&&text!==null)e.textContent=text;return e};

// 通道说明只有八类（c0..c7），按地址对 8 取模归类。
// 同一场核对内每类正文只请求一次：并发核对共享同一个 Promise，
// 改地址后再次核对直接命中缓存，不产生新的 /data/ 请求。
const channelKind=addr=>Math.abs(Number(addr))%8;
const channelCache=new Map(); // kind -> Promise<string>
function readChannel(kind){
  let pending=channelCache.get(kind);
  if(!pending){
    pending=fetch('data/c'+kind+'.json',{cache:'no-store'})
      .then(r=>{if(!r.ok)throw Error('无法读取通道说明 c'+kind);return r.json()})
      .then(data=>{if(!data||typeof data.说明!=='string')throw Error('通道说明 c'+kind+' 内容异常');return data.说明});
    channelCache.set(kind,pending);
    pending.catch(()=>channelCache.delete(kind)); // 失败不缓存，允许下次核对重试
  }
  return pending;
}

item.max=n;
$('#scale').textContent='当前规模 '+n;
performance.setResourceTimingBufferSize(5000);

// 灯位编号固定为 1..n；addr 是场务可改的当前地址。
// 冲突组按“当前精确地址”聚合：同一地址（同一通道号）上的全部灯位构成一个冲突组。
const lamps=rows(n,i=>({i,addr:i,desc:'',group:null,bad:false}));
const state={audited:false,groups:new Map(),conflictGroups:[]};

function buildGroups(){
  const groups=new Map();
  for(const x of lamps){
    let g=groups.get(x.addr);
    if(!g){g={addr:x.addr,kind:channelKind(x.addr),desc:'',members:[]};groups.set(x.addr,g)}
    g.members.push(x);
  }
  const conflictGroups=[...groups.values()].filter(g=>g.members.length>=2);
  for(const g of groups.values()){
    for(const x of g.members){x.group=g.members.length>=2?g:null;x.bad=!!x.group}
  }
  return {groups,conflictGroups};
}

function renderSummary(filter){
  const bar=el('div','summary');
  if(!state.audited){bar.textContent='尚未核对：在上方选择灯位、输入地址后点击「核对地址」。';return bar}
  const involved=new Set(state.conflictGroups.flatMap(g=>g.members.map(x=>x.i))).size;
  if(filter){
    bar.textContent=state.conflictGroups.length
      ? '冲突栏：'+state.conflictGroups.length+' 个冲突组，涉及 '+involved+' 盏灯位（每组全部成员与通道说明已逐盏列出）。'
      : '冲突栏：0 个冲突组，涉及 0 盏灯位。';
    return bar;
  }
  bar.textContent='核对完成：'+state.conflictGroups.length+' 个冲突组，涉及 '+involved+' 盏灯位；八类通道说明按需缓存，同场再次核对不重复传输。';
  return bar;
}

function renderLamp(x){
  const card=el('article','lamp-row'+(x.group?' is-conflict':''));
  card.dataset.lamp=String(x.i);
  card.dataset.address=String(x.addr);
  card.dataset.channel=String(channelKind(x.addr));
  card.dataset.conflict=x.group?'true':'false';

  const line=el('div','lamp-line');
  line.append(el('span','lamp-name','灯 '+x.i),el('span','lamp-addr','地址 '+x.addr));
  if(state.audited)line.append(el('span','lamp-channel','通道说明：'+x.desc));
  if(x.group)line.append(el('span','badge badge-conflict','冲突'));
  card.append(line);

  if(x.group){
    const box=el('div','group-card');
    box.dataset.group='addr:'+x.group.addr;
    box.append(el('div','group-title',
      '冲突组 · 地址/通道 '+x.group.addr+'（说明类别 c'+x.group.kind+' · 通道说明：'+x.group.desc+'）'));
    const list=el('ul','group-members');
    for(const m of x.group.members){
      const li=el('li','member'+(m.i===x.i?' is-self':''),'灯 '+m.i+'（地址 '+m.addr+'）');
      li.dataset.memberLamp=String(m.i);
      li.dataset.memberAddress=String(m.addr);
      list.append(li);
    }
    box.append(list);
    card.append(box);
  }
  return card;
}

function paint(filter=false){
  view.replaceChildren(renderSummary(filter));
  const shown=filter?lamps.filter(x=>x.group):lamps;
  if(filter&&shown.length===0){
    view.append(el('p','empty',state.audited
      ?'当前没有冲突灯位：所有灯位的地址互不相同。'
      :'尚未核对，冲突栏暂无可查内容；请先点击「核对地址」。'));
    return;
  }
  for(const x of shown)view.append(renderLamp(x));
}

async function audit(){
  const target=lamps[selectedId()-1];
  const addr=Number(valueBox.value);
  if(!Number.isFinite(addr))throw Error('请为灯 '+target.i+' 输入有效的地址数字');
  target.addr=addr; // 场务每次只改所选灯位的一个数，其余灯位地址保持不变

  const {groups,conflictGroups}=buildGroups();
  // 只取本次地址实际用到的通道类别（至多八类），每类走缓存。
  const kinds=[...new Set(lamps.map(x=>channelKind(x.addr)))];
  const descriptions=new Map(await Promise.all(kinds.map(async k=>[k,await readChannel(k)])));
  for(const g of groups.values())g.desc=descriptions.get(g.kind);
  for(const x of lamps)x.desc=x.group?x.group.desc:descriptions.get(channelKind(x.addr));

  // 每次核对都按当前地址全量重算，不保留上一轮标记：
  // 拆开一组后其余组照旧；把地址改回原值，原冲突组标记完整恢复。
  state.groups=groups;state.conflictGroups=conflictGroups;state.audited=true;
  paint(false);
  const involved=new Set(conflictGroups.flatMap(g=>g.members.map(x=>x.i))).size;
  report('核对完成：'+conflictGroups.length+' 个冲突组，涉及 '+involved+' 盏灯位');
}

const actions=[()=>paint(false),audit,()=>paint(true)];
function boot(){paint(false)}

window.addEventListener('DOMContentLoaded',async()=>{
  try{
    await boot();
    for(let i=0;i<actions.length;i++){
      $('#b'+(i+1)).onclick=async()=>{
        document.body.dataset.ready='busy';
        try{await actions[i]();document.body.dataset.ready='yes'}
        catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
      };
    }
    document.body.dataset.ready='yes';
  }catch(err){report(err.message);document.body.dataset.ready='error';console.error(err)}
});
