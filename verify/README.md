# 离线边界端到端验证

用 Playwright（Chromium）驱动真实浏览器，验证 service worker 从旧版 `exhibit-v0`
升级到新版 `exhibit-v1` 后的离线行为。Playwright 取全局安装（本机已有
`~/.cache/ms-playwright` 缓存），不改动 starter 的依赖。

## 运行

```bash
node setup.mjs
NODE_PATH=$(npm root -g) node e2e.mjs
```

- `setup.mjs` 生成 `tmp/`（已 gitignore）：
  - `tmp/old-dist/`：旧版构建，取自初始提交 `dc92d1c` 的 `lab.mjs`（v0 SW）
  - `tmp/new-dist/`：新版构建，即当前 `starter` 执行 `npm run build` 的产物（v1 SW）
- `e2e.mjs` 自带静态服务器，在同一 origin 上切换两套构建，真实触发 SW 升级；
  用浏览器上下文的离线模式模拟断网，并直接读取 `window.caches` 校验缓存条目。

## 覆盖的验收点

1. 对照组：旧版断网仍能打开工作单正文；未备好的厅会串到另一个厅的展品。
2. 工作单在线可正常打开；离线缓存中工作单页面与专用文件合计始终为 0 条；
   断网重开不显示正文。
3. 断网时只展示已备好且地址对得上的本厅内容；未备好的厅显示“暂无离线内容”，
   不串厅、不含其他厅展品数据。
4. 两厅在旧版均已备好时，升级后断网刷新仍各自查到原来的展品；
   工作单资源不迁移，旧缓存 `exhibit-v0` 被删除。
