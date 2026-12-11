协作预览在 /preview/east 和 /preview/west，公开发布在 /release/east 和 /release/west。输入 0 代表地图中不存在的楼层。
生产构建使用 npm run build，启动使用 npm start，端口可通过 PORT 设置。项目与合成素材按 CC0-1.0 提供。

## 调试边界

- 协作预览保留调试映射（`/preview/assets/<馆区>.js.map`，含 `sourcesContent`）。零层报错时页面会读取映射，把生成代码的行号还原成对应馆区的原规则文件和行号，例如 `src/east-rule.js:3`。
- 公开发布只包含生成后的馆区脚本与页面：不产出、不下发调试映射，脚本里没有 `sourceMappingURL`，页面也没有调试定位提示。
- 只有 `/preview/assets/` 下存在 `east.js`、`west.js` 及其映射；其余静态路径（含 `/release/assets/*.map`、拼错的资源名）一律返回 404，不再用路线页兜底。`/preview/<馆区>`、`/release/<馆区>` 两个直达地址可正常打开与刷新。

## 单独重建

`npm run build` 同时重建两个版本；也可以在命令后加版本名单独重建，另一版本会保留：

```bash
npm run build -- preview
npm run build -- release
```
