#!/usr/bin/env python3
"""Rasterize the expected monitor view (contain) through the exact pipeline,
nearest-neighbor sampling, plus mark boxes / export rects overlay. For visual
verification of the JS app later."""
import json, zlib, struct
from fractions import Fraction as F
import sys
sys.path.insert(0, '/home/wendy/jianzhi/feedback-tasks/anamorphic-safe-insert/work/scripts')
from oracle import q, rect, rot_cw_map, intersect, snap_even_inward  # noqa

ROOT = '/home/wendy/jianzhi/feedback-tasks/anamorphic-safe-insert'
cfg = json.load(open(f'{ROOT}/samples/clean-window/delivery.json'))
raw = open(f'{ROOT}/samples/clean-window/master.ppm','rb').read()
idx=2; toks=[]
while len(toks)<3:
    while raw[idx] in b' \t\n\r': idx+=1
    if raw[idx:idx+1]==b'#':
        while raw[idx] not in b'\n': idx+=1
        continue
    s=idx
    while raw[idx] not in b' \t\n\r': idx+=1
    toks.append(raw[s:idx].decode())
SW,SH,mx=map(int,toks); idx+=1
pix=raw[idx:idx+SW*SH*3]
def spx(x,y):
    if x<0 or y<0 or x>=SW or y>=SH: return (10,12,18)
    o=(y*SW+x)*3
    return (pix[o],pix[o+1],pix[o+2])

clean=rect(cfg['clean']); sar=q(cfg['sar']); theta=int(cfg['rotation'])
Mw,Mh=map(F,cfg['monitor']); Lc,Tc,Rc,Bc=clean
Wc,Hc=Rc-Lc,Bc-Tc; Wa,Ha=Wc*sar,Hc
fwd, invrot, Wp,Hp = rot_cw_map(theta,Wa,Ha)
fit=cfg['fit']
k=min(Mw/Wp,Mh/Hp) if fit=='contain' else max(Mw/Wp,Mh/Hp)
sw,sh=Wp*k,Hp*k; ox,oy=(Mw-sw)/2,(Mh-sh)/2

def m_to_s(mx,my):
    p=(mx-ox)/k; qq=(my-oy)/k
    a,b=invrot(p,qq)
    X=Lc+a/sar; Y=Tc+b
    return X,Y

RS=6
W,H=int(Mw*RS),int(Mh*RS)
buf=bytearray()
for y in range(H):
    buf.append(0)
    my=(y+0.5)/RS
    for x in range(W):
        mx=(x+0.5)/RS
        X,Y=m_to_s(mx,my)
        # 只显示净画幅内部（像素边语义：[L,R)×[T,B)），其余为监看底
        if Lc <= X < Rc and Tc <= Y < Bc:
            r,g,b=spx(int(X),int(Y))
        else:
            r,g,b=(12,15,22)
        buf += bytes((r,g,b))

def chunk(t,d):
    c=t+d
    return struct.pack('>I',len(d))+c+struct.pack('>I',zlib.crc32(c)&0xffffffff)
def write_png(path,W,H,buf):
    ihdr=struct.pack('>IIBBBBB',W,H,8,2,0,0,0)
    open(path,'wb').write(b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',ihdr)+chunk(b'IDAT',zlib.compress(bytes(buf),6))+chunk(b'IEND',b''))
write_png(f'{ROOT}/work/out/ref-monitor-{fit}.png',W,H,buf)

# source-side reference with clean + export rects
SS=8
WS,HS=SW*SS,SH*SS
sbuf=bytearray()
for y in range(HS):
    sbuf.append(0)
    for x in range(WS):
        c=spx(x//SS,y//SS)
        sbuf += bytes(c)
write_png(f'{ROOT}/work/out/ref-source.png',WS,HS,sbuf)
print('wrote refs', W,H)
