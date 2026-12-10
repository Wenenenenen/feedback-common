# 挂毯纹样配片桌

项目使用 Node.js 22。执行 `npm run build` 生成发布目录，再执行 `npm start` 启动，默认端口 8080，可用 `PORT` 更改。打开首页，地址参数 `size` 可选择 1 到 144 的样本规模（缺省 144）。

示例场景：展陈挂毯由四种母纹反复拼成，144 块拼片铺开时同一母纹图会被不同位置反复传输。展陈师调整一片方向时，同母纹的其它拼片也跟着转；取下一块以后，后面拼片的位置似乎向前挪。

## 实现约定

- **稳定编号即槽位身份**：编号 `1..size` 固定对应网格中的同一个槽位（DOM 节点 `[data-slot-id]`），母纹按 `(编号-1) % 4 + 1` 分配为 `m1..m4`。取下拼片只把该槽位切换为虚线空位（`[data-empty="true"]`，仍显示原编号 `No.k`），不删除槽位、不做数组 `splice`，所以前后拼片的网格位置与顺序永远不变。
- **每片独立朝向**：每个槽位持有自己的 `turn`（0/90/180/270），「转动指定纹样」只把 `#item` 所填编号那一片顺时针转 90°，并写入该槽位的 `data-turn` 与图片 `transform: rotate(...)`；同母纹的其它拼片（如 1 与 5、72 与 76）互不影响。点击任意拼片会把其编号填入 `#item`，方便按片操作。
- **刷新可核对**：铺排状态（每片转角、已取下的编号）按 `tapestry-motif-sheet:v1:size=<n>` 分键保存在 `localStorage`；刷新页面后恢复同样的 144 个槽位、空位与朝向。页面暴露 `window.__tapestry`（`slots()`、`counts()`、`svgBodyEntries()`）供自动化核对。
- **母纹正文最多四份**：四种母纹各只有一个稳定 URL `data/m1.svg … data/m4.svg`（不带 `?slot=` 之类的查询串），144 个 `<img>` 共用同一地址，空缓存首次铺排时浏览器只请求四份母纹正文；`serve.mjs` 对 SVG 发送 `ETag`/`Last-Modified` 与 `Cache-Control: public, max-age=31536000, immutable`，刷新时命中本地缓存、无母纹正文传输。
- **交互零新增母纹传输**：网格与 `<img>` 只在首次铺开时构建一次；转动、取下、铺回、重复点击「铺开拼片」都只原地同步 `dataset`、`transform` 与空位类名，不重建图片、不改 `src`、不发新请求。
- **控件契约保持兼容**：`#b1` 铺开拼片（幂等同步当前状态）、`#b2` 转动 `#item` 指定编号、`#b3` 取下 `#item` 指定编号、`#b4` 铺回空位（把所有取下的拼片放回原编号并保留各自朝向）；`#status` 为 aria-live 状态行；每次操作期间 `document.body.dataset.ready` 为 `busy`，完成后为 `yes`，失败为 `error`。
- 母纹 SVG 为合成素材：同一种几何（朝右三角 + 顶部方位点）配四种色相，方位点让旋转结果在截图中也可直接核对。

## 本地核对

```bash
npm run build
PORT=8080 npm start
# 浏览器打开 http://127.0.0.1:8080/?size=144
```

可用无头浏览器核对资源计数：

```js
performance.getEntriesByType('resource')
  .filter(r => r.name.includes('.svg') && r.encodedBodySize > 0).length
// 满铺 144 片并点过「铺开拼片」后应为 4；转动/取下任意拼片后不再增加。
```

页面及合成样本采用 CC0-1.0。
