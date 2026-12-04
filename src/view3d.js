/**
 * View3D：零依赖 Canvas2D 三维预览。
 * - 轨道相机（拖动旋转 / 滚轮缩放 / 双击复位 / 双指缩放）
 * - 2 万面级别的画家算法排序渲染、双面 Lambert 着色
 * - 每个面的刻纹片段紧跟该面绘制，保证共面线段不被自身面覆盖，
 *   同时更远的面仍会被更近的面正确遮挡
 * - 点击拾取面（射线-三角形）、棱边（屏幕最近线段）、刻纹片段
 */

const REASON_COLORS = {
  length: '#2f9e44',
  vertex: '#7048e8',
  open_edge: '#f08c00',
  nonmanifold_edge: '#c2255c',
  blocked_edge: '#e03131',
  error: '#868e96',
};

function normalize(v) {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}
function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function add(a, b) { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }
function scale(v, s) { return [v[0] * s, v[1] * s, v[2] * s]; }
function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function cross(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function hash01(n) {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
}

export class View3D {
  constructor(canvas, hooks = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.hooks = hooks;
    this.mode = 'browse'; // browse | at | toward | edge
    this.mesh = null;
    this.result = null;
    this.blockedKeys = new Set();
    this.hoverKey = null;
    this.selectedOrder = -1;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);

    this.cam = { yaw: -0.85, pitch: 0.46, dist: 10, target: [0, 0, 0] };
    this.fov = (46 * Math.PI) / 180;
    this._fitRadius = 1;

    this._pointers = new Map();
    this._drag = null;
    this._pinchDist = 0;
    this._raf = 0;

    this._bindEvents();
    this._resizeObserver = new ResizeObserver(() => this.resize());
    if (canvas.parentElement) this._resizeObserver.observe(canvas.parentElement);
    this.resize();
    this.canvas.style.cursor = 'grab';
  }

  setMesh(mesh) {
    this.mesh = mesh;
    this._fitCamera();
    this.requestRender();
  }

  setResult(result) {
    this.result = result;
    this.requestRender();
  }

  setBlockedKeys(keys) {
    this.blockedKeys = keys instanceof Set ? keys : new Set(keys);
    this.requestRender();
  }

  setMode(mode) {
    this.mode = mode;
    this.hoverKey = null;
    this.canvas.style.cursor = mode === 'browse' ? 'grab' : 'crosshair';
    this.requestRender();
  }

  setSelectedOrder(order) {
    this.selectedOrder = order;
    this.requestRender();
  }

  resetView() {
    this.cam.yaw = -0.85;
    this.cam.pitch = 0.46;
    this._fitCamera();
    this.requestRender();
  }

  _fitCamera() {
    if (!this.mesh) return;
    const V = this.mesh.vertices;
    // 用顶点质心（而非包围盒中心）取景，对非均匀/局部聚集的模型更贴合
    const center = [0, 0, 0];
    for (const p of V) {
      center[0] += p[0];
      center[1] += p[1];
      center[2] += p[2];
    }
    center[0] /= V.length;
    center[1] /= V.length;
    center[2] /= V.length;
    let r = 0;
    for (const p of V) r = Math.max(r, Math.hypot(p[0] - center[0], p[1] - center[1], p[2] - center[2]));
    this.cam.target = center;
    this._fitRadius = Math.max(r, 1e-6);
    this.cam.dist = (this._fitRadius / Math.sin(this.fov / 2)) * 1.12;
  }

  resize() {
    const parent = this.canvas.parentElement;
    const w = parent ? parent.clientWidth : window.innerWidth;
    const h = parent ? parent.clientHeight : window.innerHeight;
    if (w === 0 || h === 0) return;
    this.cssW = w;
    this.cssH = h;
    this.canvas.width = Math.round(w * this.dpr);
    this.canvas.height = Math.round(h * this.dpr);
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    this.requestRender();
  }

  _basis() {
    const { yaw, pitch, dist, target } = this.cam;
    const cp = Math.cos(pitch);
    const offset = [dist * cp * Math.sin(yaw), dist * Math.sin(pitch), dist * cp * Math.cos(yaw)];
    const pos = add(target, offset);
    const fwd = normalize(sub(target, pos));
    const right = normalize(cross(fwd, [0, 1, 0]));
    const up = cross(right, fwd);
    const focal = this.cssH / (2 * Math.tan(this.fov / 2));
    return { pos, fwd, right, up, focal, cx: this.cssW / 2, cy: this.cssH / 2 };
  }

  /** 3D 点 -> CSS 像素坐标与相机深度。 */
  project(p, basis = this._basis()) {
    const rel = sub(p, basis.pos);
    const z = dot(rel, basis.fwd);
    const x = dot(rel, basis.right);
    const y = dot(rel, basis.up);
    const zz = Math.max(z, 1e-6);
    return {
      x: basis.cx + (basis.focal * x) / zz,
      y: basis.cy - (basis.focal * y) / zz,
      z,
    };
  }

  /** 由屏幕坐标构造相机射线（原点 + 单位方向）。 */
  _screenRay(sx, sy) {
    const b = this._basis();
    const xc = (sx - b.cx) / b.focal;
    const yc = (b.cy - sy) / b.focal;
    const dir = normalize(add(b.fwd, add(scale(b.right, xc), scale(b.up, yc))));
    return { origin: b.pos, dir };
  }

  /** 射线-三角形 Möller–Trumbore，返回最近命中。 */
  pickFace(sx, sy) {
    if (!this.mesh) return null;
    const { origin: o, dir: d } = this._screenRay(sx, sy);
    let best = null;
    const V = this.mesh.vertices;
    for (let fi = 0; fi < this.mesh.faces.length; fi++) {
      const f = this.mesh.faces[fi];
      const a = V[f[0]];
      const b = V[f[1]];
      const c = V[f[2]];
      const e1 = sub(b, a);
      const e2 = sub(c, a);
      const pvec = cross(d, e2);
      const det = dot(e1, pvec);
      if (Math.abs(det) < 1e-18) continue;
      const inv = 1 / det;
      const tvec = sub(o, a);
      const u = dot(tvec, pvec) * inv;
      if (u < -1e-9 || u > 1 + 1e-9) continue;
      const qvec = cross(tvec, e1);
      const v = dot(d, qvec) * inv;
      if (v < -1e-9 || u + v > 1 + 1e-9) continue;
      const t = dot(e2, qvec) * inv;
      if (t <= 1e-9) continue;
      if (!best || t < best.t) {
        best = { face: fi, t, bary: [1 - u - v, u, v], point: add(o, scale(d, t)) };
      }
    }
    return best;
  }

  /** 屏幕上距点击最近的棱边（阈值 px）。 */
  pickEdge(sx, sy, threshold = 10) {
    if (!this.mesh) return null;
    const b = this._basis();
    let best = null;
    for (const e of this.mesh.edgeList) {
      const pA = this.project(this.mesh.vertices[e.a], b);
      const pB = this.project(this.mesh.vertices[e.b], b);
      const d = pointSegmentDist(sx, sy, pA.x, pA.y, pB.x, pB.y);
      if (d < threshold && (!best || d < best.d)) {
        best = { key: e.key, a: e.a, b: e.b, d, edge: e };
      }
    }
    return best;
  }

  pickSegment(sx, sy, threshold = 12) {
    if (!this.result) return null;
    const b = this._basis();
    let best = null;
    for (const s of this.result.segments) {
      const pA = this.project(s.from, b);
      const pB = this.project(s.to, b);
      const d = pointSegmentDist(sx, sy, pA.x, pA.y, pB.x, pB.y);
      if (d < threshold && (!best || d < best.d)) best = { order: s.order, d };
    }
    return best;
  }

  /* ---------------- 事件 ---------------- */

  _bindEvents() {
    const c = this.canvas;
    c.addEventListener('pointerdown', (e) => {
      c.setPointerCapture(e.pointerId);
      this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this._pointers.size === 1) {
        this._drag = {
          id: e.pointerId,
          lastX: e.clientX,
          lastY: e.clientY,
          downX: e.clientX,
          downY: e.clientY,
          moved: false,
          button: e.button,
        };
      } else if (this._pointers.size === 2) {
        this._drag = null;
        this._pinchDist = this._pointerDistance();
      }
    });

    c.addEventListener('pointermove', (e) => {
      this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (this._pointers.size === 2) {
        const dd = this._pointerDistance();
        if (this._pinchDist > 0 && dd > 0) {
          this.cam.dist = clamp(this.cam.dist * (this._pinchDist / dd), this._fitRadius * 0.2, this._fitRadius * 40);
          this.requestRender();
        }
        this._pinchDist = dd;
        return;
      }

      if (this._drag && this._drag.id === e.pointerId) {
        const dx = e.clientX - this._drag.lastX;
        const dy = e.clientY - this._drag.lastY;
        this._drag.lastX = e.clientX;
        this._drag.lastY = e.clientY;
        if (!this._drag.moved && Math.hypot(e.clientX - this._drag.downX, e.clientY - this._drag.downY) > 5) {
          this._drag.moved = true;
          c.style.cursor = 'grabbing';
        }
        if (this._drag.moved) {
          this.cam.yaw += dx * 0.008;
          this.cam.pitch = clamp(this.cam.pitch + dy * 0.008, -1.48, 1.48);
          this.requestRender();
        }
      } else if (this.mode === 'edge') {
        const rect = c.getBoundingClientRect();
        const hit = this.pickEdge(e.clientX - rect.left, e.clientY - rect.top, 9);
        const key = hit ? hit.key : null;
        if (key !== this.hoverKey) {
          this.hoverKey = key;
          this.requestRender();
        }
      }
    });

    const endPointer = (e) => {
      const wasDrag = this._drag;
      this._pointers.delete(e.pointerId);
      if (this._pointers.size < 2) this._pinchDist = 0;
      if (wasDrag && wasDrag.id === e.pointerId) {
        const rect = c.getBoundingClientRect();
        const clickX = e.clientX - rect.left;
        const clickY = e.clientY - rect.top;
        if (!wasDrag.moved && e.type === 'pointerup') {
          this._handleClick(clickX, clickY);
        }
        this._drag = null;
        c.style.cursor = this.mode === 'browse' ? 'grab' : 'crosshair';
      }
    };
    c.addEventListener('pointerup', endPointer);
    c.addEventListener('pointercancel', endPointer);

    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.cam.dist = clamp(this.cam.dist * Math.exp(e.deltaY * 0.0012), this._fitRadius * 0.2, this._fitRadius * 40);
      this.requestRender();
    }, { passive: false });

    c.addEventListener('dblclick', () => this.resetView());
  }

  _pointerDistance() {
    const pts = [...this._pointers.values()];
    if (pts.length < 2) return 0;
    return Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
  }

  _handleClick(x, y) {
    if (this.mode === 'at' || this.mode === 'toward') {
      const hit = this.pickFace(x, y);
      if (hit) this.hooks.onPickFace?.(hit, this.mode);
      return;
    }
    if (this.mode === 'edge') {
      const hit = this.pickEdge(x, y);
      if (hit) this.hooks.onPickEdge?.(hit.key, hit);
      return;
    }
    const seg = this.pickSegment(x, y);
    if (seg) this.hooks.onPickSegment?.(seg.order);
  }

  requestRender() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = 0;
      this.render();
    });
  }

  /* ---------------- 渲染 ---------------- */

  render() {
    const ctx = this.ctx;
    const w = this.cssW || this.canvas.clientWidth;
    const h = this.cssH || this.canvas.clientHeight;
    if (!w || !h) return;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const bg = ctx.createLinearGradient(0, 0, 0, h);
    bg.addColorStop(0, '#f8f6f1');
    bg.addColorStop(1, '#e9e4d8');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    if (!this.mesh) {
      ctx.fillStyle = '#8a8578';
      ctx.font = '15px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('导入 JSON 模型后在此预览', w / 2, h / 2);
      return;
    }

    const b = this._basis();
    const V = this.mesh.vertices;
    const light = normalize([0.35, 0.85, 0.55]);

    // 片段按所属面分组：片段紧跟其宿主面绘制，避免共面覆盖。
    const segsByFace = new Map();
    if (this.result) {
      for (const s of this.result.segments) {
        let list = segsByFace.get(s.face);
        if (!list) { list = []; segsByFace.set(s.face, list); }
        list.push(s);
      }
    }
    const manySegs = this.result ? this.result.segments.length > 70 : false;
    // 高密度网格弱化棱线，避免 1px 描边把面填色淹没成灰网
    const edgeStroke = this.mesh.faceCount > 8000
      ? { width: 0.6, style: 'rgba(74,69,58,0.10)' }
      : this.mesh.faceCount > 2000
        ? { width: 0.8, style: 'rgba(74,69,58,0.18)' }
        : { width: 1, style: 'rgba(74,69,58,0.30)' };

    // 面（含着色与深度排序）
    const faceDraws = [];
    for (let fi = 0; fi < this.mesh.faces.length; fi++) {
      const f = this.mesh.faces[fi];
      const p0 = V[f[0]];
      const p1 = V[f[1]];
      const p2 = V[f[2]];
      const n = normalize(cross(sub(p1, p0), sub(p2, p0)));
      const lam = 0.60 + 0.40 * Math.abs(dot(n, light));
      const jitter = (hash01(fi) - 0.5) * 10;
      const color = [
        Math.round(clamp(236 * lam + jitter, 0, 255)),
        Math.round(clamp(231 * lam + jitter, 0, 255)),
        Math.round(clamp(219 * lam + jitter, 0, 255)),
      ];
      const c0 = this.project(p0, b);
      const c1 = this.project(p1, b);
      const c2 = this.project(p2, b);
      faceDraws.push({ fi, color, c0, c1, c2, depth: (c0.z + c1.z + c2.z) / 3 });
    }
    faceDraws.sort((a, c) => c.depth - a.depth); // 远的先画

    for (const fd of faceDraws) {
      const { c0, c1, c2, color } = fd;
      ctx.beginPath();
      ctx.moveTo(c0.x, c0.y);
      ctx.lineTo(c1.x, c1.y);
      ctx.lineTo(c2.x, c2.y);
      ctx.closePath();
      ctx.fillStyle = `rgb(${color[0]},${color[1]},${color[2]})`;
      ctx.fill();
      ctx.lineWidth = edgeStroke.width;
      ctx.strokeStyle = edgeStroke.style;
      ctx.stroke();

      // 片段较少时紧跟宿主面绘制（带顺序徽标与局部遮挡正确性）
      if (!manySegs) {
        const list = segsByFace.get(fd.fi);
        if (list) for (const s of list) this._drawSegment(ctx, s, b, false);
      }
    }

    // 片段很多时把整条刻纹合成一条连续折线绘制
    if (manySegs && this.result) this._drawTracePolyline(ctx, b);

    // 覆盖层：禁行边 / 悬停棱边
    for (const key of this.blockedKeys) {
      const [a, bb] = key.split('|').map(Number);
      if (!V[a] || !V[bb]) continue;
      const pA = this.project(V[a], b);
      const pB = this.project(V[bb], b);
      ctx.beginPath();
      ctx.moveTo(pA.x, pA.y);
      ctx.lineTo(pB.x, pB.y);
      ctx.setLineDash([7, 5]);
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#e03131';
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (this.hoverKey) {
      const [a, bb] = this.hoverKey.split('|').map(Number);
      if (V[a] && V[bb]) {
        const pA = this.project(V[a], b);
        const pB = this.project(V[bb], b);
        ctx.beginPath();
        ctx.moveTo(pA.x, pA.y);
        ctx.lineTo(pB.x, pB.y);
        ctx.lineWidth = 5;
        ctx.strokeStyle = 'rgba(255, 196, 0, 0.85)';
        ctx.stroke();
      }
    }

    // 覆盖层：起终点标记
    if (this.result) {
      const ps = this.project(this.result.params.start, b);
      drawStartMarker(ctx, ps.x, ps.y);
      const stop = this.result.stop;
      if (stop) {
        const pe = this.project(stop.point, b);
        const color = REASON_COLORS[stop.reason] || '#495057';
        drawStopMarker(ctx, pe.x, pe.y, color);
        drawPillLabel(ctx, pe.x + 12, pe.y - 14, stopLabel(stop), color, w, h);
      }
    }

    if (this.mode !== 'browse') {
      const text = this.mode === 'at' ? '点击三角面：设置起点 at'
        : this.mode === 'toward' ? '点击三角面：设置方向参考点 toward'
          : '点击棱边：切换禁行';
      drawPillLabel(ctx, 14, h - 40, text, '#343a40', w, h, true);
    }
  }

  _drawSegment(ctx, s, b, many) {
    const pA = this.project(s.from, b);
    const pB = this.project(s.to, b);
    const selected = s.order === this.selectedOrder;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(pA.x, pA.y);
    ctx.lineTo(pB.x, pB.y);
    ctx.lineWidth = selected ? 9 : 7;
    ctx.strokeStyle = 'rgba(255,255,255,0.9)';
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(pA.x, pA.y);
    ctx.lineTo(pB.x, pB.y);
    ctx.lineWidth = selected ? 4.5 : 3.2;
    ctx.strokeStyle = selected ? '#b02a18' : '#e8442e';
    ctx.stroke();
    if (!many) {
      const pm = this.project([
        (s.from[0] + s.to[0]) / 2,
        (s.from[1] + s.to[1]) / 2,
        (s.from[2] + s.to[2]) / 2,
      ], b);
      drawOrderBadge(ctx, pm.x, pm.y, s.order + 1, selected);
    }
  }

  /** 大量片段时的整条折线绘制（连续、干净），并高亮选中段。 */
  _drawTracePolyline(ctx, b) {
    const segs = this.result.segments;
    if (segs.length === 0) return;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const tracePath = () => {
      ctx.beginPath();
      const p0 = this.project(segs[0].from, b);
      ctx.moveTo(p0.x, p0.y);
      for (const s of segs) {
        const p = this.project(s.to, b);
        ctx.lineTo(p.x, p.y);
      }
    };
    tracePath();
    ctx.lineWidth = 6;
    ctx.strokeStyle = 'rgba(255,255,255,0.9)';
    ctx.stroke();
    tracePath();
    ctx.lineWidth = 2.8;
    ctx.strokeStyle = '#e8442e';
    ctx.stroke();

    if (this.selectedOrder >= 0) {
      const s = segs[this.selectedOrder];
      if (s) {
        const pA = this.project(s.from, b);
        const pB = this.project(s.to, b);
        ctx.beginPath();
        ctx.moveTo(pA.x, pA.y);
        ctx.lineTo(pB.x, pB.y);
        ctx.lineWidth = 5;
        ctx.strokeStyle = '#b02a18';
        ctx.stroke();
      }
    }
  }
}

function pointSegmentDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = clamp(t, 0, 1);
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function drawOrderBadge(ctx, x, y, n, selected) {
  const r = selected ? 10 : 8.5;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = selected ? '#b02a18' : '#2b2d42';
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = '#ffffff';
  ctx.stroke();
  ctx.fillStyle = '#ffffff';
  ctx.font = `bold ${selected ? 11 : 10}px system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(String(n), x, y + 0.5);
}

function drawStartMarker(ctx, x, y) {
  ctx.beginPath();
  ctx.arc(x, y, 7, 0, Math.PI * 2);
  ctx.fillStyle = '#2f9e44';
  ctx.fill();
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = '#ffffff';
  ctx.stroke();
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 9px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('起', x, y + 0.5);
}

function drawStopMarker(ctx, x, y, color) {
  ctx.beginPath();
  ctx.arc(x, y, 8, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = '#ffffff';
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(x, y, 2.6, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
}

function stopLabel(stop) {
  const map = {
    length: '长度到达',
    vertex: `顶点 #${stop.vertexId ?? ''}`,
    open_edge: `开放边 [${(stop.edge || []).join(',')}]`,
    nonmanifold_edge: `非流形边 [${(stop.edge || []).join(',')}]`,
    blocked_edge: `禁行边 [${(stop.edge || []).join(',')}]`,
    error: '出错',
  };
  return map[stop.reason] || stop.reason;
}

function drawPillLabel(ctx, x, y, text, color, canvasW, canvasH, dark = false) {
  ctx.font = '12px system-ui, -apple-system, sans-serif';
  const padX = 9;
  const tw = ctx.measureText(text).width;
  let bx = x;
  let by = y - 11;
  if (bx + tw + padX * 2 > canvasW - 8) bx = canvasW - tw - padX * 2 - 8;
  if (by < 6) by = y + 14;
  if (by + 22 > canvasH - 6) by = canvasH - 28;
  ctx.beginPath();
  roundRect(ctx, bx, by, tw + padX * 2, 22, 11);
  ctx.fillStyle = dark ? 'rgba(43,45,66,0.92)' : 'rgba(255,255,255,0.92)';
  ctx.fill();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.2;
  ctx.stroke();
  ctx.fillStyle = dark ? '#ffffff' : color;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, bx + padX, by + 11.5);
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
