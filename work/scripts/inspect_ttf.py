#!/usr/bin/env python3 -I
"""Read-only structural dump of sample TTFs (analysis only)."""
import struct, sys, hashlib

def u16(b,o): return struct.unpack_from('>H', b, o)[0]
def s16(b,o): return struct.unpack_from('>h', b, o)[0]
def u32(b,o): return struct.unpack_from('>I', b, o)[0]
def s32(b,o): return struct.unpack_from('>i', b, o)[0]

def checksum4(data):
    d = data + b'\0' * ((4 - len(data) % 4) % 4)
    s = 0
    for i in range(0, len(d), 4):
        s = (s + u32(d, i)) & 0xFFFFFFFF
    return s

def dump(path):
    b = open(path,'rb').read()
    print('='*80)
    print(path, len(b), 'bytes', hashlib.sha256(b).hexdigest()[:16])
    sfnt = u32(b,0); num = u16(b,4)
    print(f'sfntVersion=0x{sfnt:08X} numTables={num}')
    tables = {}
    for i in range(num):
        o = 12 + 16*i
        tag = b[o:o+4].decode('latin1')
        chk = u32(b,o+4); off = u32(b,o+8); ln = u32(b,o+12)
        raw = b[off:off+ln]
        tables[tag] = (off, ln, chk, raw)
        calc = checksum4(raw)
        flag = 'OK' if calc == chk else f'MISMATCH calc={calc:08X}'
        print(f'  {tag:5s} off={off:6d} len={ln:6d} chk={chk:08X} {flag}')
    # whole file checksum with head adjustment zeroed
    adj = u32(tables['head'][3], 8) if 'head' in tables else None
    print('  head.checkSumAdjustment =', hex(adj) if adj is not None else None)
    bb = bytearray(b)
    if 'head' in tables:
        ho = tables['head'][0]
        bb[ho+8:ho+12] = b'\0\0\0\0'
    tot = checksum4(bytes(bb))
    print(f'  whole-file sum(with head adj zeroed)={tot:08X} + adj={ (tot+adj)&0xFFFFFFFF:08X} expected B1B0AFBA')

    if 'head' in tables:
        h = tables['head'][3]
        print('  head: version', u32(h,0), 'fontRev', hex(u32(h,4)),
              'magic', hex(u32(h,12)), 'flags', u16(h,16),
              'unitsPerEm', u16(h,18), 'created', s32(h,20), 'modified', s32(h,28),
              'xMin', s16(h,36),'yMin',s16(h,38),'xMax',s16(h,40),'yMax',s16(h,42),
              'macStyle',u16(h,44),'lowestRecPPEM',u16(h,46),'indexToLocFormat',s16(h,50))
    if 'maxp' in tables:
        m = tables['maxp'][3]
        print('  maxp: version', hex(u32(m,0)), 'numGlyphs', u16(m,4))
        if len(m) >= 32:
            print('   maxPoints',u16(m,6),'maxContours',u16(m,8),'maxCompositePoints',u16(m,10),
                  'maxCompositeContours',u16(m,12),'maxZones',u16(m,14),'maxTwilightPoints',u16(m,16),
                  'maxStorage',u16(m,18),'maxFunctionDefs',u16(m,20),'maxInstructionDefs',u16(m,22),
                  'maxStackElements',u16(m,24),'maxSizeOfInstructions',u16(m,26),
                  'maxComponentElements',u16(m,28),'maxComponentDepth',u16(m,30))
    if 'hhea' in tables:
        hh = tables['hhea'][3]
        print('  hhea: asc',s16(hh,4),'desc',s16(hh,6),'gap',s16(hh,8),'advWidthMax',u16(hh,10),
              'minLSB',s16(hh,14),'minRSB',s16(hh,16),'xMaxExtent',s16(hh,18),
              'caretSlopeRise',s16(hh,20),'caretSlopeRun',s16(hh,22),'numHMetrics',u16(hh,34))
    if 'hmtx' in tables:
        hm = tables['hmtx'][3]; n = u16(tables['hhea'][3],34); ng = u16(tables['maxp'][3],4)
        print(f'  hmtx ({len(hm)} bytes, numHMetrics={n}, numGlyphs={ng}):')
        for g in range(ng):
            if g < n:
                aw, lsb = u16(hm,4*g), s16(hm,4*g+2)
            else:
                aw = u16(hm,4*(n-1)); lsb = s16(hm, 4*n + 2*(g-n))
            print(f'    gid={g:3d} advance={aw:5d} lsb={lsb:6d}')
    if 'cmap' in tables:
        dump_cmap(tables['cmap'][3])
    if 'loca' in tables and 'glyf' in tables:
        dump_loca_glyf(b, tables)
    if 'kern' in tables:
        dump_kern(tables['kern'][3])
    if 'GPOS' in tables:
        dump_gpos(tables['GPOS'][3])
    if 'name' in tables:
        dump_name(tables['name'][3])
    return tables

