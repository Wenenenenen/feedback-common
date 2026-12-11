const by=id=>document.getElementById(id)
const a=by('original'),b=by('translation')
let revision=1
function documentOf(side){
  return Array.from({length:48},(_,i)=>{
    if(side&&revision===2&&i%6===0)return ''
    const words=side?'此处采用分句譯释。':'旧刻依行记。'
    return '<p data-line="'+(i+1)+'" style="margin:0;padding:5px 8px;height:'+(side?36+(i%4)*11:32+(i%3)*5)+'px;border-bottom:1px solid #b5c8c8">'+(i+1)+' · '+words.repeat(side?2+i%4:2)+'</p>'
  }).join('')
}
function leading(pane){
  const top=pane.getBoundingClientRect().top
  return [...pane.children].find(row=>row.getBoundingClientRect().bottom>top)?.dataset.line
}
function status(){by('state').textContent='修订 '+revision+' · 原稿 '+leading(a)+' · 译稿 '+leading(b)}
a.innerHTML=documentOf(0)
b.innerHTML=documentOf(1)
function sync(from,to){
  if(by('linked').checked){
    const row=to.querySelector('[data-line="'+leading(from)+'"]')
    if(row)to.scrollTop=row.offsetTop-to.firstElementChild.offsetTop+12
    else to.scrollTop=from.scrollTop
  }
  status()
}
a.onscroll=()=>sync(a,b)
b.onscroll=()=>sync(b,a)
by('alternate').onclick=()=>{
  revision=revision===1?2:1
  b.innerHTML=documentOf(1)
  b.scrollTop=0
  status()
}
status()
