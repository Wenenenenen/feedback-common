import json, random, base64, math, os
os.makedirs('work/cases',exist_ok=True)

def b64(pl):
    return {"encoding":"base64_u8","data":base64.b64encode(bytes(pl)).decode()}

def write(name,W,H,inks,plates,params=None):
    d=dict(width=W,height=H,inks=inks,plates=[b64(p) for p in plates])
    if params: d['params']=params
    json.dump(d,open(f'work/cases/{name}.json','w'))

inks=[
 {"id":"C","name":"Cyan","rgb":[0,174,239],"nd":0.61,"opaque":False},
 {"id":"M","name":"Magenta","rgb":[236,0,140],"nd":0.76,"opaque":False},
 {"id":"Y","name":"Yellow","rgb":[255,242,0],"nd":0.16,"opaque":False},
 {"id":"K","name":"Black","rgb":[20,20,20],"nd":1.7,"opaque":False},
 {"id":"GOLD","name":"Gold","rgb":[212,175,55],"nd":0.55,"opaque":True},
 {"id":"W","name":"WhiteOpaque","rgb":[245,245,240],"nd":0.12,"opaque":True},
 {"id":"V","name":"Varnish","rgb":[200,190,170],"nd":0.09,"opaque":False},
 {"id":"OR","name":"Orange","rgb":[247,148,30],"nd":0.42,"opaque":False},
]

# 1. big random-ish blocks 512 with 8 colors
W=H=512; n=W*H
rnd=random.Random(7)
pl=[[0]*n for _ in range(8)]
# background Y full
for i in range(n): pl[2][i]=255
# random rectangles in each of 7 inks
for c in [0,1,3,4,5,6,7]:
    for _ in range(40):
        x0=rnd.randrange(W); y0=rnd.randrange(H)
        w=rnd.randint(6,80); h=rnd.randint(6,80)
        v=rnd.randint(80,255)
        for y in range(y0,min(H,y0+h)):
            for x in range(x0,min(W,x0+w)):
                pl[c][y*W+x]=v
# thin lines K (1px)
for k in range(9):
    y0=rnd.randrange(8,H-8)
    for x in range(W): pl[3][y0*W+x]=250
for k in range(9):
    x0=rnd.randrange(8,W-8)
    for y in range(H): pl[3][y*W+x]=250
write('big8',W,H,inks,pl,dict(trap_width=6,misreg_radius=3))

# 2. thin line anti-penetration: 1px black line on yellow, magenta on other side
W=H=96; n=W*H
pl=[[0]*n for _ in range(5)]
for i in range(n): pl[2][i]=255  # Y bg
for y in range(n//W):
    for x in range(W):
        if 40<=x<48: pl[1][y*W+x]=170  # M block
        if 48<=x<49: pl[3][y*W+x]=250  # 1px K line at x=48
        if x>=49: pl[0][y*W+x]=240     # C block
write('thinline',W,H,inks[:5],pl[:5],dict(trap_width=4,misreg_radius=3))

# 3. opaque spot next to transparent
W=H=80; n=W*H
pl=[[0]*n for _ in range(5)]
for y in range(H):
    for x in range(W):
        if x<40: pl[0][y*W+x]=220  # C
        else: pl[4][y*W+x]=230     # GOLD opaque
write('opaque',W,H,inks[:5],pl,dict(trap_width=5,misreg_radius=3))

# 4. TAC over limit: heavy TAC on boundary
W=H=64; n=W*H
pl=[[0]*n for _ in range(8)]
for y in range(H):
    for x in range(W):
        if x<32:
            for c in range(6): pl[c][y*W+x]=230
        else:
            pl[3][y*W+x]=250; pl[1][y*W+x]=200
write('tac',W,H,inks,pl,dict(trap_width=6,tac_limit=600,misreg_radius=3))

# 5. 1x1 / 2x2 tiny
W=H=1; pl=[[0] for _ in range(2)]
write('tiny1',1,1,inks[:2],pl)

W=H=2; pl=[[[0,255][x*y] for x in range(2)] for y in range(2)] if False else [[255,0,0,255],[0,0,0,0]]
pl=[[0]*4 for _ in range(2)]
for i in range(4): pl[0][i]=255
pl[1][1]=200
write('tiny2',2,2,inks[:2],pl)

# 6. grayscale equal ND step ratio boundary / centerline
W=H=64; n=W*H
pl=[[0]*n for _ in range(3)]
for y in range(H):
    for x in range(W):
        if x<32: pl[0][y*W+x]=100
        else: pl[0][y*W+x]=101   # tiny step, suppress
write('smallstep',W,H,inks[:3],pl,dict(step_ratio=1.2,centerline_threshold=0.0))

# 7. centerline exact
W=H=64; n=W*H
pl=[[0]*n for _ in range(2)]
# choose inks with nd such that two plates give equal nd
# use per-pixel values to make ND equal: C=... M=...
for y in range(H):
    for x in range(W):
        if x<32: pl[0][y*W+x]=170
        else: pl[1][y*W+x]=136  # nd .61*.667=0.4067 vs .76*.5333=0.4053 close
write('centerline',W,H,inks[:2],pl,dict(centerline_threshold=0.1,trap_width=5))

# 8. 8 colors 512 all noise (worst-case segmentation)
W=H=512; n=W*H
rnd=random.Random(11)
pl=[[rnd.choice([0,0,0,255,128]) for _ in range(n)] for _ in range(8)]
write('noise8',W,H,inks,pl,dict(trap_width=6,misreg_radius=3))

# 9. medium 200x300 non-square
W,H=200,300; n=W*H
pl=[[0]*n for _ in range(6)]
for y in range(H):
    for x in range(W):
        if (x//20+y//20)%3==0: pl[0][y*W+x]=200
        if (x//35)%2: pl[3][y*W+x]=180
write('nonsquare',W,H,inks[:6],pl)
print('cases written', len(os.listdir('work/cases')))
