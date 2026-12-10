// 发布构建：把 src 下的页面与后台计算 Worker 复制到 dist/。
// 无第三方依赖，Node.js 22 直接运行：node build.mjs（即 npm run build）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const distRoot = path.join(here, 'dist');
const dataRoot = path.join(distRoot, 'data');

fs.mkdirSync(dataRoot, { recursive: true });

// [源文件（相对项目根）, 目标文件（相对 dist）]
const assets = [
  [path.join('src', 'index.html'), path.join('index.html')],
  [path.join('src', 'app.js'), path.join('app.js')],
  [path.join('src', 'worker.js'), path.join('data', 'worker.js')],
];

for (const [sourceRel, targetRel] of assets) {
  const source = path.join(here, sourceRel);
  const target = path.join(distRoot, targetRel);
  if (!fs.existsSync(source)) throw new Error(`缺少构建源文件：${sourceRel}`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
  console.log(`build: ${sourceRel} -> dist/${targetRel}`);
}

console.log('build ok');
