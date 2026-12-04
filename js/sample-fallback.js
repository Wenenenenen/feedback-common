/*
 * 内置样例兜底：仅当页面以 file:// 直接打开、浏览器阻止 fetch('samples/tide-map.json')
 * 时使用。内容必须与 samples/tide-map.json 完全一致；通过本地静态服务器访问时
 * 永远优先读取真实的 samples/tide-map.json。
 */
window.TIDE_SAMPLE_FALLBACK = {"height":[[0,1,3],[1,0,4],[2,2,5]],"inlets":[[0,0]],"barriers":[{"a":[0,0],"b":[0,1],"crest":4}],"level":2};
