const by=id=>document.getElementById(id)
const n=location.search==='?small'?1000:180000
const rows=Array.from({length:n},(_,i)=>({id:i+1,kg:(i*29)%101,name:i%2?'牵引环,高山':'保温箱"长型"'}))
let note=0
by('note').onclick=()=>{by('noted').textContent='交班记号 '+(++note)}
by('run').onclick=()=>{
  const limit=Number(by('limit').value)
  by('state').textContent='正在生成'
  by('download').hidden=true
  setTimeout(()=>{
    const selected=rows.filter(r=>r.kg<=limit)
    const records=selected.map(r=>[r.id,r.kg,JSON.stringify(r).match(/"name":"(.*)"}$/)[1].replaceAll('\"','""')])
    const csv=records.map(r=>r[0]+','+r[1]+',"'+r[2]+'"').join('\n')
    by('download').href=URL.createObjectURL(new Blob(['箱号,重量,品名\n',csv],{type:'text/csv'}))
    by('download').hidden=false
    by('state').textContent=limit+' 公斤以内 · '+records.length+' 行'
  },30)
}
by('cancel').onclick=()=>{by('download').hidden=true;by('state').textContent='已取消'}
