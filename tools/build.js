/* 构建：把引擎、样本录音/配置内联进单文件 HTML（发布用） */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const engine = fs.readFileSync(path.join(ROOT, 'src', 'engine.js'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'src', 'app.js'), 'utf8');
const tpl = fs.readFileSync(path.join(ROOT, 'src', 'index.template.html'), 'utf8');

const sampleDir = path.join(ROOT, 'extracted', 'mixer-routing');
const routing = JSON.parse(fs.readFileSync(path.join(sampleDir, 'routing.json'), 'utf8'));
const samples = {};
for (const t of routing.tracks) {
  samples[t.file] = fs.readFileSync(path.join(sampleDir, t.file)).toString('base64');
}
const bundle = { routing, files: samples };

// 引擎/应用代码用函数替换（$ 模式在函数返回值中不生效）
let out = tpl
  .replace('/*__ENGINE__*/', () => engine)
  .replace('/*__APP__*/', () => app);

// JSON 内含 $、& 等字符，绝不能直接作为 replace 的字符串参数，改用切片拼接
const marker = '"__SAMPLE_BUNDLE__"';const markerIdx = out.indexOf(marker);
if (markerIdx < 0) throw new Error('sample bundle marker missing in template');
out = out.slice(0, markerIdx) + JSON.stringify(bundle) + out.slice(markerIdx + marker.length);

const outDir = path.join(ROOT, 'dist');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'index.html'), out);
console.log('dist/index.html written:', (out.length / 1024).toFixed(1), 'KB');
