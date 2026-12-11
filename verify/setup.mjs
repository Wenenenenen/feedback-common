// 准备端到端测试所需的两套构建产物（verify/tmp 已在 .gitignore 中）：
//   tmp/old-dist/ —— 旧版（service worker exhibit-v0），从 git 初始提交中的 lab.mjs 构建
//   tmp/new-dist/ —— 新版（service worker exhibit-v1），即当前 starter 的构建产物
// 运行：node setup.mjs
import { execSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const tmp = join(import.meta.dirname, 'tmp');
rmSync(tmp, { recursive: true, force: true });
mkdirSync(tmp, { recursive: true });

// 1. 旧版：取出初始提交 dc92d1c 里的 lab.mjs（硬编码 dist 目录），在独立目录里构建
const oldLab = join(tmp, 'old-lab');
mkdirSync(oldLab, { recursive: true });
const oldSource = execSync('git show dc92d1c:starter/lab.mjs', { cwd: root }).toString();
writeFileSync(join(oldLab, 'lab.mjs'), oldSource);
execSync('node lab.mjs build', { cwd: oldLab, stdio: 'inherit' });
cpSync(join(oldLab, 'dist'), join(tmp, 'old-dist'), { recursive: true });

// 2. 新版：重新构建当前源码并复制
execSync('npm run build', { cwd: join(root, 'starter'), stdio: 'inherit' });
cpSync(join(root, 'starter/dist'), join(tmp, 'new-dist'), { recursive: true });

console.log('setup 完成：tmp/old-dist（v0）、tmp/new-dist（v1）');