def dump_name(d):
    cnt = u16(d,2); so = u16(d,4)
    for i in range(cnt):
        o = 6+12*i
        pid,eid,lid,nid,ln,off = u16(d,o),u16(d,o+2),u16(d,o+4),u16(d,o+6),u16(d,o+8),u16(d,o+10)
        raw = d[so+off:so+off+ln]
        try:
            if pid in (0,3): txt = raw.decode('utf-16-be')
            else: txt = raw.decode('latin1')
        except Exception as e: txt = repr(raw)
        print(f'  name pid={pid} eid={eid} lid={lid} nid={nid}: {txt!r}')

def dump_cmap(d):
    ver = u16(d,0); n = u16(d,2)
    print(f'  cmap version={ver} numTables={n}')
    for i in range(n):
        o = 4+8*i
        pid,eid,off = u16(d,o),u16(d,o+2),u32(d,o+4)
        print(f'   subtable pid={pid} eid={eid} offset={off} format={u16(d,off)}')
        fmt = u16(d,off)
        if fmt == 4:
            dump_cmap4(d, off)
        elif fmt == 12:
            dump_cmap12(d, off)
        elif fmt == 6:
            print('    format6 firstCode',u16(d,off+6),'entryCount',u16(d,off+8))

def dump_cmap4(d, o):
    length = u16(d,o+2); segX2 = u16(d,o+6); seg = segX2//2
    print(f'    fmt4 length={length} segCountX2={segX2} segCount={seg}')
    endO = o+14
    startO = endO + segX2 + 2
    deltaO = startO + segX2
    roOffO = deltaO + segX2
    ends=[u16(d,endO+2*i) for i in range(seg)]
    starts=[u16(d,startO+2*i) for i in range(seg)]
    deltas=[s16(d,deltaO+2*i) for i in range(seg)]
    roffs=[u16(d,roOffO+2*i) for i in range(seg)]
    glyphO = roOffO + segX2
    for i in range(seg):
        extra=''
        if roffs[i]!=0:
            # address of idRangeOffset field itself = roOffO+2*i
            fieldAddr = roOffO+2*i
            for c in range(starts[i], ends[i]+1):
                p = fieldAddr + roffs[i] + 2*(c-starts[i])
                if p+2 <= o+length:
                    g = u16(d,p)
                    g = (g + deltas[i]) & 0xFFFF if roffs[i]==0 else g
                    extra += f' U+{c:04X}->g{g}'
                else:
                    extra += f' U+{c:04X}->OOB'
        else:
            gs=[]
            for c in range(starts[i], ends[i]+1):
                g=(c+deltas[i])&0xFFFF
                gs.append(f'U+{c:04X}->g{g}')
            extra=' '+' '.join(gs)
        print(f'     seg{i}: start=0x{starts[i]:04X} end=0x{ends[i]:04X} delta={deltas[i]} ro={roffs[i]}{extra}')

def dump_cmap12(d,o):
    length=u32(d,o+4); ng=u32(d,o+12)
    print(f'    fmt12 length={length} numGroups={ng}')
    for i in range(ng):
        g=o+16+12*i
        sc,ec,sg = u32(d,g),u32(d,g+4),u32(d,g+8)
        print(f'     group{i}: U+{sc:04X}..U+{ec:04X} -> gid {sg} (count {ec-sc+1})')

