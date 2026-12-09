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
