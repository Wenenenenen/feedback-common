set -e
for f in work/cases/thinline.json work/cases/opaque.json work/cases/tac.json work/cases/centerline.json work/cases/smallstep.json work/cases/tiny2.json work/cases/nonsquare.json work/cases/big8.json; do
  b=$(basename "$f" .json)
  node work/dump_js.mjs "$f" "work/js_$b.json"
  python3 -I work/dump_py.py work/ref_test.py "$f" "work/py_$b.json"
  echo "== $b"
  python3 -I work/compare.py "work/js_$b.json" "work/py_$b.json"
done
