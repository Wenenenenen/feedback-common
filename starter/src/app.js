const by=id=>document.getElementById(id)
const base='.card{padding:12px;border:3px solid #758c8b;border-radius:8px;background:var(--paper);color:var(--ink)} .card strong{display:block} .card input{max-width:100%}'
// 板面基础排版样式表只构造一份，所有 shadow root 共享同一个 CSSStyleSheet 对象
const sheet=new CSSStyleSheet()
sheet.replaceSync(base)
let narrow=false,dark=false,special=false
const notes=new Map()
function render(){
  const boards=by('boards')
  // 日夜配色作用于容器，自定义样式属性经 shadow 边界继承到所有板
  boards.style.setProperty('--paper',dark?'#283e46':'#ffffff')
  boards.style.setProperty('--ink',dark?'#ffffff':'#17313b')
  boards.replaceChildren()
  for(let i=1;i<=16;i++){
    if(narrow && i%4)continue
    const host=document.createElement('article')
    const root=host.attachShadow({mode:'open'})
    const id=String(i).padStart(2,'0')
    root.adoptedStyleSheets=[sheet]
    root.innerHTML='<div class="card"><strong>烧成 '+id+'</strong><input aria-label="板注记"></div>'
    const input=root.querySelector('input')
    input.value=notes.get(i)??''
    input.oninput=()=>notes.set(i,input.value)
    // 特批边框只属于 04 板，切配色、切抽审视图后依旧只作用于它
    if(special && i===4)root.querySelector('.card').style.borderColor='#bb561f'
    boards.append(host)
  }
  by('state').textContent=(dark?'夜班':'日班')+' · '+boards.children.length+' 张板'
}
by('all').onclick=()=>{narrow=false;render()}
by('marked').onclick=()=>{narrow=true;render()}
by('dusk').onclick=()=>{dark=!dark;render()}
by('audit').onclick=()=>{special=!special;render()}
render()
