# 植物名复核。生产构建运行 node site.cjs build。预览运行 node site.cjs，端口由 PORT 指定，默认 4173。代码与合成素材采用 CC0-1.0。

## 行为约定

- 输入法组词期间（拼音逐步变化、`input` 的 `isComposing` 为真或 `inputType` 为 `insertCompositionText`）不查询，匹配栏保持上一次确认的结果。
- 候选上屏（`compositionend` 且 `data` 非空）按输入框中的完整词查询一次，匹配栏显示“词 + 标本编号”；查不到时显示“无结果 + 该词”。
- 取消组词（`compositionend` 且 `data` 为空）不查询，输入回到组词前的值，匹配栏保留原匹配。
- 直接键入或粘贴完整名称走普通 `input`，同样只查询一次；清空输入不查询并清空匹配。
- 每次确认新词或清空都递增序号，只有属于最新序号的回复能写入匹配栏：半截拼音从不发请求，旧词迟到的回复既不会覆盖新词，也不能在清空后恢复匹配。
- 同一笔提交（`compositionend` 与其后补发的同值 `input`）只发一次查询。

## 端到端测试

脚本自行在临时端口启动 `site.cjs` 并用 Chromium 原生组词事件驱动页面，无需手动起服务：

```bash
node site.cjs build
NODE_PATH=$(npm root -g) node ../tests/e2e.cjs
```
