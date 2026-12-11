const by=id=>document.getElementById(id)
const n=location.search==='?short'?20:400
const bodies={1:'北塔下回报 北塔风停 塔下复核',2:'南塔下回报 南塔风停 塔下复核'}
let copy=1
let marked=false

function paint(){
  const body=bodies[copy]
  by('paper').replaceChildren(...Array.from({length:n},(_,i)=>{
    const p=document.createElement('p')
    p.textContent=(i+1)+' · '+body
    return p
  }))
}

function mark(){
  const keys=[by('first').value,by('second').value]
  const totals=[0,0]
  const hits=[[],[]]
  for(const p of by('paper').children){
    const node=p.firstChild
    const line=node.data
    keys.forEach((k,ki)=>{
      if(!k)return
      let at=line.indexOf(k)
      while(at>=0){
        totals[ki]++
        const r=new Range()
        r.setStart(node,at)
        r.setEnd(node,at+k.length)
        hits[ki].push(r)
        at=line.indexOf(k,at+1)
      }
    })
  }
  CSS.highlights.set('kw-first',new Highlight(...hits[0]))
  CSS.highlights.set('kw-second',new Highlight(...hits[1]))
  by('state').textContent='第 '+copy+' 份 · 口令一 '+totals[0]+' · 口令二 '+totals[1]
}

function unmark(){
  CSS.highlights.delete('kw-first')
  CSS.highlights.delete('kw-second')
  by('state').textContent='第 '+copy+' 份 · 标记已清除'
}

by('show').onclick=()=>{marked=true;mark()}
by('clear').onclick=()=>{marked=false;unmark()}
by('sample').onclick=()=>{
  copy=copy===1?2:1
  paint()
  by('sample').textContent='换第 '+(copy===1?2:1)+' 份记录'
  if(marked)mark();else unmark()
}
paint()
unmark()