def dump_loca_glyf(b, tables):
    head=tables['head'][3]; fmt=s16(head,50)
    loca_off=loca_t=tables['loca'][0]; loca_len=tables['loca'][2]
    glyf_off=tables['glyf'][0]
    ng=u16(tables['maxp'][3],4)
    loca_raw=tables['loca'][3]
    loc=[]
    if fmt==0:
        for g in range(ng+1): loc.append(u16(loca_raw,2*g)*2)
    else:
        for g in range(ng+1): loc.append(u32(loca_raw,4*g))
    print(f'  loca format={fmt} glyf off={glyf_off}:')
    for g in range(ng):
        s,e = loc[g],loc[g+1]
        if s==e:
            print(f'    gid={g:3d} EMPTY (loca {s}..{e})')
            continue
        go = glyf_off+s
        nr = s16(b,go)
        xMin,yMin,xMax,yMax = s16(b,go+2),s16(b,go+4),s16(b,go+6),s16(b,go+8)
        print(f'    gid={g:3d} glyf[{s}..{e}] len={e-s} numberOfContours={nr} bbox=({xMin},{yMin})-({xMax},{yMax})')
        if nr >= 0:
            dump_simple(b, go, e-s, nr)
        else:
            dump_composite(b, go, e-s)

def dump_simple(b, o, ln, nr):
    p=o+10
    ends=[u16(b,p+2*i) for i in range(nr)]; p+=2*nr
    instrLen=u16(b,p); p+=2+instrLen
    npts=ends[-1]+1 if nr else 0
    flags=[]
    while len(flags)<npts:
        f=b[p]; p+=1; flags.append(f)
        if f & 0x08:
            rep=b[p]; p+=1
            for _ in range(rep): flags.append(f)
    xs=[]; ys=[]
    for f in flags:
        if f & 0x02:  # x short
            v=b[p]; p+=1
            xs.append(v if (f&0x10) else -v)
        elif not (f & 0x10):
            xs.append(s16(b,p)); p+=2
        else:
            xs.append(0)
    for f in flags:
        if f & 0x04:
            v=b[p]; p+=1
            ys.append(v if (f&0x20) else -v)
        elif not (f & 0x20):
            ys.append(s16(b,p)); p+=2
        else:
            ys.append(0)
    ax=0; ay=0; pts=[]
    for i in range(npts):
        ax+=xs[i]; ay+=ys[i]; pts.append((ax,ay,flags[i]))
    on=[bool(f&1) for f in flags]
    print('       pts (x,y,onCurve,flag):')
    for i,(x,y,f) in enumerate(pts):
        print(f'         [{i:2d}] ({x:6d},{y:6d}) on={on[i]} f=0x{f:02X}')
    # contour decomposition
    start=0
    for ci,end in enumerate(ends):
        seg=pts[start:end+1]; onseg=[on[i] for i in range(start,end+1)]
        print(f'       contour{ci} n={len(seg)} onFlags={onseg}')
        start=end+1

def dump_composite(b, o, ln):
    p=o+10
    depth=0
    while True:
        flags=u16(b,p); gid=u16(b,p+2); p+=4
        print(f'       COMPONENT gid={gid} flags=0x{flags:04X} at glyf+{p-4-o}')
        if flags & 0x0001:  # ARG_1_AND_2_ARE_WORDS
            a1=s16(b,p); a2=s16(b,p+2); p+=4
            print(f'         args words: {a1},{a2}')
        else:
            a1=b[p]; a2=b[p+1]; p+=2
            print(f'         args bytes: {a1},{a2}')
        if flags & 0x0002: print('         ARGS_ARE_XY_VALUES')
        if flags & 0x0008: print('         WE_HAVE_A_SCALE')
        if flags & 0x0040: print('         WE_HAVE_AN_X_AND_Y_SCALE')
        if flags & 0x0080: print('         WE_HAVE_A_TWO_BY_TWO')
        if flags & 0x0020: print('         MORE_COMPONENTS')
        if flags & 0x0100: print('         WE_HAVE_INSTRUCTIONS')
        if flags & 0x0200: print('         USE_MY_METRICS')
        if flags & 0x0400: print('         OVERLAP_COMPOUND')
        if flags & 0x0800: print('         SCALED_COMPONENT_OFFSET')
        if flags & 0x1000: print('         UNSCALED_COMPONENT_OFFSET')
        if flags & 0x0008:
            sc=s16(b,p)/16384.0; p+=2; print(f'         scale={sc:.6f}')
        elif flags & 0x0040:
            sx=s16(b,p)/16384.0; sy=s16(b,p+2)/16384.0; p+=4; print(f'         xScale={sx:.6f} yScale={sy:.6f}')
        elif flags & 0x0080:
            m=[s16(b,p+2*k)/16384.0 for k in range(4)]; p+=8
            print(f'         matrix F2Dot14: [{m[0]:.6f},{m[1]:.6f};{m[2]:.6f},{m[3]:.6f}] det={m[0]*m[3]-m[1]*m[2]:.6f}')
        if not (flags & 0x0020): break
        depth+=1
        if depth>12: print('         TOO DEEP'); break
    if flags & 0x0100:
        il=u16(b,p); p+=2+il
    print(f'       composite end p offset within glyf = {p-o}, record len={ln}')

