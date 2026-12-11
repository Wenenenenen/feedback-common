const by=id=>document.getElementById(id)
const rows=[]
function render(){
  by('rows').replaceChildren(...rows.map(row=>{
    const section=document.createElement('section')
    const text=document.createTextNode(row.id+' · '+row.file.name+' · '+row.file.size+' 字节 · '+row.state+' ')
    const cancel=document.createElement('button')
    cancel.textContent='撤销 '+row.id
    cancel.onclick=()=>{row.state='已撤销';render()}
    section.append(text,cancel)
    return section
  }))
  by('state').textContent='签收 '+rows.filter(r=>r.state==='已签收').length+' 项'
}
by('files').onchange=()=>{
  for(const file of by('files').files)rows.push({id:crypto.randomUUID().slice(0,8),file,state:'待送验',fault:rows.length===0})
  render()
}
async function send(row){
  row.state='送验中'
  render()
  try{
    const res=await fetch('/receive?id='+row.id+'&fault='+Number(row.fault),{method:'POST',body:row.file})
    row.state=res.ok?'已签收':'待重试'
  }catch{
    row.state='待重试'
  }
  render()
}
by('send').onclick=()=>rows.filter(r=>r.state==='待送验').forEach(send)
by('retry').onclick=()=>rows.filter(r=>r.state==='待重试').forEach(send)
