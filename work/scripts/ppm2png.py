import sys
src, dst = sys.argv[1], sys.argv[2]
data = open(src,'rb').read()
assert data[:2]==b'P6'
idx=2; toks=[]
while len(toks)<3:
    while data[idx] in b' \t\n\r': idx+=1
    if data[idx:idx+1]==b'#':
        while data[idx] not in b'\n': idx+=1
        continue
    s=idx
    while data[idx] not in b' \t\n\r': idx+=1
    toks.append(data[s:idx].decode())
w,h,mx=map(int,toks)
idx+=1
pix=data[idx:idx+w*h*3]
try:
    from PIL import Image
    img=Image.frombytes('RGB',(w,h),pix)
    img=img.resize((w*8,h*8), Image.NEAREST)
    img.save(dst)
    print("PIL ok", dst)
except ImportError:
    # write PGM-ish? fallback: write a simple PNG via zlib
    import zlib, struct
    def png(path, w, h, rgb):
        def chunk(t,d):
            c=t+d
            return struct.pack('>I',len(d))+c+struct.pack('>I',zlib.crc32(c)&0xffffffff)
        raw=b''.join(b'\x00'+rgb[y*w*3:(y+1)*w*3] for y in range(h))
        ihdr=struct.pack('>IIBBBBB',w,h,8,2,0,0,0)
        open(path,'wb').write(b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',ihdr)+chunk(b'IDAT',zlib.compress(raw))+chunk(b'IEND',b''))
    png(dst,w,h,pix)
    print("builtin png ok", dst)
