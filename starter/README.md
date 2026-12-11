# 货签送审。生产构建运行 node site.cjs build。预览运行 node site.cjs，端口由 PORT 指定，默认 4173。代码与合成素材采用 CC0-1.0。

## 行为约定

- 选文件只在浏览器本地登记文件名与字节数供核对，主动点“送审”前不产生任何正文上传。
- 文件名经查询串 `?name=` 传递（encodeURIComponent 编码），请求体只有货签原始字节；正文上限 256 KiB，超出服务端返回 413。
- 改选或撤销会递增代次（epoch），在途送审的晚到回执不再落盘，不会盖掉当前状态。
- 同一货签送审进行中重复点“送审”只发一次请求；失败时提示并允许再次送审。

## 端到端测试

先构建并启动预览（node site.cjs build && PORT=4173 node site.cjs），然后运行：

NODE_PATH=$(npm root -g) node ../tests/e2e.cjs
