/* 剔除决策与逐三角形真实结果核对
 * 簇判定：局部空间保守锥（透视 A_cons + cutoff；正交观察方向夹角）
 *         + 世界空间包围球 vs 视锥 6 平面（保守）
 * 真值：逐三角形世界空间背面判定 + 视锥 Sutherland-Hodgman 裁剪
 * 镜像（det<0）由 (M^-1)^T 变换的锥轴自动反向；真值法线取世界空间叉积，天然计入绕序翻转
 */
(function (global) {
  'use strict';
  const MC = global.MC || (global.MC = {});
  const v3 = MC.v3;

  function sphereFrustumCull(center, radius, planes) {
    for (let i = 0; i < 6; i++) {
      const p = planes[i];
      if (v3.dot(p.n, center) + p.d < -radius) return true;
    }
    return false;
  }

  /** 三角形是否与视锥相交（含接触），worldTri: [[x,y,z] x3] */
  function triInFrustum(tri, planes) {
    let poly = tri.map((p) => p.slice());
    for (let i = 0; i < 6 && poly.length > 0; i++) {
      const { n, d } = planes[i];
      const out = [];
      for (let k = 0; k < poly.length; k++) {
        const A = poly[k];
        const B = poly[(k + 1) % poly.length];
        const da = v3.dot(n, A) + d;
        const db = v3.dot(n, B) + d;
        const ain = da >= 0, bin = db >= 0;
        if (ain !== bin) {
          const t = da / (da - db);
          out.push([A[0] + (B[0] - A[0]) * t, A[1] + (B[1] - A[1]) * t, A[2] + (B[2] - A[2]) * t]);
        }
        if (bin) out.push(B);
      }
      poly = out;
    }
    return poly.length > 0;
  }

  function triBackFacing(worldTri, cam) {
    // CCW 正面。视线方向 d 取“表面指向相机”，背面 ⇔ 几何法线 n 与 d 夹角 > 90°
    const [a, b, c] = worldTri;
    const n = v3.cross(v3.sub(b, a), v3.sub(c, a));
    if (v3.len2(n) === 0) return true; // 世界空间退化：不可见，按背面处理
    if (cam.type === 'orthographic') {
      const d = v3.normalize(v3.sub(cam.pos, cam.target)); // 指向相机
      return v3.dot(n, d) <= 0;
    }
    // 透视：凸三角形所有顶点视线均与法线反向才剔除
    for (const p of worldTri) {
      const d = v3.sub(cam.pos, p); // 指向相机
      if (v3.dot(n, d) > 0) return false;
    }
    return true;
  }

  /**
   * 全量核对。
   * @returns { instances: [{id, cameraId, perCluster:{culled,reason}, perTri:Uint8Array,
   *            falseCulls, visibleTris, culledClusters, frustumCulledClusters, backCulledClusters}],
   *            totalFalseCulls, worldSpheres }
   */
  function runCulling(mesh, clusters, instanceList, cameraList) {
    const planesByCam = cameraList.map((cam) => {
      const { vp } = MC.viewProjection(cam);
      return MC.frustumPlanes(vp);
    });

    const total = mesh.triCount;
    const results = [];

    for (let ii = 0; ii < instanceList.length; ii++) {
      const inst = instanceList[ii];
      const M = inst.matrix;
      const m3 = [M[0], M[1], M[2], M[4], M[5], M[6], M[8], M[9], M[10]];
      const stretch = MC.maxLinearStretch(m3);

      // 实例世界空间包围球
      const worldSpheres = clusters.map((cl) => {
        const c = MC.transformPoint(M, cl.sphere.c);
        return { center: c, radius: cl.sphere.r * stretch };
      });

      // 逐簇世界空间保守锥（计入非均匀缩放/镜像后的真实法线）
      const instanceCones = clusters.map((cl) => MC.buildInstanceCone(mesh, cl, M));

      for (let ci = 0; ci < cameraList.length; ci++) {
        const cam = cameraList[ci];
        const planes = planesByCam[ci];

        // 世界空间指向相机方向（正交）
        const dirToCamWorld = cam.type === 'orthographic'
          ? v3.normalize(v3.sub(cam.pos, cam.target))
          : null;

        // 逐簇保守判定（全部在世界空间）
        const perCluster = clusters.map((cl, k) => {
          const ws = worldSpheres[k];
          if (sphereFrustumCull(ws.center, ws.radius, planes))
            return { culled: true, reason: 'frustum' };
          const cone = instanceCones[k];
          if (!cone.cullable) return { culled: false, reason: null };
          if (cam.type === 'orthographic') {
            // 世界指向相机方向落在 -axisWorld 球冠内（sin 阈值）→ 整簇背面
            if (v3.dot(dirToCamWorld, v3.scale(cone.axisWorld, -1)) >= cone.sinTheta)
              return { culled: true, reason: 'backface' };
            return { culled: false, reason: null };
          }
          // 透视：世界锥顶
          const e = v3.normalize(v3.sub(cam.pos, cone.apexWorld));
          if (v3.dot(e, v3.scale(cone.axisWorld, -1)) >= cone.sinTheta)
            return { culled: true, reason: 'backface' };
          return { culled: false, reason: null };
        });

        // 逐三角形真值
        const perTri = new Uint8Array(total); // 1 = 可见（在锥内且正面）
        const triToCluster = new Int32Array(total).fill(-1);
        clusters.forEach((cl, k) => {
          for (const t of cl.triangles) triToCluster[t] = k;
        });

        let visibleTris = 0;
        for (let t = 0; t < total; t++) {
          const worldTri = [0, 1, 2].map((k) => {
            const vi = mesh.indices[3 * t + k];
            return MC.transformPoint(M, [
              mesh.vertices[3 * vi], mesh.vertices[3 * vi + 1], mesh.vertices[3 * vi + 2],
            ]);
          });
          if (!triInFrustum(worldTri, planes)) { perTri[t] = 0; continue; }
          if (triBackFacing(worldTri, cam)) { perTri[t] = 0; continue; }
          perTri[t] = 1;
          visibleTris++;
        }

        // 误剔：簇被剔除但其中存在真实可见三角形
        let falseCulls = 0;
        const falseCullList = [];
        clusters.forEach((cl, k) => {
          if (!perCluster[k].culled) return;
          for (const t of cl.triangles) {
            if (perTri[t] === 1) {
              falseCulls++;
              falseCullList.push(t);
            }
          }
        });

        let fr = 0, bk = 0;
        perCluster.forEach((r) => {
          if (r.culled) { if (r.reason === 'frustum') fr++; else bk++; }
        });

        results.push({
          instanceId: inst.id,
          cameraId: cam.id,
          perCluster,
          perTri,
          falseCulls,
          falseCullList,
          visibleTris,
          culledClusters: perCluster.filter((r) => r.culled).length,
          frustumCulledClusters: fr,
          backCulledClusters: bk,
        });
      }
    }

    const totalFalseCulls = results.reduce((s, r) => s + r.falseCulls, 0);
    return { results, totalFalseCulls, worldSpheres: results.length ? undefined : undefined };
  }

  MC.sphereFrustumCull = sphereFrustumCull;
  MC.triInFrustum = triInFrustum;
  MC.triBackFacing = triBackFacing;
  MC.runCulling = runCulling;
  if (typeof module !== 'undefined' && module.exports) module.exports = MC;
})(typeof globalThis !== 'undefined' ? globalThis : this);
