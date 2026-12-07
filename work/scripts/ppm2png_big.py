import sys, zlib, struct
src, dst, scale = sys.argv[1], sys.argv[2], int(sys.argv[3])
data = open(src,'rb').read()
idx=2; toks=[]
while len(toks)<3:
    while data[idx] in b' \t\n\r': idx+=1
    if data[idx:idx+1]==b'#':
        while data[idx] not in b'\n': idx+=1
        continue
    s=idx
    while data[idx] not in b' \t\n\r': idx+=1
    toks.append(data[s:idx].decode())
w,h,mx=map(int,toks); idx+=1
pix=data[idx:idx+w*h*3]
W,H=w*scale,h*scale
out=bytearray()
for y in range(H):
    out.append(0)
    sy=y//scale
    for x in range(W):
        sx=x//scale
        o=(sy*w+sx)*3
        out += pix[o:o+3]
def chunk(t,d):
    c=t+d
    return struct.pack('>I',len(d))+c+struct.pack('>I',zlib.crc32(c)&0xffffffff)
ihdr=struct.pack('>IIBBBBB',W,H,8,2,0,0,0)
open(dst,'wb').write(b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',ihdr)+chunk(b'IDAT',zlib.compress(bytes(out),6))+chunk(b'IEND',b''))
print("wrote",dst,W,H)
