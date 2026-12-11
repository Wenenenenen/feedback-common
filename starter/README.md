# 交接简报。生产构建运行 node site.cjs build。预览运行 node site.cjs，端口由 PORT 指定，默认 4173。代码与合成素材采用 CC0-1.0。

## 行为约定

- `GET /brief?<班次>` 返回 `{ shift, lines }`，`lines` 恒为 2048 条，每条形如 `0001 东班 核对照明、挂牌、复位与工具编号`，行号补足四位，中文原样保留。
- 每次核对递增一个请求序号，只有最后一次发出的核对可以更新页面；更早发出的回复（包括失败）一律丢弃，不会盖住当前屏幕上的班次。因此先查慢班再查快班时，慢班晚到的回复不会回退页面。
- 屏幕上显示的正文与“复制简报”写进剪贴板的内容是同一份文本：首行到末行、班次、行号、字序完全一致。
- 响应用 `Vary: Accept-Encoding`。服务端按请求的 `Accept-Encoding` 与 q 值从 `br`、`zstd`、`gzip`、`deflate` 中挑一种压缩；客户端未声明支持压缩（或显式只接受 `identity`）时发送 122905 字节的 UTF-8 原文。压缩后正文约 2–5.5 KiB，远低于 8 KiB。
- 东班响应延迟 300 ms，西班、北班 20 ms，用于复现“先查的简报晚到”。

## 构建与预览

```bash
node site.cjs build
PORT=4173 node site.cjs
# 打开 http://127.0.0.1:4173/
```

## 端到端验证

```bash
node site.cjs build
NODE_PATH=$(npm root -g) node ../tests/e2e.cjs
```

测试覆盖原文与 br/gzip/deflate 三种压缩表示的正文体积和逐字节等价、三班完整显示与复制一致性、先慢后快的晚到回复、三次连续切换，以及仅接受原文的客户端。
