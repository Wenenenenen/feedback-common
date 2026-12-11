const by=id=>document.getElementById(id)

const PAGE_SIZE=20
// Hard ceiling on raw archive records read by any one operation
// (查询 / 翻页 / 标记后的刷新). A page needs 20 rows plus one look-ahead.
const MAX_READ=40
const small=location.search==='?small'
const DB_VERSION=2

// Each record stores two derived fields so the required order (minute desc,
// slip no asc) and the pending filter are both served by an index:
//   negMinute   = -minute
//   pendingFlag = pending ? 1 : 0
// byAll:     [station, negMinute, id]             -> minute desc, then id asc
// byPending: [station, pendingFlag, negMinute, id] -> pending only, same order
const open=indexedDB.open(small?'archive-small':'archive',DB_VERSION)
open.onupgradeneeded=e=>{
  const db=open.result
  const tx=e.target.transaction
  const s=db.objectStoreNames.contains('slips')?tx.objectStore('slips'):db.createObjectStore('slips',{keyPath:'id'})
  const has=name=>Array.from(s.indexNames).includes(name)
  if(!has('byAll'))s.createIndex('byAll',['station','negMinute','id'])
  if(!has('byPending'))s.createIndex('byPending',['station','pendingFlag','negMinute','id'])
  if(e.oldVersion===0){
    const n=small?128:4096
    for(let i=0;i<n;i++){
      const minute=Math.floor(i/8), pending=i%5!==0
      s.add({id:i+1,minute,station:i%2?'B':'A',pending,negMinute:-minute,pendingFlag:pending?1:0})
    }
  }else{
    // A v1 archive predates the derived fields; fill them once during the
    // upgrade (before any query runs) so its stored statuses stay intact.
    s.openCursor().onsuccess=ev=>{
      const c=ev.target.result
      if(!c)return
      const v=c.value
      v.negMinute=-v.minute
      v.pendingFlag=v.pending?1:0
      c.update(v)
      c.continue()
    }
  }
}
const db=await new Promise((ok,fail)=>{open.onsuccess=()=>ok(open.result);open.onerror=()=>fail(open.error)})

// Diagnostics: raw records read by the last operation / over the session.
window.__slipReadsLast=0
window.__slipReadsTotal=0
window.__slipLoads=0

// One bounded index read. `after` is the key of the last row already seen;
// the range starts strictly after it, so paging never repeats or skips rows.
function readRange(station,pending,after,count){
  return new Promise((ok,fail)=>{
    const idx=db.transaction('slips').objectStore('slips').index(pending?'byPending':'byAll')
    const range=pending
      ?IDBKeyRange.bound(after?[station,1,after.negMinute,after.id]:[station,1],[station,1,Infinity,Infinity],!!after,false)
      :IDBKeyRange.bound(after?[station,after.negMinute,after.id]:[station],[station,Infinity,Infinity],!!after,false)
    const req=idx.getAll(range,count)
    req.onsuccess=()=>ok(req.result)
    req.onerror=()=>fail(req.error)
  })
}

// If another page stored a status change without maintaining pendingFlag, the
// row would linger in the pending index. Heal the flag whenever it disagrees.
async function repair(rows){
  const stale=rows.filter(r=>r.pendingFlag!==(r.pending?1:0))
  if(!stale.length)return
  const t=db.transaction('slips','readwrite')
  const s=t.objectStore('slips')
  for(const r of stale)s.put({...r,pendingFlag:r.pending?1:0})
  await new Promise((ok,fail)=>{t.oncomplete=ok;t.onerror=()=>fail(t.error);t.onabort=()=>fail(t.error)})
}

const keyOf=r=>({negMinute:r.negMinute,id:r.id})

async function fetchPage(station,pending,after){
  let read=0
  if(!pending){
    // 20 rows + 1 look-ahead tells us whether a further page exists.
    const raw=await readRange(station,false,after,PAGE_SIZE+1)
    read=raw.length
    await repair(raw)
    window.__slipReadsLast=read
    window.__slipReadsTotal+=read
    return {rows:raw.slice(0,PAGE_SIZE),hasMore:raw.length>PAGE_SIZE}
  }
  // Pending rows are already the only thing in this index, so a normal page
  // reads exactly 21 records. Walk forward only if stale flags starve the page,
  // always within the MAX_READ ceiling.
  const rows=[]
  let pos=after, exhausted=false
  while(rows.length<=PAGE_SIZE&&read<MAX_READ){
    const want=Math.min(PAGE_SIZE+1-rows.length,MAX_READ-read)
    const raw=await readRange(station,true,pos,want)
    if(!raw.length){exhausted=true;break}
    read+=raw.length
    await repair(raw)
    for(const r of raw)if(r.pending)rows.push(r)
    if(raw.length<want){exhausted=true;break}
    pos=keyOf(raw[raw.length-1])
  }
  window.__slipReadsLast=read
  window.__slipReadsTotal+=read
  const hasMore=rows.length>PAGE_SIZE||(!exhausted&&read>=MAX_READ)
  return {rows:rows.slice(0,PAGE_SIZE),hasMore}
}

let view=null        // station/filter the current list belongs to
let pageNo=1
let pageStart=null   // key of the row just before this page; null = first page
let lastKey=null     // key of this page's last row
let firstRow=null

function render(rows){
  by('rows').innerHTML=rows.map(x=>'<tr><td>'+x.minute+'</td><td>'+x.id+'</td><td>'+(x.pending?'待抄':'已抄')+'</td></tr>').join('')
  by('state').textContent=view.station+' · '+(view.pending?'待抄':'全部')+' · 第 '+pageNo+' 页 · '+rows.length+' 条'
}

async function load(){
  document.body.dataset.ready='busy'
  const {rows,hasMore}=await fetchPage(view.station,view.pending,pageStart)
  firstRow=rows[0]??null
  lastKey=rows.length?keyOf(rows[rows.length-1]):null
  render(rows)
  by('more').disabled=!hasMore
  by('mark').disabled=!firstRow
  window.__slipLoads++
  document.body.dataset.ready='yes'
}

// Every action runs through one queue so overlapping clicks can never interleave
// reads or let a later page turn run against a half-applied mark.
let queue=Promise.resolve()
function enqueue(op){
  queue=queue.then(async()=>{
    try{await op()}
    catch(err){
      by('state').textContent='操作失败：'+(err?.message??err)
      document.body.dataset.ready='error'
    }
  })
  return queue
}

function showFirstPage(){
  pageNo=1
  pageStart=null
  return load()
}

function currentView(){
  return {station:by('station').value,pending:by('filter').value==='pending'}
}

by('search').onclick=()=>enqueue(()=>{
  view=currentView()
  return showFirstPage()
})
// 改站或改范围立即从第一页重新查询。
by('station').onchange=by('filter').onchange=()=>enqueue(()=>{
  view=currentView()
  return showFirstPage()
})
by('more').onclick=()=>enqueue(()=>{
  if(!lastKey)return
  pageStart=lastKey
  pageNo++
  return load()
})
by('mark').onclick=()=>enqueue(async()=>{
  if(!firstRow)return
  // Status and flag change together: the all list keeps this row and shows its
  // new status, while the pending list drops it and refills from the bottom.
  const t=db.transaction('slips','readwrite')
  t.objectStore('slips').put({...firstRow,pending:false,pendingFlag:0})
  await new Promise((ok,fail)=>{t.oncomplete=ok;t.onerror=()=>fail(t.error);t.onabort=()=>fail(t.error)})
  // Re-read the same page from the same anchor.
  await load()
})

view=currentView()
enqueue(()=>load())
