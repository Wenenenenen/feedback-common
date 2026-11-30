/* 自研 Canvas 软件 3D 渲染（无外部依赖）：轨道观察相机、线框/着色、
 * 簇包围球、法线球冠、锥顶、视锥线框、测试相机标记与锁定 */
(function (global) {
  'use strict';
  const MC = global.MC || (global.MC = {});
  const v3 = MC.v3;

  class OrbitCamera {
    constructor(center, distance) {
      this.target = center.slice();
      this.distance = distance;
      this.yaw = 0.6;
      this.pitch = 0.35;
      this.fovYDeg = 50;
      this.aspect = 1;
      this.mode = 'perspective'; // 观察相机自身模式
      this.orthoHeight = distance * 2;
    }
    pos() {
      const cp = Math.cos(this.pitch);
      return [
        this.target[0] + this.distance * cp * Math.sin(this.yaw),
        this.target[1] + this.distance * Math.sin(this.pitch),
        this.target[2] + this.distance * cp * Math.cos(this.yaw),
      ];
    }
    basis() {
      const eye = this.pos();
      const f = v3.normalize(v3.sub(this.target, eye));
      const r = v3.normalize(v3.cross(f, [0, 1, 0]));
      const u = v3.cross(r, f);
      return { eye, f, r, u };
    }
  }

  /** 网格/场景绘制器 */
  class SceneRenderer {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.dpr = Math.min(2, window.devicePixelRatio || 1);
      this.view = new OrbitCamera([0, 0, 0], 8);
      this.options = {
        showWireframe: true,
        showSpheres: false,
        showCones: true,
        showApex: true,
        showFrustum: true,
        showTestCameras: true,
        cullColor: true,
        instanceIndex: 0,
        cameraIndex: 0,
        highlightCluster: -1,
      };
      this._bindControls();
    }

    resize() {
      const { clientWidth, clientHeight } = this.canvas;
      this.canvas.width = Math.round(clientWidth * this.dpr);
      this.canvas.height = Math.round(clientHeight * this.dpr);
      this.view.aspect = clientWidth / clientHeight;
    }

    _bindControls() {
      let drag = null;
      this.canvas.addEventListener('pointerdown', (e) => {
        drag = { x: e.clientX, y: e.clientY, button: e.button };
        this.canvas.setPointerCapture(e.pointerId);
      });
      this.canvas.addEventListener('pointermove', (e) => {
        if (!drag) return;
        const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
        drag.x = e.clientX; drag.y = e.clientY;
        if (drag.button === 2 || e.shiftKey) {
          this.view.distance *= 1 + dy * 0.01;
          this.view.distance = Math.max(0.05, this.view.distance);
        } else {
          this.view.yaw -= dx * 0.008;
          this.view.pitch += dy * 0.008;
          this.view.pitch = Math.max(-1.55, Math.min(1.55, this.view.pitch));
        }
        this.dirty = true;
      });
      const end = (e) => { drag = null; try { this.canvas.releasePointerCapture(e.pointerId); } catch (_) {} };
      this.canvas.addEventListener('pointerup', end);
      this.canvas.addEventListener('pointercancel', end);
      this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());
      this.canvas.addEventListener('wheel', (e) => {
        e.preventDefault();
        this.view.distance *= 1 + Math.sign(e.deltaY) * 0.12;
        this.view.distance = Math.max(0.05, this.view.distance);
        this.dirty = true;
      }, { passive: false });
    }

    /** 世界点 -> 屏幕。返回 {x,y,depth,visible} */
    project(p, basis) {
      const { eye, f, r, u } = basis;
      const rel = v3.sub(p, eye);
      const z = v3.dot(rel, f);
      const x = v3.dot(rel, r);
      const y = v3.dot(rel, u);
      const W = this.canvas.width / this.dpr;
      const H = this.canvas.height / this.dpr;
      if (this.view.mode === 'orthographic') {
        const h = this.view.orthoHeight / 2, w = h * this.view.aspect;
        return {
          x: W / 2 + (x / w) * (W / 2),
          y: H / 2 - (y / h) * (H / 2),
          depth: z, visible: true,
        };
      }
      const t = Math.tan((this.view.fovYDeg * Math.PI / 180) / 2);
      if (z <= 0.01) return { x: 0, y: 0, depth: z, visible: false };
      const sx = W / 2 + (x / (z * t * this.view.aspect)) * (W / 2);
      const sy = H / 2 - (y / (z * t)) * (H / 2);
      return { x: sx, y: sy, depth: z, visible: true };
    }

    _color(hex, alpha) {
      const n = parseInt(hex.slice(1), 16);
      return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
    }

    /** state: app-state 快照；testCamera: 当前锁定/选定的测试相机（世界空间） */
    render(state, testCamera) {
      this.resize();
      const ctx = this.ctx;
      const W = this.canvas.width / this.dpr, H = this.canvas.height / this.dpr;
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = '#0f1420';
      ctx.fillRect(0, 0, W, H);
      this._drawGrid(state);
      if (!state) return;

      const basis = this.view.basis();
      const inst = state.mesh.instances[this.options.instanceIndex] || state.mesh.instances[0];
      const M = inst.matrix;
      const safeCam = testCamera || state.mesh.cameras[0];

      // 视锥线框（测试相机）
      if (this.options.showFrustum && safeCam) this._drawFrustum(safeCam, basis);

      this._drawMesh(state, M, basis);

      // 簇辅助几何
      const cullResult = state.cull.results.find(
        (r) => r.instanceId === inst.id && r.cameraId === (testCamera ? testCamera.id : state.mesh.cameras[0].id));
      if (this.options.showSpheres || this.options.showCones || this.options.showApex) {
        state.clusters.forEach((cl, k) => this._drawClusterHelpers(state, cl, k, M, basis, cullResult));
      }

      // 测试相机标记
      if (this.options.showTestCameras) {
        for (const cam of state.mesh.cameras) this._drawCameraMarker(cam, basis);
      }
      this.dirty = false;
    }
    _drawGrid(state) {
      const ctx = this.ctx, basis = this.view.basis();
      ctx.lineWidth = 1;
      const ext = this._sceneExtent(state) || 5;
      const step = ext / 5;
      ctx.strokeStyle = 'rgba(120,140,170,0.18)';
      ctx.beginPath();
      for (let i = -5; i <= 5; i++) {
        const v = i * step;
        const a = this.project([v, 0, -ext], basis), b = this.project([v, 0, ext], basis);
        const c = this.project([-ext, 0, v], basis), d = this.project([ext, 0, v], basis);
        if (a.visible && b.visible) { ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); }
        if (c.visible && d.visible) { ctx.moveTo(c.x, c.y); ctx.lineTo(d.x, d.y); }
      }
      ctx.stroke();
    }

    _sceneExtent(state) {
      if (!state) return 5;
      let r = 0;
      for (let i = 0; i < state.mesh.vertices.length; i += 3)
        r = Math.max(r, Math.hypot(state.mesh.vertices[i], state.mesh.vertices[i + 1], state.mesh.vertices[i + 2]));
      return r * 2.2 || 5;
    }

    _drawMesh(state, M, basis) {
      const ctx = this.ctx;
      const { mesh, clusters, cull } = state;
      const inst = mesh.instances[this.options.instanceIndex] || mesh.instances[0];
      const camId = (this._testCamId || mesh.cameras[0].id);
      const result = cull.results.find((r) => r.instanceId === inst.id && r.cameraId === camId);
      const clusterOf = new Int32Array(mesh.triCount).fill(-1);
      clusters.forEach((cl, k) => cl.triangles.forEach((t) => { clusterOf[t] = k; }));

      const palette = ['#4ea1ff', '#ffb454', '#54d18b', '#c57bff', '#ff6b8b', '#5ad1d1', '#e6d054', '#9aa7ff'];

      // 收集线段（世界空间），按深度排序绘制
      const segs = [];
      for (let t = 0; t < mesh.triCount; t++) {
        const isDeg = mesh.faceNormal[3 * t] === 0 && mesh.faceNormal[3 * t + 1] === 0 &&
          mesh.faceNormal[3 * t + 2] === 0;
        if (isDeg) continue;
        const ck = clusterOf[t];
        let color;
        const culled = result && result.perCluster[ck] && result.perCluster[ck].culled;
        if (this.options.cullColor && culled) {
          const reason = result.perCluster[ck].reason;
          color = this._color(reason === 'frustum' ? '#8a8fa3' : '#ff4d5e', 0.9);
        } else {
          const base = palette[ck % palette.length];
          const hl = this.options.highlightCluster === ck;
          color = this._color(base, hl ? 1 : 0.55);
        }
        const ws = [0, 1, 2].map((k) => {
          const vi = mesh.indices[3 * t + k];
          return MC.transformPoint(M, [mesh.vertices[3 * vi], mesh.vertices[3 * vi + 1], mesh.vertices[3 * vi + 2]]);
        });
        const edges = [[0, 1], [1, 2], [2, 0]];
        for (const [a, b] of edges) {
          const pa = this.project(ws[a], basis), pb = this.project(ws[b], basis);
          if (!pa.visible || !pb.visible) continue;
          const depth = (pa.depth + pb.depth) / 2;
          segs.push({ pa, pb, color, depth, width: this.options.highlightCluster === ck ? 2 : 1 });
        }
      }
      segs.sort((a, b) => b.depth - a.depth);
      for (const s of segs) {
        ctx.strokeStyle = s.color;
        ctx.lineWidth = s.width;
        ctx.beginPath();
        ctx.moveTo(s.pa.x, s.pa.y);
        ctx.lineTo(s.pb.x, s.pb.y);
        ctx.stroke();
      }
    }

    _drawClusterHelpers(state, cl, k, M, basis, cullResult) {
      const ctx = this.ctx;
      const hl = this.options.highlightCluster === k;
      // 世界包围球
      if (this.options.showSpheres) {
        const m3 = [M[0], M[1], M[2], M[4], M[5], M[6], M[8], M[9], M[10]];
        const center = MC.transformPoint(M, cl.sphere.c);
        const radius = cl.sphere.r * MC.maxLinearStretch(m3);
        this._drawSphere(center, radius, basis, hl ? 'rgba(255,220,120,0.9)' : 'rgba(255,220,120,0.35)');
      }
      // 法线球冠 + 锥顶（用逐实例世界锥）
      const cone = MC.buildInstanceCone(state.mesh, cl, M);
      if (!cone.cullable) return;
      if (this.options.showCones) {
        const col = hl ? 'rgba(120,255,170,0.95)' : 'rgba(120,255,170,0.5)';
        this._drawCone(cone.apexWorld, cone.axisWorld, cone.theta, cl.sphere.r, basis, col);
      }
      if (this.options.showApex) {
        const p = this.project(cone.apexWorld, basis);
        if (p.visible) {
          ctx.fillStyle = '#ffd24d';
          ctx.beginPath(); ctx.arc(p.x, p.y, hl ? 5 : 3, 0, Math.PI * 2); ctx.fill();
        }
      }
    }

    _drawSphere(center, radius, basis, color) {
      const ctx = this.ctx;
      const c = this.project(center, basis);
      if (!c.visible) return;
      // 用 basis 向量把世界半径投影成屏幕半径（取右、上方向各一点）
      const pr = this.project(v3.add(center, v3.scale(basis.r, radius)), basis);
      const pu = this.project(v3.add(center, v3.scale(basis.u, radius)), basis);
      if (!pr.visible || !pu.visible) return;
      const rx = Math.abs(pr.x - c.x), ry = Math.abs(pu.y - c.y);
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.ellipse(c.x, c.y, rx, ry, 0, 0, Math.PI * 2); ctx.stroke();
    }

    /** 画球冠：以 apex 为顶点、axis 为轴、半角 theta 的锥轮廓（线段束） */
    _drawCone(apex, axis, theta, extent, basis, color) {
      const ctx = this.ctx;
      // 构造垂直于 axis 的基底
      const ref = Math.abs(axis[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
      const t1 = v3.normalize(v3.cross(axis, ref));
      const t2 = v3.cross(axis, t1);
      const p0 = this.project(apex, basis);
      if (!p0.visible) return;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      const N = 24;
      // 锥面圆：apex 沿 axis 推进 extent，半径 extent*tan(theta)
      const len = extent * 1.5;
      const ringR = len * Math.tan(theta);
      const ringCenter = v3.add(apex, v3.scale(axis, len));
      ctx.beginPath();
      for (let i = 0; i <= N; i++) {
        const ang = (i / N) * Math.PI * 2;
        const rim = v3.add(ringCenter,
          v3.add(v3.scale(t1, Math.cos(ang) * ringR), v3.scale(t2, Math.sin(ang) * ringR)));
        const pr = this.project(rim, basis);
        if (!pr.visible) continue;
        if (i === 0) ctx.moveTo(pr.x, pr.y); else ctx.lineTo(pr.x, pr.y);
      }
      ctx.stroke();
      // 两条轮廓母线
      ctx.beginPath();
      for (const ang of [0, Math.PI]) {
        const rim = v3.add(ringCenter,
          v3.add(v3.scale(t1, Math.cos(ang) * ringR), v3.scale(t2, Math.sin(ang) * ringR)));
        const pr = this.project(rim, basis);
        if (!pr.visible) continue;
        ctx.moveTo(p0.x, p0.y); ctx.lineTo(pr.x, pr.y);
      }
      ctx.stroke();
    }

    _drawFrustum(cam, basis) {
      const { vp } = MC.viewProjection(cam);
      const planes = MC.frustumPlanes(vp);
      // 八个角点：用相机参数重建
      const f = v3.normalize(v3.sub(cam.target, cam.pos));
      const r = v3.normalize(v3.cross(f, cam.up));
      const u = v3.cross(r, f);
      const corners = [];
      const n = cam.near, far = cam.far;
      for (const [d, ht, wt] of cam.type === 'perspective'
        ? [[n, Math.tan(cam.fovYDeg * Math.PI / 360) * n, Math.tan(cam.fovYDeg * Math.PI / 360) * n * cam.aspect],
           [far, Math.tan(cam.fovYDeg * Math.PI / 360) * far, Math.tan(cam.fovYDeg * Math.PI / 360) * far * cam.aspect]]
        : [[n, cam.orthoHeight / 2, cam.orthoHeight / 2 * cam.aspect],
           [far, cam.orthoHeight / 2, cam.orthoHeight / 2 * cam.aspect]]) {
        const c = v3.add(cam.pos, v3.scale(f, d));
        for (const sx of [-1, 1]) for (const sy of [-1, 1])
          corners.push(v3.add(v3.add(c, v3.scale(r, sx * wt)), v3.scale(u, sy * ht)));
      }
      const ctx = this.ctx;
      ctx.strokeStyle = 'rgba(150,180,255,0.5)';
      ctx.lineWidth = 1;
      const edges = [[0, 1], [0, 2], [1, 3], [2, 3], [4, 5], [4, 6], [5, 7], [6, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
      ctx.beginPath();
      for (const [a, b] of edges) {
        const pa = this.project(corners[a], basis), pb = this.project(corners[b], basis);
        if (!pa.visible || !pb.visible) continue;
        ctx.moveTo(pa.x, pa.y); ctx.lineTo(pb.x, pb.y);
      }
      ctx.stroke();
      void planes;
    }

    _drawCameraMarker(cam, basis) {
      const ctx = this.ctx;
      const p = this.project(cam.pos, basis);
      if (!p.visible) return;
      const selected = this._testCamId === cam.id;
      ctx.fillStyle = selected ? '#7fd0ff' : '#ffd24d';
      ctx.strokeStyle = '#0f1420';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y - 7);
      ctx.lineTo(p.x + 6, p.y + 5);
      ctx.lineTo(p.x - 6, p.y + 5);
      ctx.closePath();
      ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#dbe6ff';
      ctx.font = '11px monospace';
      ctx.fillText(cam.id, p.x + 9, p.y + 4);
    }

    frameMesh(state) {
      if (!state) return;
      let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      const M = (state.mesh.instances[this.options.instanceIndex] || state.mesh.instances[0]).matrix;
      for (let i = 0; i < state.mesh.vertices.length; i += 3) {
        const w = MC.transformPoint(M, [state.mesh.vertices[i], state.mesh.vertices[i + 1], state.mesh.vertices[i + 2]]);
        for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], w[k]); hi[k] = Math.max(hi[k], w[k]); }
      }
      this.view.target = lo.map((a, k) => (a + hi[k]) / 2);
      const radius = Math.max(1, v3.len(v3.sub(hi, lo)) / 2);
      this.view.distance = radius * 2.4;
      this.view.orthoHeight = radius * 2.6;
      this.dirty = true;
    }
  }

  MC.OrbitCamera = OrbitCamera;
  MC.SceneRenderer = SceneRenderer;
  if (typeof module !== 'undefined' && module.exports) module.exports = MC;
})(typeof globalThis !== 'undefined' ? globalThis : this);