def dump_kern(d):
    n=u16(d,2)
    print(f'  kern version=0x{u16(d,0):04X} numTables={n}')
    p=4
    for t in range(n):
        ver=u16(d,p); ln=u16(d,p+2); cov=u16(d,p+4)
        print(f'   kern subtable ver={ver} len={ln} coverage=0x{cov:04X} format={cov>>8} flags={cov&0xFF}')
        fmt=cov>>8
        if fmt==0:
            q=p+6
            nPairs=u16(d,q); searchRange=u16(d,q+2); entrySelector=u16(d,q+4); rangeShift=u16(d,q+6)
            print(f'    format0 nPairs={nPairs}')
            q+=8
            for i in range(nPairs):
                left,right=u16(d,q),u16(d,q+2); val=s16(d,q+4); q+=6
                print(f'      ({left},{right}) -> {val} fu')
        p+=ln

def dump_gpos(d):
    # GPOS header: version u16 (1.0 or 1.1 with script list offset etc)
    ver=u16(d,0)
    print(f'  GPOS version=0x{ver:04X} (low={u16(d,2)})')
    scriptOff=u16(d,4); featOff=u16(d,6); lookupOff=u16(d,8)
    print(f'   scriptListOff={scriptOff} featureListOff={featOff} lookupListOff={lookupOff}')
    dump_gpos_scripts(d, scriptOff)
    dump_gpos_features(d, featOff)
    dump_gpos_lookups(d, lookupOff)

def dump_gpos_scripts(d, off):
    n=u16(d,off)
    print(f'   ScriptList n={n}')
    for i in range(n):
        rec=off+2+6*i
        tag=d[rec:rec+4].decode('latin1'); so=u16(d,rec+4)
        so_abs=off+so
        default=u16(d,so_abs)
        cnt=u16(d,so_abs+2)
        print(f'    Script {tag} at {rec}: defaultLangSys off {so} -> {so_abs}, langCount={cnt}')
        # dump default langsys
        lo=so_abs+default
        lookupOrder=u16(d,lo); reqFeat=u16(d,lo+2); featCnt=u16(d,lo+4)
        idxs=[u16(d,lo+6+2*k) for k in range(featCnt)]
        print(f'      DefaultLangSys lookupOrder={lookupOrder} reqFeatureIndex={reqFeat} featureIndices={idxs}')
        for k in range(cnt):
            lr=so_abs+4+6*k
            lt=d[lr:lr+4].decode('latin1'); lso=u16(d,lr+4)
            lo2=so_abs+lso
            fc=u16(d,lo2+4); fi=[u16(d,lo2+6+2*j) for j in range(fc)]
            print(f'      Lang {lt}: featureIndices={fi}')

def dump_gpos_features(d, off):
    n=u16(d,off)
    print(f'   FeatureList n={n}')
    for i in range(n):
        rec=off+2+6*i
        tag=d[rec:rec+4].decode('latin1'); fo=u16(d,rec+4)
        fo_abs=off+fo
        params=u16(d,fo_abs); lcnt=u16(d,fo_abs+2)
        idxs=[u16(d,fo_abs+4+2*k) for k in range(lcnt)]
        print(f'    Feature {tag} params={params} lookupIndices={idxs}')

