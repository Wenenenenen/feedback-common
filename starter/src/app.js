const by=id=>document.getElementById(id)
const samples=[[.95,.38,.28],[.2,.7,.46],[.28,.52,.86],[.89,.68,.25],[.61,.25,.61],[.23,.66,.67]]
const levels=new Map()
const options=samples.map((_,i)=>'<option value="'+i+'">片 '+(i+1)+'</option>').join('')
by('main-sample').innerHTML=options
by('reference').innerHTML='<option value="">无参照</option>'+options
const contexts=[]
for(let i=0;i<(location.search==='?pair'?2:samples.length);i++){
  const block=document.createElement('div')
  block.innerHTML='<strong>片 '+(i+1)+'</strong><canvas width="160" height="105"></canvas>'
  by('stage').append(block)
  contexts.push(block.querySelector('canvas').getContext('webgl',{preserveDrawingBuffer:true}))
}
function render(){
  for(const [i,gl] of contexts.entries()){
    const light=(levels.get(i)??70)/100
    gl.clearColor(...samples[i].map(v=>v*light),1)
    gl.clear(gl.COLOR_BUFFER_BIT)
  }
  const main=Number(by('main-sample').value), ref=by('reference').value
  by('light').value=levels.get(main)??70
  by('state').textContent='主样 '+(main+1)+' · 参照 '+(ref===''?'无':Number(ref)+1)+' · 主样亮度 '+by('light').value
}
by('main-sample').onchange=()=>{levels.clear();render()}
by('reference').onchange=render
by('light').oninput=()=>{levels.set(Number(by('main-sample').value),Number(by('light').value));render()}
render()
