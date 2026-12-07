from fractions import Fraction as F
import json

data = open('/home/wendy/jianzhi/feedback-tasks/anamorphic-safe-insert/work/untrusted-samples/master.ppm','rb').read()
idx=2; toks=[]
while len(toks)<3:
    while data[idx] in b' \t\n\r': idx+=1
    if data[idx:idx+1]==b'#':
        while data[idx] not in b'\n': idx+=1
        continue
    s=idx
    while data[idx] not in b' \t\n\r': idx+=1
    toks.append(data[s:idx].decode())
W,H,mx=map(int,toks); idx+=1
pix=data[idx:idx+W*H*3]
def px(x,y):
    o=(y*W+x)*3
    return tuple(pix[o:o+3])

# find vertical color-change columns along row 10 and horizontal along col 10
def changes_line(fixed, axis):
    prev=None; bounds=[]
    n = W if axis=='x' else H
    for i in range(n):
        c = px(i,fixed) if axis=='x' else px(fixed,i)
        if prev is not None and c!=prev:
            bounds.append(i)
        prev=c
    return bounds
print("W,H",W,H)
print("vertical transitions at y=8:", changes_line(8,'x'))
print("vertical transitions at y=30:", changes_line(30,'x'))
print("horizontal transitions at x=8:", changes_line(8,'y'))
print("horizontal transitions at x=50:", changes_line(50,'y'))
# sample a grid of block centers
for y in range(0,H,4):
    row=[]
    for x in range(0,W,4):
        row.append('%02x%02x%02x'%px(x,y))
    print(y, ' '.join(row))
