/*
 * tools/build-page.mjs —— 把 src/fbr1.js 与内置 demo.fbr 注入 index.html 模板，
 * 生成完全自包含的 dist/index.html（file:// 双击即可运行，无外部请求）。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const tpl = readFileSync(join(root, 'index.html'), 'utf8');
const engine = readFileSync(join(root, 'src', 'fbr1.js'), 'utf8');
const demo = readFileSync(join(root, '_unzip', 'fax-stripes', 'demo.fbr'));

const demoLiteral = 'new Uint8Array([' + Array.from(demo).join(',') + '])';

let out = tpl
  .replace('<script src="fbr1.js"></script>',
    '<script>\n/* ===== src/fbr1.js 内联开始 ===== */\n' + engine + '\n/* ===== 内联结束 ===== */\n</script>')
  .replace('const DEMO_FBR = __DEMO_FBR__;', 'const DEMO_FBR = ' + demoLiteral + ';');

if (out.includes('__DEMO_FBR__') || out.includes('src="fbr1.js"')) {
  throw new Error('模板占位符未全部替换');
}
mkdirSync(join(root, 'dist'), { recursive: true });
writeFileSync(join(root, 'dist', 'index.html'), out);
console.log('dist/index.html 生成成功，', out.length, '字节');
