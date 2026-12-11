const by=id=>document.getElementById(id)
const n=location.search==='?small'?6:40
const cols=['白','朱','青','黑','金','银']
const table=by('mix')
let anchors=[]
table.innerHTML='<tr><th>工位</th>'+cols.map(c=>'<th>'+c+'</th>').join('')+'</tr>'+Array.from({length:n},(_,r)=>'<tr><th>位 '+(r+1)+'</th>'+cols.map((_,c)=>'<td data-r="'+r+'" data-c="'+c+'"><input aria-label="位 '+(r+1)+' '+cols[c]+'" size="6" value="'+((r+1)*10+c)+'"></td>').join('')+'</tr>').join('')
const cellValue=(r,c)=>table.rows[r+1].cells[c+1].querySelector('input').value
const esc=s=>s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
// 两个角归一化为闭区间，与点击顺序无关；可指向滚出视口的格
const bounds=()=>{
  const a=anchors[0],b=anchors[1]??anchors[0]
  return {rLo:Math.min(a[0],b[0]),rHi:Math.max(a[0],b[0]),cLo:Math.min(a[1],b[1]),cHi:Math.max(a[1],b[1])}
}
table.onclick=e=>{
  const cell=e.target.closest('td')
  if(!cell)return
  if(anchors.length===2)anchors=[]
  anchors.push([+cell.dataset.r,+cell.dataset.c])
  const {rLo,rHi,cLo,cHi}=bounds()
  table.querySelectorAll('td').forEach(d=>{
    const r=+d.dataset.r,c=+d.dataset.c
    d.style.background=(r>=rLo&&r<=rHi&&c>=cLo&&c<=cHi)?'#bce1da':''
  })
  by('state').textContent='已选 '+anchors.length+' 个角'
}
by('copy').onclick=async()=>{
  if(anchors.length!==2)return
  const {rLo,rHi,cLo,cHi}=bounds()
  // 按原表从上到下、从左到右取值；空白格保留空串占位
  const range=[]
  for(let r=rLo;r<=rHi;r++){
    const row=[]
    for(let c=cLo;c<=cHi;c++)row.push(cellValue(r,c))
    range.push(row)
  }
  // 纯文本：列间制表符，行间换行
  const text=range.map(row=>row.join('\t')).join('\n')
  // 带格式正文：只含所选格的子表，不含表头与选区外任何行
  const html='<table><tbody>'+range.map(row=>'<tr>'+row.map(v=>'<td>'+esc(v)+'</td>').join('')+'</tr>').join('')+'</tbody></table>'
  await navigator.clipboard.write([new ClipboardItem({
    'text/plain':new Blob([text],{type:'text/plain'}),
    'text/html':new Blob([html],{type:'text/html'})
  })])
  by('state').textContent='已复制'
}
