# 验证脚本

Playwright 端到端检查，覆盖：16 张板渲染、基础排版样式表全页仅 1 份对象、
特批橙边只属于 04 板（含切配色/切抽审后）、抽审只显示 04/08/12/16、
日夜配色作用于所有板、注记独立且筛选/清空后保留、10 轮往返切换后样式表仍为 1 份。

## 运行

先构建并启动页面（在 `starter/` 下）：

```sh
npm run build
PORT=4173 npm start
```

Playwright 为全局安装时，在本目录建一个指向全局模块的软链，再运行：

```sh
ln -sfn "$(npm root -g)" node_modules
node verify.mjs
```

或在本目录 `npm install playwright` 后直接 `node verify.mjs`。
全部通过时退出码为 0，任一检查失败退出码为 1。
