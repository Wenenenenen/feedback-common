const by=id=>document.getElementById(id)
const n=location.search==='?small'?6:40
const cols=['白','朱','青','黑','金','银']
const table=by('mix')
let anchors=[]
table.innerHTML='<tr><th>工位</th>'+cols.map(c=>'<th>'+c+'</th>').join('')+'</tr>'+Array.from({length:n},(_,r)=>'<tr><th>位 '+(r+1)+'</th>'+cols.map((_,c)=>'<td data-r="'+r+'" data-c="'+c+'"><input aria-label="位 '+(r+1)+' '+cols[c]+'" size="6" value="'+((r+1)*10+c)+'"></td>').join('')+'</tr>').join('')
table.onclick=e=>{
  const cell=e.target.closest('td')
  if(!cell)return
  if(anchors.length===2)anchors=[]
  anchors.push([+cell.dataset.r,+cell.dataset.c])
  table.querySelectorAll('td').forEach(d=>d.style.background='')
  const [a,b=a]=anchors
  const inside=(x,l,h)=>x>=Math.min(l,h)&&x<=Math.max(l,h)
  table.querySelectorAll('td').forEach(d=>{if(inside(+d.dataset.r,a[0],b[0])&&inside(+d.dataset.c,a[1],b[1]))d.style.background='#bce1da'})
  by('state').textContent='已选 '+anchors.length+' 个角'
}
by('copy').onclick=async()=>{
  if(anchors.length!==2)return
  const [a,b]=anchors
  const range=[]
  for(let r=a[0];r<=b[0];r++){
    const row=[]
    for(let c=a[1];c<=b[1];c++)row.push(table.rows[r+1].cells[c+1].querySelector('input').value)
    range.push(row)
  }
  const text=range.map(r=>r.join('\t')).join('\n')
  await navigator.clipboard.write([new ClipboardItem({
    'text/plain':new Blob([text],{type:'text/plain'}),
    'text/html':new Blob([table.outerHTML],{type:'text/html'})
  })])
  by('state').textContent='已复制'
}
