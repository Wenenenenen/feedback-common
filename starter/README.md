公开台入口为 /counter/east/ 和 /counter/west/，工作台入口为 /desk/east/ 和 /desk/west/。
生产构建使用 npm run build，启动使用 npm start，端口可通过 PORT 设置。项目与合成素材按 CC0-1.0 提供。

## 两个可分开部署的发布包

`npm run build` 在 `dist/` 下各生成一个自包含的发布包：

- `dist/counter/`：公开台。每个片区只有 `index.html`、`entry.js` 和只含基本费率的 `rate.js`，不含附加点数与调度备注。
- `dist/desk/`：内部工作台。在同样口径的基本费用之外，另含本区附加点数与调度备注。

两个包目录结构都与站点路径一致（`<版本>/<片区>/…`，包根就是发布根），并且各带一个 `server.mjs` 与 `package.json`。
把其中任意一个包整体拷到别处，执行 `npm start`（或 `PORT=… node server.mjs`）即可单独部署，
也可以直接把包根交给任意静态托管；两种方式都不依赖另一个包，也不依赖构建目录里的任何文件。

可以只重建其中一个包，另一个保留：

```bash
npm run build -- counter
npm run build -- desk
```

## 本地同时启动两版

`npm start` 会为两个包各起一台独立服务并打印两个地址：公开台监听 `PORT`（默认 4173），
工作台监听一个空闲端口（或单独部署时的 4174）。两台服务都只登记本版本自己的入口——
公开台服务访问 `/desk/…`、未发布片区或缺失脚本一律返回 404，工作台服务访问 `/counter/…` 同样返回 404。

交付时以两个发布包为准。单独部署某个包时，用包内自带的 `package.json` 启动即可：
`npm start`，或 `PORT=… node server.mjs`；公开包默认 4173，工作台包默认 4174。
