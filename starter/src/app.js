const by=id=>document.getElementById(id)
let hall=location.pathname==='/south'?'south':'north', expanded=false, current
const names={north:'玄武厅',south:'砂岩厅'}
const image=src=>new Promise((ok,fail)=>{const item=new Image;item.onload=()=>ok(item);item.onerror=fail;item.src=src})
async function open(next){
  hall=next
  history.replaceState(null,'','/'+next)
  current=undefined
  by('state').textContent=names[next]+' · 读取主图'
  const detail=next==='north'?8:4
  const photos=await Promise.all(Array.from({length:detail},(_,i)=>image('/'+next+'-'+i+'.png?wait='+ (next==='north'?260:50))))
  const hero=await image('/'+next+'.png')
  by('hero').src=hero.src
  by('hero').alt=names[next]+'主展图'
  current=photos
  by('state').textContent=names[next]+' · 主图可见'
  show()
}
function show(){
  by('strips').replaceChildren(...(expanded?current||[]:[]))
  by('details').textContent=expanded?'收起样本图':'展开样本图'
}
for(const key of Object.keys(names))by(key).onclick=()=>open(key)
by('details').onclick=()=>{expanded=!expanded;show()}
open(hall)
