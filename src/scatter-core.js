// src/scatter-core.js —— 兼容入口。
// 核心实现统一在 ./core.js；此文件仅做同名再导出，方便验收脚本按任务族
// 惯用路径 `src/scatter-core.js` 直接 import analyzePixel / computeRGB 等。
export * from './core.js';
