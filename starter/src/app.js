const well=document.querySelector('#well'), code=document.querySelector('#code');
const panels=new Map(), drafts=new Map();
const levels={S01:'1.40',S02:'1.55',S03:'1.70',S04:'1.85'};
function open(slot){
  const section=code.value;
  panels.get(slot)?.remove();
  const panel=document.createElement('article');
  panel.dataset.slot=slot;
  panel.innerHTML='<h2></h2><p></p><label>备注<input></label><output></output><button>关闭</button>';
  panel.querySelector('h2').textContent=(slot==='main'?'主图':'参照')+' '+section;
  panel.querySelector('p').textContent='水位 '+levels[section]+' m';
  const input=panel.querySelector('input'), output=panel.querySelector('output');
  input.value=drafts.get(slot)||'';
  input.oninput=()=>drafts.set(slot,input.value);
  panel.querySelector('button').onclick=()=>{panel.remove();panels.delete(slot)};
  well.append(panel);panels.set(slot,panel);
  const observer=new ResizeObserver(([entry])=>{
    const width=Math.round(entry.contentRect.width);
    output.textContent=(width<640?'窄排':'宽排')+' · '+width+' px';
  });
  observer.observe(well);
}
for(const slot of ['main','ref']) document.querySelector('#'+slot).onclick=()=>open(slot);
open('main');
