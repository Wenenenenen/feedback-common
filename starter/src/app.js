const by=id=>document.getElementById(id)
const small=location.search==='?small'
const open=indexedDB.open(small?'archive-small':'archive',1)
open.onupgradeneeded=()=>{
  const s=open.result.createObjectStore('slips',{keyPath:'id'})
  for(let n=0;n<(small?128:4096);n++)s.add({id:n+1,minute:Math.floor(n/8),station:n%2?'B':'A',pending:n%5!==0})
}
const db=await new Promise((ok,fail)=>{open.onsuccess=()=>ok(open.result);open.onerror=fail})
let offset=0, first
async function find(){
  const req=db.transaction('slips').objectStore('slips').getAll()
  const all=await new Promise(ok=>req.onsuccess=()=>ok(req.result))
  const p=by('filter').value==='pending'
  const list=all.filter(x=>x.station===by('station').value&&(!p||x.pending)).sort((a,b)=>b.minute-a.minute||a.id-b.id)
  const rows=list.slice(offset,offset+20)
  first=rows[0]
  by('rows').innerHTML=rows.map(x=>'<tr><td>'+x.minute+'</td><td>'+x.id+'</td><td>'+(x.pending?'待抄':'已抄')+'</td></tr>').join('')
  by('state').textContent=by('station').value+' · 第 '+(offset/20+1)+' 页 · '+rows.length+' 条'
}
by('search').onclick=()=>{offset=0;find()}
by('more').onclick=()=>{offset+=20;find()}
by('mark').onclick=()=>{
  if(!first)return
  const t=db.transaction('slips','readwrite')
  t.objectStore('slips').put({...first,pending:false})
  t.oncomplete=find
}
await find()
