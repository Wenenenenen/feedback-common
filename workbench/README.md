# 窑班交接底稿（kiln-roster-return）

窑班值守在交接板写未交班备注，中途要翻「温区释义」和「停窑边界」两份说明。

- 未交班的备注随本标签页保留：翻两份说明、用前进后退或整页返回交接板，都能接着写。
- 两份说明各有可直达的地址（`/glossary`、`/limits`），前进后退回到相应说明。
- 交班后旧备注即清除；退回交班前的历史位置也找不回旧字。
- 三页共用一份前端文档；站内切换只改地址与视图，不再请求交接板文档。
  首次打开交接板后，来回浏览两份说明并返回，交接板文档新增 0 次请求——
  即使浏览器没有保留离开的页面（关闭前进后退缓存）也一样。

## 运行

```bash
cd workbench
node server.cjs build   # 生成 dist/index.html
node server.cjs         # 默认 http://localhost:4173/，可用 PORT 设置
```

`server.cjs` 的 `/hits` 返回交接板文档请求累计数（`/board` 与 `/` 各计一次，
说明页共用同一份文档不计数；304 条件验证不计为新的一次请求）。

## 验收

```bash
cd workbench
NODE_PATH="$(npm root -g)" node tests/functional.mjs
```

真实 Chromium（Playwright）逐项检查文档直达与标题、草稿随标签页保留与续写、
前进后退回到对应说明、交班清除且历史位置找不回、标签页隔离，
以及「关闭 bfcache」与「直接改地址整页往返」两种情形下交接板文档零新增请求。
对原始版本运行会失败（交班后 `pageshow` 清空输入框、返回时重新请求交接板文档）。

## 实现要点

- 单文档 + `history.pushState`：点击站内链接只推历史并切换视图，不重新加载文档；
  `popstate` 按 `location.pathname` 渲染对应说明。
- 草稿保存在 `sessionStorage`（按标签页隔离），不写入 `history.state`；
  输入即存、离开交接板前与 `pagehide` 时再存一次，`pageshow`/`popstate` 回到交接板时按草稿重设输入框。
- 交班时清空 `sessionStorage`，因此任何历史位置、刷新或整页返回都读不到旧字。
- 文档以 `Cache-Control: private, no-cache` + `ETag` 下发，浏览器可缓存并条件验证，
  前进后退复用缓存中的交接板文档，不产生新的文档请求。

素材按 CC0-1.0 提供。
