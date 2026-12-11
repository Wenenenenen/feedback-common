const by=id=>document.getElementById(id)
let record
const decode=new TextDecoder()
async function open(file){
  by('state').textContent='读取 '+file.name
  by('summary').textContent=''
  by('entry').textContent=''
  const buffer=await file.arrayBuffer()
  const view=new DataView(buffer)
  if(buffer.byteLength<16||decode.decode(buffer.slice(0,4))!=='BLR1'){
    by('state').textContent='格式无法识别'
    return
  }
  const serial=view.getUint32(4,true),start=view.getUint32(8,true),count=view.getUint32(12,true)
  record={file,serial,start,count}
  by('state').textContent='就绪 '+file.name
  by('summary').textContent='卷号 '+serial+' · '+count+' 条'
}
by('archive').onchange=()=>{if(by('archive').files[0])open(by('archive').files[0])}
by('inspect').onclick=async()=>{
  if(!record)return
  const current=record,n=Number(by('index').value)
  if(!Number.isInteger(n)||n<1||n>current.count){by('entry').textContent='条号超出范围';return}
  const view=new DataView(await current.file.arrayBuffer(),current.start+16*(n-1),16)
  by('entry').textContent='卷号 '+current.serial+' · 条 '+view.getUint32(0,true)+' · 温度 '+view.getInt32(4,true)
}
by('demo').onclick=async()=>{
  const res=await fetch('/demo.bin')
  open(new File([await res.blob()],'演示卷.bin'))
}
