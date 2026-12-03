# 碰撞通道编译器（Collision Channel Compiler）

为旧引擎有限的通知接收槽位做接触通知通道的精确配置。导入 `samples/collision-channels.json`
（同结构文件），页面用自写的精确动态规划求最优模板组合，并提供锁定 / 解锁、冲突归因、
逐对覆盖展开与配置导出。**不使用任何约束求解库。**

## 数据模型

```json
{
  "allowed":  [["货车", "闸门"], ["货车", "标牌"], ["吊篮", "闸门"]],
  "required": [["货车", "闸门"], ["吊篮", "闸门"]],
  "templates": [
    {"id": 1, "slot": 0, "from": ["货车"], "to": ["闸门", "标牌"], "cost": 1},
    {"id": 2, "slot": 0, "from": ["货车", "吊篮"], "to": ["闸门"], "cost": 3},
    {"id": 3, "slot": 1, "from": ["吊篮"], "to": ["闸门"], "cost": 0}
  ],
  "locked": []
}
```

- `allowed`：许可表，有序对 `[发起类型, 接收类型]`。模板启用后其 `from × to`
  笛卡尔积中的**每一对**通知都必须在许可表内；方向固定，不能互换。
- `required`：必报关系，最多 **16 对**，每对至少被一条启用通道覆盖。
- `templates`：最多 **96 份**；每份绑定一个槽位 `slot`（引擎共 **16 槽**，编号 0–15），
  每个槽位最多启用一份模板；`cost` 为非负代价。
- `locked`：初始锁定的模板 id；页面上可随时锁定 / 解除，锁定即强制启用并即时重算。

## 最优目标（严格字典序）

1. 启用通道数（选中模板数）最少；
2. 总代价 `Σ cost` 最小；
3. 升序模板编号序列字典序最小。

## 求解算法

`assets/solver.js` 把至多 16 对必报关系编码为 16 位掩码，按槽位逐槽做动态规划：

- 状态：`已覆盖必报掩码 → 该掩码下的最优前缀 {升序编号序列, 总代价}`；
- 每槽选项：不选，或选一份合法且未锁定的模板；含锁定模板的槽强制只选该锁定模板；
- 同一掩码只保留按三级目标比较出的最优前缀。该三元组对剩余槽位满足组合支配性
  （各槽模板集合不交），剪枝不损失全局最优；
- 锁定冲突（同槽多锁、锁定不存在的 id、锁定含许可表外通知的模板）全量收集并逐条说明原因；
- 无解时给出逐对诊断（无合法通道 / 关系不在许可表 / 槽位互斥）与最大覆盖努力方案。

## 运行

```bash
# 方式一：静态服务器（推荐，页面会直接 fetch samples/collision-channels.json）
python3 -m http.server 8231
# 浏览器打开 http://127.0.0.1:8231/index.html

# 方式二：直接双击 index.html（file:// 下样本 fetch 会失败，
# 页面自动使用与 samples/collision-channels.json 一致的内置副本）
```

页面也支持「导入 channels.json」按钮、拖放 JSON 文件、「粘贴 JSON」三种导入方式，
以及导出 / 复制最优配置 JSON。

## 验证

```bash
node tools/verify-solver.js        # 14 组断言 + 6500 例与独立全枚举暴力解对拍 + 96 模板压测
node tools/build-standalone.js     # 打包 dist/collision-channel-compiler.html（自包含单文件）
node tools/ui-check.js             # Playwright 端到端交互与截图（需本机 Playwright + Chromium）
```

`tools/ui-check.js` 默认访问 `http://127.0.0.1:8231/index.html`，可用
`CC_BASE=file://$PWD/dist/collision-channel-compiler.html node tools/ui-check.js`
对自包含构建做同样的端到端检查。

## 目录

```
index.html                  页面骨架
assets/styles.css           设计令牌与全部样式（明 / 暗主题、响应式）
assets/solver.js            纯函数精确求解器（UMD，浏览器 / Node 共用）
assets/app.js               状态、渲染、导入导出与交互
samples/collision-channels.json  样例数据
tools/verify-solver.js      求解器暴力对拍与规模验证
tools/ui-check.js           Playwright 端到端检查
tools/build-standalone.js  单文件构建
dist/                       构建产物（不入库也可随时重新生成）
```
