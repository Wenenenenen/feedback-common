/* 向量/矩阵小工具箱：行主序 4x4（与 JSON 约定一致 m[4*r+c]），全程 Float64 */
(function (global) {
  'use strict';

  const MC = global.MC || (global.MC = {});

  const v3 = {
    add(a, b) { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; },
    sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; },
    scale(a, s) { return [a[0] * s, a[1] * s, a[2] * s]; },
    dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; },
    cross(a, b) {
      return [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
      ];
    },
    len(a) { return Math.hypot(a[0], a[1], a[2]); },
    len2(a) { return a[0] * a[0] + a[1] * a[1] + a[2] * a[2]; },
    normalize(a) {
      const l = Math.hypot(a[0], a[1], a[2]);
      return l > 0 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0];
    },
    dist(a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]); },
    copy(a) { return [a[0], a[1], a[2]]; },
  };

  function det3(m) {
    return (
      m[0] * (m[5] * m[10] - m[6] * m[9]) -
      m[1] * (m[4] * m[10] - m[6] * m[8]) +
      m[2] * (m[4] * m[9] - m[5] * m[8])
    );
  }

  /** 仿射 4x4 求逆（行主序，末行 [0,0,0,1]，平移在最右列），奇异返回 null */
  function invertAffine(m) {
    const a = m, inv = new Array(16);
    const a00 = a[0], a01 = a[1], a02 = a[2];
    const a10 = a[4], a11 = a[5], a12 = a[6];
    const a20 = a[8], a21 = a[9], a22 = a[10];
    const tx = a[3], ty = a[7], tz = a[11];

    const b00 = a11 * a22 - a12 * a21;
    const b01 = a12 * a20 - a10 * a22;
    const b02 = a10 * a21 - a11 * a20;
    const det = a00 * b00 + a01 * b01 + a02 * b02;
    if (!(Math.abs(det) > 1e-15)) return null;
    const id = 1 / det;

    // 线性部分逆 B = A^-1
    const B00 = b00 * id;
    const B01 = (a02 * a21 - a01 * a22) * id;
    const B02 = (a01 * a12 - a02 * a11) * id;
    const B10 = b01 * id;
    const B11 = (a00 * a22 - a02 * a20) * id;
    const B12 = (a02 * a10 - a00 * a12) * id;
    const B20 = b02 * id;
    const B21 = (a01 * a20 - a00 * a21) * id;
    const B22 = (a00 * a11 - a01 * a10) * id;

    inv[0] = B00; inv[1] = B01; inv[2] = B02;
    inv[4] = B10; inv[5] = B11; inv[6] = B12;
    inv[8] = B20; inv[9] = B21; inv[10] = B22;

    inv[3] = -(B00 * tx + B01 * ty + B02 * tz);
    inv[7] = -(B10 * tx + B11 * ty + B12 * tz);
    inv[11] = -(B20 * tx + B21 * ty + B22 * tz);
    inv[12] = 0; inv[13] = 0; inv[14] = 0; inv[15] = 1;
    return inv;
  }

  function mul4(a, b) {
    const o = new Array(16);
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) {
        o[4 * r + c] =
          a[4 * r] * b[c] +
          a[4 * r + 1] * b[4 + c] +
          a[4 * r + 2] * b[8 + c] +
          a[4 * r + 3] * b[12 + c];
      }
    }
    return o;
  }

  function transformPoint(m, p) {
    const x = p[0], y = p[1], z = p[2];
    return [
      m[0] * x + m[1] * y + m[2] * z + m[3],
      m[4] * x + m[5] * y + m[6] * z + m[7],
      m[8] * x + m[9] * y + m[10] * z + m[11],
    ];
  }

  /** 方向向量（不含平移） */
  function transformDir(m, p) {
    const x = p[0], y = p[1], z = p[2];
    return [
      m[0] * x + m[1] * y + m[2] * z,
      m[4] * x + m[5] * y + m[6] * z,
      m[8] * x + m[9] * y + m[10] * z,
    ];
  }

  function identity4() {
    return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  }

  /** 3x3 逆转置（法线变换），输入行主序 4x4，返回行主序 3x3。
   *  已计入 sign(det)：镜像（det<0）时整体取负，使结果与世界空间叉积法线（含绕序翻转）同向 */
  function normalMatrix3(m) {
    const inv = invertAffine(m);
    if (!inv) return null;
    const det = det3(m);
    const s = det < 0 ? -1 : 1;
    return [
      s * inv[0], s * inv[4], s * inv[8],
      s * inv[1], s * inv[5], s * inv[9],
      s * inv[2], s * inv[6], s * inv[10],
    ];
  }

  /** 透视/正交相机的 view-projection（行主序）与世界空间 6 平面 */
  function viewProjection(cam) {
    const f = v3.normalize(v3.sub(cam.target, cam.pos));
    const r = v3.normalize(v3.cross(f, cam.up));
    const u = v3.cross(r, f);
    // view 矩阵（行主序，相机看向 -z，平移在最右列）
    const view = [
      r[0], r[1], r[2], -v3.dot(r, cam.pos),
      u[0], u[1], u[2], -v3.dot(u, cam.pos),
      -f[0], -f[1], -f[2], v3.dot(f, cam.pos),
      0, 0, 0, 1,
    ];
    let proj;
    const n = cam.near, far = cam.far, asp = cam.aspect;
    if (cam.type === 'perspective') {
      const tanHalf = Math.tan((cam.fovYDeg * Math.PI / 180) / 2);
      proj = [
        1 / (asp * tanHalf), 0, 0, 0,
        0, 1 / tanHalf, 0, 0,
        0, 0, (far + n) / (n - far), (2 * far * n) / (n - far),
        0, 0, -1, 0,
      ];
    } else {
      const h = cam.orthoHeight / 2;
      const w = h * asp;
      proj = [
        1 / w, 0, 0, 0,
        0, 1 / h, 0, 0,
        0, 0, -2 / (far - n), -(far + n) / (far - n),
        0, 0, 0, 1,
      ];
    }
    return { vp: mul4(proj, view), forward: f, right: r, up: u };
  }

  /** 从 VP 提取世界空间视锥平面（行主序 G=VP，平面 n·x+d=0，法线朝外） */
  function frustumPlanes(vp) {
    // G 的行：G[0..3], G[4..7], G[8..11], G[12..15]
    const row0 = [vp[0], vp[1], vp[2], vp[3]];
    const row1 = [vp[4], vp[5], vp[6], vp[7]];
    const row2 = [vp[8], vp[9], vp[10], vp[11]];
    const row3 = [vp[12], vp[13], vp[14], vp[15]];
    const radd = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2], a[3] + b[3]];
    const rsub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2], a[3] - b[3]];
    // NDC 为 [-w,w]：内部满足 w±clip >= 0。near: w+z(row3+row2)；far: w-z(row3-row2)
    const raw = [
      rsub(row3, row0), // left:   w-x
      radd(row3, row0), // right:  w+x
      rsub(row3, row1), // bottom: w-y
      radd(row3, row1), // top:    w+y
      radd(row3, row2), // near:   w+z
      rsub(row3, row2), // far:    w-z
    ];
    return raw.map((p) => {
      const n = [p[0], p[1], p[2]];
      const l = Math.hypot(n[0], n[1], n[2]) || 1;
      return { n: [n[0] / l, n[1] / l, n[2] / l], d: p[3] / l };
    });
  }

  /** 谱半径估计：max|Mu|，幂迭代求 AA^T 最大特征值平方根 */
  function maxLinearStretch(m3rows) {
    // 3x3 行主序
    let x = [1, 0, 0], y = [0, 1, 0], z = [0, 0, 1];
    let v = [1, 1, 1];
    for (let i = 0; i < 16; i++) {
      const w = [0, 0, 0];
      for (let r = 0; r < 3; r++) {
        w[r] = m3rows[3 * r] * v[0] + m3rows[3 * r + 1] * v[1] + m3rows[3 * r + 2] * v[2];
      }
      const l = Math.hypot(w[0], w[1], w[2]) || 1;
      v = [w[0] / l, w[1] / l, w[2] / l];
      x = y; y = z; z = v;
      if (i > 4 && Math.abs(v3.dot(v, z) - 1) < 1e-14) break;
    }
    const w = [0, 0, 0];
    for (let r = 0; r < 3; r++) {
      w[r] = m3rows[3 * r] * v[0] + m3rows[3 * r + 1] * v[1] + m3rows[3 * r + 2] * v[2];
    }
    return Math.hypot(w[0], w[1], w[2]);
  }

  MC.v3 = v3;
  MC.det3 = det3;
  MC.invertAffine = invertAffine;
  MC.mul4 = mul4;
  MC.transformPoint = transformPoint;
  MC.transformDir = transformDir;
  MC.identity4 = identity4;
  MC.normalMatrix3 = normalMatrix3;
  MC.viewProjection = viewProjection;
  MC.frustumPlanes = frustumPlanes;
  MC.maxLinearStretch = maxLinearStretch;

  if (typeof module !== 'undefined' && module.exports) module.exports = MC;
})(typeof globalThis !== 'undefined' ? globalThis : this);
