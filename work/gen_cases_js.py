import json, base64, os, glob

def b64(arr):
    return base64.b64encode(bytes(arr)).decode()

def load(path):
    d=json.load(open(path))
    plates=[]
    for p in d['plates']:
        if isinstance(p,dict): plates.append(list(base64.b64decode(p['data'])))
        else: plates.append(list(p))
    return d, plates

def enc(d, plates):
    return dict(
        width=d['width'], height=d['height'],
        inks=d['inks'],
        params=d.get('params') or {},
        plates=[{'encoding':'base64_u8','data':b64(p)} for p in plates],
    )

entries=[]
def add(path, name, note, extra=None):
    d,pl=load(path)
    obj=dict(id=name, name=name, note=note, data=enc(d,pl))
    if extra: obj.update(extra)
    entries.append(obj)

add('tests/fixtures/label_plates.json','样张 · 标签', '样例五色版：金专色不透明、细黑线、青洋红中心线交界。')
add('tests/fixtures/thinline.json','细线防穿透','1 px 黑线夹在洋红与青之间，验证扩张不穿透进入别色与纸白。')
add('tests/fixtures/opaque.json','专色优先','不透明金属金与青相邻，透明方向不透明方单向扩张。')
add('tests/fixtures/tac.json','TAC 满额','交界处原墨接近上限，验证只缩新增增量、绝不削减原墨。')
add('tests/fixtures/centerline.json','中性密度相近','两版中性密度接近，触发中心线双扩并按 ND 高侧多扩。')
# 内置页面用较小的非方形案例，避免页面体积过大（测试仍用 200×300 版）
W,H=96,144
inks6=json.load(open('tests/fixtures/nonsquare.json'))['inks']
pl=[[0]*(W*H) for _ in range(len(inks6))]
for y in range(H):
    for x in range(W):
        i=y*W+x
        band = (x//24) % 3
        if band == 0: pl[0][i]=200          # 仅 C
        elif band == 1: pl[3][i]=180        # 仅 K（需要 C 扩进来）
        else: pl[1][i]=170                  # 仅 M
obj=dict(width=W,height=H,inks=inks6,params={},plates=[{'encoding':'base64_u8','data':b64(p)} for p in pl])
entries.append(dict(id='非方形 96×144', name='非方形 96×144', note='非正方形画布与周期性条纹，验证安全内区与边界裁剪。', data=obj))

out = "// 由 tools/gen_cases.py 从 tests/fixtures 生成；内置校样案例（版数据 base64）\nexport const BUILTIN_CASES = " + json.dumps(entries, ensure_ascii=False, separators=(',',':')) + ";\n"
open('src/ui/cases.js','w').write(out)
print('cases', [(e['id'], len(e['data']['plates'][0]['data'])) for e in entries])
print('bytes', os.path.getsize('src/ui/cases.js'))
