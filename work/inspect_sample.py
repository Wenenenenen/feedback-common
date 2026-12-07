import json, base64, zlib, struct, sys
sys.path
p='/tmp/ink-cases/label_plates.json'
d=json.load(open(p))
W,H=d['width'],d['height']; C=len(d['inks'])
plates=[]
for pl in d['plates']:
    if isinstance(pl,dict):
        raw=base64.b64decode(pl['data'])
        plates.append(list(raw))
    else:
        plates.append(pl)
print(W,H,C, [len(x) for x in plates])
# unique colors
from collections import Counter
cnt=Counter()
for i in range(W*H):
    cnt[tuple(pl[i] for pl in plates)]+=1
print('unique colors',len(cnt))
for col,n in cnt.most_common(20):
    s=sum(col)
    nd=sum((col[c]/255.0)*d['inks'][c]['nd'] for c in range(C))
    print(col,n,'paper',s<d['params']['paper_threshold'],'nd',round(nd,3))
# write png
def png(rows,W,H,path):
    raw=b''.join(b'\x00'+bytes(rows[y]) for y in range(H))
    def chunk(t,d):
        c=t+d
        return struct.pack('>I',len(d))+c+struct.pack('>I',zlib.crc32(c)&0xffffffff)
    ihdr=struct.pack('>IIBBBBB',W,H,8,2,0,0,0)
    open(path,'wb').write(b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',ihdr)+chunk(b'IDAT',zlib.compress(raw))+chunk(b'IEND',b''))
rows=[]
for y in range(H):
    row=[]
    for x in range(W):
        i=y*W+x
        r=g=b=255
        for c in range(C):
            v=plates[c][i]
            if v:
                rgb=d['inks'][c]['rgb']
                # subtractive-ish multiply
                pass
        # simple additive over white
        rr=gg=bb=255
        for c in range(C):
            v=plates[c][i]/255.0
            rgb=d['inks'][c]['rgb']
            rr-= v*(255-rgb[0]); gg-= v*(255-rgb[1]); bb-= v*(255-rgb[2])
        row += [max(0,int(rr)),max(0,int(gg)),max(0,int(bb))]
    rows.append(row)
png(rows,W,H,'sample.png')
print('wrote sample.png')
