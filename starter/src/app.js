const by=id=>document.getElementById(id)
const base='.card{padding:12px;border:3px solid #758c8b;border-radius:8px;background:var(--paper);color:var(--ink)} .card strong{display:block} .card input{max-width:100%}'
let narrow=false,dark=false,special=false
const notes=new Map()
function render(){
  by('boards').replaceChildren()
  for(let i=1;i<=16;i++){
    if(narrow && i%4)continue
    const host=document.createElement('article')
    const root=host.attachShadow({mode:'open'})
    const id=String(i).padStart(2,'0')
    root.innerHTML='<style>'+base+'</style><div class="card"><strong>烧成 '+id+'</strong><input aria-label="板注记"></div>'
    const input=root.querySelector('input')
    input.value=notes.get(i)||''
    input.oninput=()=>notes.set(i,input.value)
    host.style.setProperty('--paper',dark?'#283e46':'#ffffff')
    host.style.setProperty('--ink',dark?'#ffffff':'#17313b')
    if(special)root.querySelector('.card').style.borderColor='#bb561f'
    by('boards').append(host)
  }
  by('state').textContent=(dark?'夜班':'日班')+' · '+by('boards').children.length+' 张板'
}
by('all').onclick=()=>{narrow=false;render()}
by('marked').onclick=()=>{narrow=true;render()}
by('dusk').onclick=()=>{dark=!dark;render()}
by('audit').onclick=()=>{special=!special;render()}
render()