def dump_gpos_lookups(d, off):
    n=u16(d,off)
    print(f'   LookupList n={n}')
    for i in range(n):
        lo=u16(d,off+2+2*i); abso=off+lo
        lt=u16(d,abso); flag=u16(d,abso+2); subCnt=u16(d,abso+4)
        print(f'    Lookup[{i}] type={lt} flag=0x{flag:04X} subtableCount={subCnt}')
        for k in range(subCnt):
            so=u16(d,abso+6+2*k); sa=abso+so
            fmt=u16(d,sa)
            print(f'      Subtable[{k}] off={so} format={fmt} at {sa}')
            if lt==2:
                dump_pairpos(d, sa, fmt)

def dump_coverage(d, o):
    fmt=u16(d,o)
    if fmt==1:
        n=u16(d,o+2); gs=[u16(d,o+4+2*i) for i in range(n)]
        return f'CovFmt1 n={n} gids={gs}'
    else:
        n=u16(d,o+2); groups=[]
        for i in range(n):
            g=o+4+6*i
            groups.append((u16(d,g),u16(d,g+2),u16(d,g+4)))
        return f'CovFmt2 n={n} ranges={groups}'

def dump_classdef(d, o):
    fmt=u16(d,o)
    if fmt==1:
        start=u16(d,o+2); n=u16(d,o+4)
        classes=[u16(d,o+6+2*i) for i in range(n)]
        return f'ClassDefFmt1 startGid={start} classes={classes}'
    else:
        n=u16(d,o+2); recs=[]
        for i in range(n):
            g=o+4+6*i; recs.append((u16(d,g),u16(d,g+2),u16(d,g+4)))
        return f'ClassDefFmt2 n={n} ranges={recs}'

def dump_pairpos(d,o,fmt):
    if fmt==1:
        covOff=u16(d,o+2); valFmt=u16(d,o+4); cnt=u16(d,o+6)
        print(f'        PairPosFmt1 coverage={dump_coverage(d,o+covOff)} valueFormat=0x{valFmt:04X} pairSetCount={cnt}')
        for i in range(cnt):
            pso=u16(d,o+8+2*i); psa=o+pso
            pc=u16(d,psa)
            pairs=[]
            q=psa+2
            for j in range(pc):
                g2=u16(d,q); v1=read_value(d,q+2,valFmt); q+=2+value_size(valFmt)
                v2=read_value(d,q,valFmt) if valFmt & 0xFFFF else 0
                q+=value_size(valFmt)
                pairs.append((g2,v1,v2))
            print(f'          PairSet[{i}] (first gid from coverage index {i}) pairs={pairs}')
    else:
        covOff=u16(d,o+2); vf1=u16(d,o+4); vf2=u16(d,o+6)
        c1off=u16(d,o+8); c2off=u16(d,o+10); rc=u16(d,o+12); cc=u16(d,o+14)
        print(f'        PairPosFmt2 coverage={dump_coverage(d,o+covOff)}')
        print(f'          valueFormat1=0x{vf1:04X} valueFormat2=0x{vf2:04X} class1={dump_classdef(d,o+c1off)}')
        print(f'          class2={dump_classdef(d,o+c2off)} classCount1={rc} classCount2={cc}')
        sz1=value_size(vf1); sz2=value_size(vf2)
        q=o+16
        for a in range(rc):
            for b in range(cc):
                v1=read_value(d,q,vf1) if sz1 else {}
                q+=sz1
                v2=read_value(d,q,vf2) if sz2 else {}
                q+=sz2
                if v1 or v2:
                    print(f'          classPair ({a},{b}) v1={v1} v2={v2}')

def value_size(vf):
    s=0
    for bit,sz in [(0x0001,2),(0x0002,2),(0x0004,2),(0x0008,2),(0x0010,4),(0x0020,4),(0x0040,4),(0x0080,4)]:
        if vf&bit: s+=sz
    return s

def read_value(d,o,vf):
    out={}
    names=[(0x0001,'xPlaced'),(0x0002,'yPlaced'),(0x0004,'xAdvance'),(0x0008,'yAdvance'),
           (0x0010,'xPlaDevice'),(0x0020,'yPlaDevice'),(0x0040,'xAdvDevice'),(0x0080,'yAdvDevice')]
    for bit,name in names:
        if vf&bit:
            if bit in (0x0010,0x0020,0x0040,0x0080):
                out[name]=u16(d,o); o+=2
            else:
                out[name]=s16(d,o); o+=2
    return out

if __name__=='__main__':
    for p in sys.argv[1:]:
        dump(p)
