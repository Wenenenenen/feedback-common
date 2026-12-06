/* 内置样例回退：与 samples/pose-correctives.json 内容一致；test/field.test.js 会逐字节语义校验。
   通过 HTTP 打开时页面优先 fetch 磁盘上的 samples 文件（可被替换为评测夹具）。 */
(function (g) {
  g.POSE_SAMPLE_FALLBACK = {"format":"vertices为基础整数坐标，faces与delta的顶点编号从零开始。delta每项为顶点编号和三个整数位移。控制量是[-32,32]内的四个整数，共用整数半径R在[1,64]。令D为四维平方距离，K=max(0,1-D/R^2)^2。对于每个顶点的每一分量，系数满足矩阵K(pi,pj)乘系数向量等于标定位移向量。当前位移为所有系数乘对应K(当前控制量,pj)之和。网格最多4096顶点。","vertices":[[0,0,0],[2,0,0],[0,2,0],[2,2,0]],"faces":[[0,1,2],[2,1,3]],"radius":5,"controls":[1,1,0,0],"poses":[{"id":11,"controls":[0,0,0,0],"delta":[[1,0,0,1]]},{"id":19,"controls":[2,3,0,0],"delta":[[3,0,1,2]]}]};
})(typeof window !== "undefined" ? window : globalThis);
