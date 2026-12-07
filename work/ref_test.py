import json, base64, sys
from collections import defaultdict

def run(raw):
    W,H=raw['width'],raw['height']; inks=raw['inks']; C=len(inks)
    P=dict(trap_width=2,paper_threshold=15,color_diff_threshold=25,step_ratio=1.25,
           centerline_threshold=0.1,trap_tint=1.0,tac_limit=765,misreg_radius=2,gap_threshold=15)
    P.update(raw.get('params') or {})
    Wt=P['trap_width']; paper=P['paper_threshold']; cdt=P['color_diff_threshold']
    step=P['step_ratio']; cl=P['centerline_threshold']; tint=P['trap_tint']
    tac=P['tac_limit']; Rm=P['misreg_radius']; gapT=P['gap_threshold']
    def dec(pl):
        if isinstance(pl,dict):
            b=base64.b64decode(pl['data']); return list(b)
        return list(pl)
    plates=[dec(pl) for pl in raw['plates']]
    n=W*H
    # color id per pixel
    cid={}; colorId=[0]*n
    tuples=[]; first=[]
    for i in range(n):
        t=tuple(pl[i] for pl in plates)
        if t not in cid:
            cid[t]=len(tuples); tuples.append(t); first.append(i)
        colorId[i]=cid[t]
    # regions
    labels=[-1]*n; regionColor=[]
    for s in range(n):
        if labels[s]!=-1: continue
        rid=len(regionColor); regionColor.append(colorId[s])
        labels[s]=rid; stack=[s]
        while stack:
            p=stack.pop()
            x=p%W
            for q in ((p-1 if x>0 else -1),(p+1 if x+1<W else -1),(p-W if p>=W else -1),(p+W if p+W<n else -1)):
                if q>=0 and labels[q]==-1 and colorId[q]==colorId[s]:
                    labels[q]=rid; stack.append(q)
    R=len(regionColor)
    rsum=[0]*R; rnd=[0.0]*R; ropaque=[0]*R
    for r in range(R):
        px=first[regionColor[r]]
        s=0; nd=0.0; op=0
        for c in range(C):
            v=plates[c][px]; s+=v; nd+=v/255.0*inks[c]['nd']
            if inks[c]['opaque'] and v>=cdt: op=1
        rsum[r]=s; rnd[r]=nd; ropaque[r]=op
    ispaper=[s<paper for s in rsum]
    pairs=set()
    for y in range(H):
        for x in range(W):
            i=y*W+x
            if x+1<W:
                a,b=labels[i],labels[i+1]
                if a!=b: pairs.add((min(a,b),max(a,b)))
            if y+1<H:
                a,b=labels[i],labels[i+W]
                if a!=b: pairs.add((min(a,b),max(a,b)))
    exp={}; decs=[]
    for (a,b) in sorted(pairs):
        if ispaper[a] or ispaper[b]: continue
        pa=first[regionColor[a]]; pb=first[regionColor[b]]
        diff=max(abs(plates[c][pa]-plates[c][pb]) for c in range(C))
        if diff<cdt: continue
        if ropaque[a]!=ropaque[b]:
            src,dst=(b,a) if ropaque[a] else (a,b)
            exps=[(src,dst,Wt)]; kind='opaque'
        else:
            ndA,ndB=rnd[a],rnd[b]
            if abs(ndA-ndB)<=cl+1e-12:
                if ndA>ndB+1e-12: hi,lo=a,b
                elif ndB>ndA+1e-12: hi,lo=b,a
                else: hi,lo=max(a,b),min(a,b)
                import math
                rc=math.ceil(Wt/2); rf=math.floor(Wt/2)
                exps=[]
                if rc>=1: exps.append((lo,hi,rc))
                if rf>=1: exps.append((hi,lo,rf))
                kind='centerline'
            else:
                Lr = a if ndA<ndB else b
                Hr = b if ndA<ndB else a
                if rnd[Hr]/max(rnd[Lr],0.001)>=step:
                    exps=[(Lr,Hr,Wt)]; kind='step'
                else:
                    continue
        exp[(a,b)]=exps; decs.append((a,b,kind,exps))
    # color candidate
    cand={ci:[max(0,min(255, int(t[c]*tint+0.5))) for c in range(C)] for ci,t in enumerate(tuples)}
    trap=[[0]*n for _ in range(C)]
    for y in range(H):
        for x in range(W):
            i=y*W+x; a=labels[i]
            for q in ((i+1 if x+1<W else -1),(i+W if y+1<H else -1)):
                if q<0: continue
                b=labels[q]
                if a==b: continue
                key=(min(a,b),max(a,b))
                if key not in exp: continue
                for (src,dst,r) in exp[key]:
                    # boundary pixel in src: a if a==src else b if b==src
                    if a==src: sp=i
                    elif b==src: sp=q
                    else: continue
                    sx=sp%W; sy=sp//W
                    for dy in range(-r,r+1):
                        for dx in range(-r,r+1):
                            if dx*dx+dy*dy>r*r: continue
                            xx=sx+dx; yy=sy+dy
                            if not(0<=xx<W and 0<=yy<H): continue
                            qq=yy*W+xx
                            if labels[qq]!=dst: continue
                            cvec=cand[regionColor[src]]
                            for c in range(C):
                                if cvec[c]>trap[c][qq]: trap[c][qq]=cvec[c]
    # TAC
    out=[[0]*n for _ in range(C)]; delta=[[0]*n for _ in range(C)]
    for i in range(n):
        so=sum(plates[c][i] for c in range(C))
        ds=[max(0,trap[c][i]-plates[c][i]) for c in range(C)]
        sd=sum(ds)
        if sd==0:
            for c in range(C): out[c][i]=plates[c][i]
            continue
        if so>=tac:
            for c in range(C): out[c][i]=plates[c][i]
            continue
        if so+sd<=tac:
            for c in range(C): out[c][i]=plates[c][i]+ds[c]; delta[c][i]=ds[c]
            continue
        budget=tac-so; scale=budget/sd
        tr=[int(ds[c]*scale//1) for c in range(C)]
        rem=budget-sum(tr)
        fr=[(ds[c]*scale-tr[c],c) for c in range(C) if ds[c]>0]
        fr.sort(key=lambda t:(-t[0],t[1]))
        for k in range(rem): tr[fr[k%len(fr)][1]]+=1
        for c in range(C): out[c][i]=plates[c][i]+tr[c]; delta[c][i]=tr[c]
    # scan
    origsum=[sum(plates[c][i] for c in range(C)) for i in range(n)]
    gaps=[]
    for y in range(Rm,H-Rm):
        for x in range(Rm,W-Rm):
            i=y*W+x
            if origsum[i]<paper: continue
            total=0; offs=[]
            for c in range(C):
                best=None; bo=None
                for dx in range(-Rm,Rm+1):
                    for dy in range(-Rm,Rm+1):
                        v=out[c][(y-dy)*W+(x-dx)]
                        if best is None or v<best or (v==best and (dx<bo[0] or (dx==bo[0] and dy<bo[1]))):
                            best=v; bo=(dx,dy)
                total+=best; offs.append(bo)
            if total<gapT: gaps.append((x,y,total,offs))
    return dict(labels=labels, R=R, trap=trap, out=out, delta=delta, gaps=gaps, decs=decs, exp=exp)

if __name__=='__main__':
    raw=json.load(open(sys.argv[1]))
    r=run(raw)
    print('R',r['R'],'decs',len(r['decs']),'gaps',len(r['gaps']),'trap pixels',sum(1 for i in range(raw['width']*raw['height']) if any(r['trap'][c][i] for c in range(len(raw['inks'])))))
    import hashlib
    h=hashlib.sha256()
    for c in range(len(raw['inks'])):
        h.update(bytes(r['out'][c]))
        h.update(bytes(r['delta'][c]))
    print('outhash',h.hexdigest()[:32])
    print('gapsig',hashlib.sha256(str(sorted((g[0],g[1],g[2],tuple(g[3])) for g in r['gaps'])).encode()).hexdigest()[:32])
