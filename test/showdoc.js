const { makeFuzzDoc } = require('./fuzzlib.js');
const seed = parseInt(process.argv[2] || '2', 10);
const doc = makeFuzzDoc(seed);
let eid = 0;
console.log('outer n', doc.outer.vertices.length, 'holes', doc.holes.length);
doc.outer.vertices.forEach((v, i) => console.log(`O${i} (${v[0].toFixed(2)},${v[1].toFixed(2)}) eid${eid++}`, JSON.stringify(doc.outer.edges[i])));
doc.holes.forEach((h, hi) => {
  console.log('HOLE', hi);
  h.vertices.forEach((v, i) => console.log(`  H${hi}V${i} (${v[0].toFixed(2)},${v[1].toFixed(2)}) eid${eid++}`, JSON.stringify(h.edges[i])));
});
