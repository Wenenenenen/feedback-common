import hashlib, sys, os

BS = 4096
for name in ("depot-old.bin", "depot-new.bin"):
    path = os.path.join(sys.argv[1], name)
    data = open(path, "rb").read()
    print(f"== {name}  size={len(data)}  blocks={len(data)//BS}  sha256={hashlib.sha256(data).hexdigest()}")
    for i in range(0, len(data), BS):
        blk = data[i:i+BS]
        print(f"  block {i//BS:2d}  sha={hashlib.sha256(blk).hexdigest()[:16]}  "
              f"first16={blk[:16].hex()}  last16={blk[-16:].hex()}  uniqbytes={len(set(blk))}")
