/* 内置样例：与 samples/trail-closure-detours.json 保持一致（由 tools 生成，勿手改） */
(function(g){
  const data = {"start":"营地","end":"灯台","nodes":[{"id":"营地","xy":[0,0]},{"id":"溪边","xy":[2,0]},{"id":"山嘴","xy":[2,2]},{"id":"灯台","xy":[4,0]}],"roads":[{"id":1,"a":"营地","b":"溪边","cost":2},{"id":2,"a":"溪边","b":"灯台","cost":2},{"id":3,"a":"营地","b":"山嘴","cost":3},{"id":4,"a":"山嘴","b":"灯台","cost":3},{"id":5,"a":"营地","b":"溪边","cost":3}]};
  if (typeof module!=="undefined" && module.exports) module.exports = data;
  else g.TRAIL_SAMPLE = data;
})(typeof globalThis!=="undefined"?globalThis:this);
