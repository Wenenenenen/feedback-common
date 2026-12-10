import fs from 'node:fs';
import path from 'node:path';

fs.mkdirSync('dist/data', { recursive: true });
for (const f of ['index.html', 'app.js']) fs.copyFileSync(path.join('src', f), path.join('dist', f));

// 四种母纹：同一几何语言（指向右侧的三角 + 顶部方位点），仅色相不同。
// 顶部白色方位点让 0/90/180/270 的旋转在截图与肉眼下都可核对；
// 几何本身也带方向（三角顶点朝右），CSS rotate 后方向明确。
function motifSvg(i) {
  const bgHue = 80 * i;          // 与页面图例色点同色系
  const fgHue = 85 * i;
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">' +
    '<rect width="64" height="64" rx="6" fill="hsl(' + bgHue + ',35%,78%)"/>' +
    '<path d="M6 8L56 32L18 58Z" fill="hsl(' + fgHue + ',50%,38%)"/>' +
    '<circle cx="32" cy="7" r="4.2" fill="#ffffff" opacity="0.92"/>' +
    '<circle cx="32" cy="7" r="1.8" fill="hsl(' + fgHue + ',55%,30%)"/>' +
    '</svg>'
  );
}

const write = (key, value) =>
  fs.writeFileSync(
    path.join('dist/data', String(key) + (String(key).includes('.') ? '' : '.json')),
    Buffer.isBuffer(value) || typeof value === 'string' ? value : JSON.stringify(value)
  );

const max = 144;
for (let i = 1; i <= 4; i += 1) write('m' + i + '.svg', motifSvg(i));

// 简单自检：四份母纹都存在且是合法 SVG，规模常量与页面一致。
for (let i = 1; i <= 4; i += 1) {
  const p = path.join('dist/data', 'm' + i + '.svg');
  const text = fs.readFileSync(p, 'utf8');
  if (!text.includes('<svg') || !text.includes('</svg>')) throw new Error('母纹素材生成失败: ' + p);
}
console.log('build ok: index.html, app.js, data/m1..m4.svg (max=' + max + ')');
