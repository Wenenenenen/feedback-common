// sample-data.js — 内置示例，与 samples/surface-transfer.json 内容一致（由构建脚本生成，勿手改）
// 用于 file:// 直接打开或离线预览；通过 http 服务时 app 会优先 fetch 仓库中的样例文件。
(function (root, factory) {
  const data = {"format":"vertices为局部三维坐标。triangles每张面有全局唯一id、零基顶点v、材质号与逐角线性RGB颜色。transform为局部到世界的三行四列仿射矩阵。query的p与n在世界坐标中，materials列许可材质，maxD2为平方距离上限。几何、距离可用数字或分数字符串。","sources":[{"vertices":[[0,0,0],[2,0,0],[0,2,0],[2,2,0]],"triangles":[{"id":4,"v":[0,1,2],"material":1,"rgb":[[1,0,0],[0,1,0],[0,0,1]]},{"id":7,"v":[1,3,2],"material":2,"rgb":[[0,1,0],[1,1,0],[0,0,1]]}],"transform":[[1,0,0,0],[0,1,0,0],[0,0,1,0]]}],"queries":[{"id":1,"p":["1/2","1/2",1],"n":[0,0,1],"materials":[1],"maxD2":4},{"id":2,"p":["3/2","3/2",1],"n":[0,0,1],"materials":[1,2],"maxD2":4}]};
  if (typeof module !== 'undefined' && module.exports) module.exports = data;
  if (typeof window !== 'undefined') window.SAMPLE_SURFACE = data;
})(typeof self !== 'undefined' ? self : this, function () {});
