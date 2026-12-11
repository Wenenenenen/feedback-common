const by=id=>document.getElementById(id)
const HEADER_SIZE=16, ENTRY_SIZE=16, MAX_ENTRIES=32
const MAX_VOLUME=64*1024*1024
const MAGIC_BLR1=0x424c5231
let current=null
let openGeneration=0
async function readRange(file,start,length){
  return new DataView(await file.slice(start,start+length).arrayBuffer())
}
function failOpen(message){
  current=null
  by('index').max=String(MAX_ENTRIES)
  by('state').textContent=message
  by('summary').textContent=''
  by('entry').textContent=''
}
async function open(file){
  const generation=++openGeneration
  current=null
  by('state').textContent='读取 '+file.name
  by('summary').textContent=''
  by('entry').textContent=''
  try{
    if(file.size>MAX_VOLUME){failOpen('卷格式无效：超过 64 MiB 上限');return}
    if(file.size<HEADER_SIZE){failOpen('卷格式无效：文件过短');return}
    const head=await readRange(file,0,HEADER_SIZE)
    if(generation!==openGeneration)return
    if(head.getUint32(0,false)!==MAGIC_BLR1){failOpen('卷格式无效：标识不是 BLR1');return}
    const serial=head.getUint32(4,true)
    const start=head.getUint32(8,true)
    const count=head.getUint32(12,true)
    if(!Number.isInteger(count)||count<1||count>MAX_ENTRIES){
      failOpen('卷格式无效：条数须在 1 至 32 之间');return
    }
    if(start<HEADER_SIZE){failOpen('卷格式无效：条目表偏移越界');return}
    const tableEnd=start+count*ENTRY_SIZE
    if(tableEnd!==file.size){failOpen('卷格式无效：条目表越界或未紧贴卷尾');return}
    current={file,serial,start,count}
    by('index').max=String(count)
    by('state').textContent='就绪 '+file.name
    by('summary').textContent='卷号 '+serial+' · '+count+' 条'
  }catch(err){
    if(generation===openGeneration)failOpen('读取失败：本地文件不可读')
  }
}
by('archive').onchange=()=>{
  const file=by('archive').files[0]
  by('archive').value=''
  if(file)void open(file)
}
by('inspect').onclick=async()=>{
  const record=current
  if(!record){by('entry').textContent='请先打开归档卷';return}
  const n=Number(by('index').value)
  by('entry').textContent=''
  if(!Number.isInteger(n)||n<1||n>record.count){
    by('entry').textContent='条号超出当前卷范围（1 至 '+record.count+'）'
    return
  }
  try{
    const entry=await readRange(record.file,record.start+ENTRY_SIZE*(n-1),8)
    if(current!==record)return
    const entryNo=entry.getUint32(0,true)
    const temperature=entry.getInt32(4,true)
    by('entry').textContent='卷号 '+record.serial+' · 条 '+entryNo+' · 温度 '+temperature
  }catch{
    if(current===record)by('entry').textContent='条目读取失败'
  }
}
by('demo').onclick=async()=>{
  try{
    const res=await fetch('/demo.bin')
    if(!res.ok)throw new Error('HTTP '+res.status)
    await open(new File([await res.blob()],'演示卷.bin'))
  }catch{
    by('state').textContent='演示卷加载失败'
  }
}
if(typeof window!=='undefined')window.__archiveApp={open:(...args)=>open(...args)}
