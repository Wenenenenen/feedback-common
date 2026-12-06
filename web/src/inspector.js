// 像素检查器：5 锥轨迹表 + 俯视轨迹小图 + 逐步明细
import { fmt, fmtArr, CONE_COLORS_LIGHT, CONE_COLORS_DARK } from './util.js';

export function conePalette() {
  const dark = !!document.querySelector(':root[data-theme="dark"]') ||
    (matchMedia('(prefers-color-scheme: dark)').matches &&
      !document.querySelector(':root[data-theme="light"]'));
  return dark ? CONE_COLORS_DARK : CONE_COLORS_LIGHT;
}

const REASON_LABEL = {
  alpha_threshold: '达到覆盖阈值',
  max_dist: '达到最大距离',
  out_of_bounds: '离开网格边界',
};

export function renderInspector(host, insp, N, palette) {
  if (!insp) {
    host.innerHTML = '<p class="muted">在表面热图或切片上点选一个表面像素查看 5 根圆锥的步进轨迹。</p>';
    return;
  }
  const cards = insp.cones.map((c, k) => `
    <details class="cone-card" ${k === 0 ? 'open' : ''}>
      <summary>
        <span class="cone-dot" style="background:${palette[k]}"></span>
        <span class="cone-name">锥 ${c.index}${k === 0 ? '（沿法线）' : ''}</span>
        <span class="cone-meta">w=${c.weight} · ${c.steps.length} 步 · ${REASON_LABEL[c.reason] || c.reason}</span>
      </summary>
      <div class="cone-body">
        <p class="mono">d = ${fmtArr(c.dir)}　rgb = ${fmtArr(c.rgb)}　a = ${fmt(c.alpha)}</p>
        <div class="table-wrap">
          <table>
            <thead><tr><th>#</th><th>dist</th><th>pos</th><th>mip</th><th>sample RGBA</th><th>accum RGBA</th></tr></thead>
            <tbody>
              ${c.steps.map((s, i) => `
                <tr>
                  <td>${i}</td>
                  <td>${fmt(s.dist, 2)}</td>
                  <td class="mono">${fmtArr(s.pos, 2)}</td>
                  <td>${fmt(s.mip, 2)}</td>
                  <td class="mono">${fmtArr(s.sample_rgba)}</td>
                  <td class="mono">${fmtArr(s.accum_rgba)}</td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
      </div>
    </details>`).join('');

  host.innerHTML = `
    <div class="insp-head">
      <div>
        <strong>像素 (${insp.x}, ${insp.y})</strong>
        <span class="muted mono">pos=${fmtArr(insp.pos, 2)} n=${fmtArr(insp.normal, 2)}</span>
      </div>
      <div class="insp-rgb">
        <span class="swatch" style="background:rgb(${insp.rgb.map((v) =>
    Math.round(Math.pow(v / (1 + v), 1 / 2.2) * 255)).join(',')})"></span>
        <span class="mono">rgb=${fmtArr(insp.rgb)}</span>
      </div>
    </div>
    ${renderMiniMap(insp, N, palette)}
    <div class="cone-list">${cards}</div>`;
}

// 俯视图（x-z 平面）：起点 + 每锥各步采样点
function renderMiniMap(insp, N, palette) {
  const size = 320, pad = 18;
  const sx = (x) => pad + (x / N) * (size - 2 * pad);
  const sz = (z) => pad + (z / N) * (size - 2 * pad);
  const grid = [];
  for (let q = 0; q <= 4; q++) {
    const t = pad + (q / 4) * (size - 2 * pad);
    grid.push(`<line x1="${t}" y1="${pad}" x2="${t}" y2="${size - pad}" class="mm-grid"/>`);
    grid.push(`<line x1="${pad}" y1="${t}" x2="${size - pad}" y2="${t}" class="mm-grid"/>`);
  }
  const traces = insp.cones.map((c, k) => {
    const pts = [[insp.pos[0], insp.pos[2]], ...c.steps.map((s) => [s.pos[0], s.pos[2]])];
    const path = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${sx(p[0]).toFixed(1)},${sz(p[1]).toFixed(1)}`).join(' ');
    const dots = c.steps.map((s) =>
      `<circle cx="${sx(s.pos[0]).toFixed(1)}" cy="${sz(s.pos[2]).toFixed(1)}" r="2.6" fill="${palette[k]}"/>`).join('');
    return `<path d="${path}" stroke="${palette[k]}" stroke-width="1.6" fill="none" opacity="0.85"/>${dots}`;
  }).join('');
  return `
    <figure class="minimap">
      <svg viewBox="0 0 ${size} ${size}" role="img" aria-label="圆锥轨迹俯视图，X-Z 平面">
        <rect x="${pad}" y="${pad}" width="${size - 2 * pad}" height="${size - 2 * pad}" class="mm-frame"/>
        ${grid.join('')}
        ${traces}
        <circle cx="${sx(insp.pos[0])}" cy="${sz(insp.pos[2])}" r="4.5" class="mm-origin"/>
        <text x="${pad}" y="${size - 4}" class="mm-label">x=0</text>
        <text x="${size - pad}" y="${size - 4}" text-anchor="end" class="mm-label">x=${N}</text>
        <text x="${pad + 2}" y="${pad - 5}" class="mm-label">z=0</text>
      </svg>
      <figcaption>俯视轨迹（每点为一次圆锥采样，颜色对应各锥）</figcaption>
    </figure>`;
}
