import json, sys
a=json.load(open(sys.argv[1])); b=json.load(open(sys.argv[2]))
for k in ['width','height','regions','trapped']:
    print(k, a[k], b[k], 'OK' if a[k]==b[k] else 'MISMATCH')
for k in ['labels','out','delta']:
    print(k, 'OK' if a[k]==b[k] else 'MISMATCH')
def sig(gaps):
    rows=sorted((g['x'],g['y'],g['worst_total'],tuple(tuple(o) for o in g['offsets'])) for g in gaps)
    return rows
ga=sig(a['gaps']); gb=sig(b['gaps'])
print('gaps', len(ga), len(gb), 'OK' if ga==gb else 'MISMATCH')
if ga!=gb:
    for i,(x,y) in enumerate(zip(ga,gb)) if False else []:
        pass
    for i in range(min(len(ga),len(gb))):
        if ga[i]!=gb[i]:
            print('first diff at',i, ga[i], gb[i]); break
