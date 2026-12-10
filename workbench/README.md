# 堤闸巡检交接（intake-anchor-lock）

交接补记在闸位列表上方插入/撤回时，保持正在录入的那道闸在视口中不动：
64 道闸位的列表里，补记插入或撤回过程中，聚焦输入框相对浏览器视口的纵向位移为 0（要求 ≤ 2 CSS 像素）。
补记只追加在闸位之前、按到达顺序排列；撤回只清补记；已录读数与输入文字选区都留在原闸位；
在补记尚未到达时撤回，迟到的补记不会再冒出来。

## 运行

```bash
cd workbench
node server.cjs build   # 生成 dist/index.html
node server.cjs         # 默认 http://localhost:4173/，可用 PORT 指定
```

`/notes` 每次返回一批交接补记（默认 4 条，约 650 ms 后到达），可用查询参数调整：
`/notes?count=16&delay=1500`（count 0–64，delay 0–30000 ms）。

## 验收

```bash
cd workbench
node tests/functional.mjs
```

无头 Chromium（默认取 Playwright 缓存中的 chromium-1255，可用 `CHROME=/path/to/chrome` 指定）逐帧量测输入框位移，
并检查补记顺序、撤回语义、读数与选区、撤回竞态；同一脚本对原始版本会报出 144/576 px 的位移与失焦。

## 实现要点

- 闸位与输入框只在页面载入时创建一次，补记的增删不触碰闸位节点，因此读数和光标天然留在原处。
- 插入/撤回时以闸位表为锚点：先记 `main.getBoundingClientRect().top`，改完 DOM 后把差值补进 `#box.scrollTop`，
  同步完成、无过渡动画；`#box` 设 `overflow-anchor:none`，避免浏览器原生滚动锚定与手动补偿叠加。
- 工具栏按钮在 `mousedown` 时阻止默认行为并记下输入框选区，点击过程不会抢走焦点；若焦点仍被移走，则在改完 DOM 后恢复。
- 每次接收带一个代次编号；撤回时推进代次并 `AbortController.abort()` 在途请求，迟到的响应因代次不符被丢弃。

页面素材按 CC0-1.0 提供。
