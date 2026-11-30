/* 校验 Worker：主线程发来归一化后的试画与模板，回传结果与耗时。 */
importScripts('matcher.js');
self.onmessage = function (e) {
  var d = e.data;
  var t0 = performance.now();
  var out = Matcher.matchAttempt(d.attempt, d.templates, d.holdCost);
  var elapsed = performance.now() - t0;
  self.postMessage({ results: out.results, cellsUsed: out.cellsUsed, elapsed: elapsed });
};
