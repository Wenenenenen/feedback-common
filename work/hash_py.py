import json, sys, hashlib, base64
ns={}
src=open('work/ref_test.py').read().split('if __name__')[0]
exec(src, ns)
for path in sys.argv[1:]:
    raw=json.load(open(path))
    r=ns['run'](raw)
    h=hashlib.sha256()
    for c in range(len(raw['inks'])):
        h.update(bytes(r['out'][c])); h.update(bytes(r['delta'][c]))
    g=hashlib.sha256()
    for item in sorted((x[0],x[1],x[2],tuple(map(tuple,x[3]))) for x in r['gaps']):
        g.update(repr(item).encode())
    print(path, 'out+delta', h.hexdigest(), 'gaps', g.hexdigest(), 'count', len(r['gaps']))
