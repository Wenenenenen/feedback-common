# 变电站继电保护定值审阅台

用于审阅和校核变电站馈线反时限过流保护定值、配合曲线及整站签发汇总的本地 Web 应用。

## 构建与启动

```bash
cd workbench
npm install
npm run build
PORT=4173 npm start
```

启动后在浏览器访问 `http://127.0.0.1:4173`。

## 主要路由

- `/`：默认站场（东郊 110kV 变电站，16 条馈线）定值台账与校核工作区，支持 `?station=east-110kv|plant-35kv|metro-220kv`
- `/feeder/:id`：直达指定馈线的定值编辑视图（如 `/feeder/E-04`、`/feeder/M-180`）
- `/feeder/:id/curve`：保护配合曲线与参考设备对照视图
- `/dossier`：整站定值合规校核与签发差异预览

## 自定义站场导入格式

顶栏「导入站场 JSON」支持导入包含 `id`、`name`、`voltageLevel`、`incomers`、`feeders` 字段的站场配置文件，结构与 `src/data/east-110kv.json` 一致。

## 模块与按需加载

为控制冷启动传输量，数据与视图按路由拆分，互不夹带：

- 台账 / 直达馈线：`src/views/ledger.js`、`src/data/stations.js`（按站场分块加载 `src/data/<station>.json`）、`src/data/advisory.js`（站场通告，随 `main` 同步加载）
- 配合曲线：`src/views/curve-view.js`、`src/curve/catalog-data.js`（420 台设备库）、`src/curve/extended-data.js`（80 台扩展熔断器）——台账与签发路由不加载
- 整站签发：`src/views/dossier-view.js`、`src/dossier/clauses-data.js`（300 条条款库）、`src/dossier/templates-data.js`、`src/data/archive.js`（历史归档）——台账与曲线路由不加载
- 纯计算逻辑位于 `src/curve/math.js`、`src/dossier/engine.js`，可被任意路由复用而不拖入数据

数据由 `npm run generate-data` 统一生成到上述 `src/**/*-data.js` 与 `src/data/*.json`。
