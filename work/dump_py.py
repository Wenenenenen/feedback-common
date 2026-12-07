import json, sys
ns={}
src=open(sys.argv[1]).read().split('if __name__')[0]
exec(src, ns)
raw=json.load(open(sys.argv[2]))
r=ns['run'](raw)
out=dict(width=raw['width'],height=raw['height'],regions=r['R'],
 labels=r['labels'], out=r['out'], delta=r['delta'],
 gaps=[{'x':g[0],'y':g[1],'worst_total':g[2],'offsets':g[3]} for g in r['gaps']],
 trapped=sum(1 for i in range(raw['width']*raw['height']) if any(r['delta'][c][i] for c in range(len(raw['inks'])))))
json.dump(out, open(sys.argv[3],'w'))
