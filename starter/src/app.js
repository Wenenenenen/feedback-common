const by=id=>document.getElementById(id)
const n=location.search==='?short'?20:400
let copy=1
function draw(mark){
  const keys=[by('first').value,by('second').value]
  const totals=[0,0]
  by('paper').replaceChildren(...Array.from({length:n},(_,i)=>{
    const p=document.createElement('p')
    const body=copy===1?'北塔下回报 北塔风停 塔下复核':'南塔下回报 南塔风停 塔下复核'
    const line=(i+1)+' · '+body
    for(let j=0;j<line.length;){
      const match=mark?keys.findIndex(k=>k&&line.startsWith(k,j)):-1
      if(match<0){p.append(line[j]);j++;continue}
      const tag=document.createElement('mark')
      tag.textContent=keys[match]
      tag.style.background=match===0?'#f1bf71':'#97d6ce'
      p.append(tag)
      totals[match]++
      j+=keys[match].length
    }
    return p
  }))
  by('state').textContent='第 '+copy+' 份 · '+(mark?'口令一 '+totals[0]+' · 口令二 '+totals[1]:'标记已清除')
}
by('show').onclick=()=>draw(true)
by('clear').onclick=()=>draw(false)
by('sample').onclick=()=>{copy=copy===1?2:1;draw(false)}
draw(false)
