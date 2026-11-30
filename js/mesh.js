/* 网格载入、严格校验（错误带位置，失败保留原状态）、面法线、压力网格生成 */
(function (global) {
  'use strict';
  const MC = global.MC || (global.MC = {});
  const v3 = MC.v3;

  class MeshError extends Error {
    constructor(message, location) {
      super(message);
      this.name = 'MeshError';
      this.location = location || null;
    }
  }

  function isFiniteNum(x) { return typeof x === 'number' && Number.isFinite(x); }

  /**
   * 校验并规范化输入 JSON。任何错误抛出 MeshError（带 location），不修改外部对象。
   * 返回 { name, params, vertices(Float64Array 3*nv), indices(Uint32Array), instances, cameras, degenerate[] }
   */
  function loadMeshJSON(data) {
    if (!data || typeof data !== 'object') throw new MeshError('根节点必须是 JSON 对象', '$');
    const where = (p) => p;

    if (!Array.isArray(data.vertices)) throw new MeshError('缺少 vertices 数组', '$.vertices');
    const nv = data.vertices.length;
    if (nv === 0) throw new MeshError('vertices 为空', '$.vertices');
    const vertices = new Float64Array(nv * 3);
    for (let i = 0; i < nv; i++) {
      const p = data.vertices[i];
      if (!Array.isArray(p) || p.length !== 3)
        throw new MeshError(`顶点 ${i} 必须是长度 3 的数组`, `$.vertices[${i}]`);
      for (let k = 0; k < 3; k++) {
        if (!isFiniteNum(p[k]))
          throw new MeshError(`顶点 ${i} 分量 ${k} 不是有限数`, `$.vertices[${i}][${k}]`);
        vertices[3 * i + k] = p[k];
      }
    }

    if (!Array.isArray(data.indices)) throw new MeshError('缺少 indices 数组', '$.indices');
    if (data.indices.length % 3 !== 0)
      throw new MeshError(`indices 长度 ${data.indices.length} 不是 3 的倍数`, '$.indices');
    const triCount = data.indices.length / 3;
    if (triCount > 40000)
      throw new MeshError(`三角形数 ${triCount} 超过上限 40000`, '$.indices');

    const indices = new Uint32Array(data.indices.length);
    for (let i = 0; i < data.indices.length; i++) {
      const x = data.indices[i];
      if (!Number.isInteger(x))
        throw new MeshError(`索引 ${i} 不是整数: ${JSON.stringify(x)}`, `$.indices[${i}]`);
      if (x < 0 || x >= nv)
        throw new MeshError(`索引 ${i} = ${x} 越界（顶点数 ${nv}）`, `$.indices[${i}]`);
      indices[i] = x;
    }

    const params = readParams(data);
    const instances = readInstances(data, where);
    const cameras = readCameras(data, where);

    // 退化面检测（不报错：记录并跳过），同时计算面法线
    const degenerate = [];
    const faceNormal = new Float64Array(triCount * 3);
    for (let t = 0; t < triCount; t++) {
      const i0 = indices[3 * t], i1 = indices[3 * t + 1], i2 = indices[3 * t + 2];
      const a = [vertices[3 * i0], vertices[3 * i0 + 1], vertices[3 * i0 + 2]];
      const b = [vertices[3 * i1], vertices[3 * i1 + 1], vertices[3 * i1 + 2]];
      const c = [vertices[3 * i2], vertices[3 * i2 + 1], vertices[3 * i2 + 2]];
      const n = v3.cross(v3.sub(b, a), v3.sub(c, a));
      const l = Math.hypot(n[0], n[1], n[2]);
      if (l <= 1e-12) {
        degenerate.push(t);
        faceNormal[3 * t] = faceNormal[3 * t + 1] = faceNormal[3 * t + 2] = 0;
      } else {
        faceNormal[3 * t] = n[0] / l;
        faceNormal[3 * t + 1] = n[1] / l;
        faceNormal[3 * t + 2] = n[2] / l;
      }
    }

    return {
      name: typeof data.name === 'string' ? data.name : 'mesh',
      params, vertices, indices, instances, cameras,
      degenerate, faceNormal, triCount,
    };
  }

  function readParams(data) {
    const p = {
      maxVerts: data.maxVerts,
      maxPrims: data.maxPrims,
      coneWeight: data.coneWeight === undefined ? 0.5 : data.coneWeight,
    };
    if (!Number.isInteger(p.maxVerts) || p.maxVerts < 16 || p.maxVerts > 64)
      throw new MeshError(`maxVerts 必须是 [16,64] 整数，实际 ${p.maxVerts}`, '$.maxVerts');
    if (!Number.isInteger(p.maxPrims) || p.maxPrims < 16 || p.maxPrims > 126)
      throw new MeshError(`maxPrims 必须是 [16,126] 整数，实际 ${p.maxPrims}`, '$.maxPrims');
    if (!isFiniteNum(p.coneWeight) || p.coneWeight < 0 || p.coneWeight > 1)
      throw new MeshError(`coneWeight 必须在 [0,1]，实际 ${p.coneWeight}`, '$.coneWeight');
    return p;
  }

  function readInstances(data) {
    if (!Array.isArray(data.instances) || data.instances.length === 0)
      throw new MeshError('缺少 instances 数组（至少一个实例）', '$.instances');
    return data.instances.map((inst, k) => {
      const base = `$.instances[${k}]`;
      if (!inst || !Array.isArray(inst.matrix) || inst.matrix.length !== 16)
        throw new MeshError('实例必须含长度 16 的 matrix', base + '.matrix');
      const m = inst.matrix;
      for (let i = 0; i < 16; i++) {
        if (!isFiniteNum(m[i]))
          throw new MeshError(`矩阵元素 [${i}] 不是有限数`, `${base}.matrix[${i}]`);
      }
      // 行主序：末行 m[12..15] = [0,0,0,1]，平移在最右列 m[3],m[7],m[11]
      if (m[12] !== 0 || m[13] !== 0 || m[14] !== 0 || m[15] !== 1)
        throw new MeshError('矩阵末行必须是 [0,0,0,1]（仅支持仿射）', base + '.matrix');
      const det = MC.det3(m);
      if (!(Math.abs(det) > 1e-15))
        throw new MeshError(`实例 ${inst.id || k} 3x3 行列式为 0（奇异矩阵）`, base + '.matrix');
      return { id: typeof inst.id === 'string' ? inst.id : `inst_${k}`, matrix: m.slice(), det };
    });
  }

  function readCameras(data) {
    if (!Array.isArray(data.cameras) || data.cameras.length === 0)
      throw new MeshError('缺少 cameras 数组（至少一个相机）', '$.cameras');
    return data.cameras.map((cam, k) => {
      const base = `$.cameras[${k}]`;
      const out = { id: typeof cam.id === 'string' ? cam.id : `cam_${k}` };
      const needVec = (name, len) => {
        const q = cam[name];
        if (!Array.isArray(q) || q.length !== len || q.some((x) => !isFiniteNum(x)))
          throw new MeshError(`${name} 必须是 ${len} 个有限数`, `${base}.${name}`);
        return q.slice();
      };
      out.pos = needVec('pos', 3);
      out.target = needVec('target', 3);
      out.up = needVec('up', 3);
      if (v3.len(v3.sub(out.target, out.pos)) <= 1e-12)
        throw new MeshError('pos 与 target 重合，视线方向未定义', base);
      if (v3.len(out.up) <= 1e-12)
        throw new MeshError('up 为零向量', base + '.up');
      if (!isFiniteNum(cam.aspect) || cam.aspect <= 0)
        throw new MeshError('aspect 必须为正数', base + '.aspect');
      if (!isFiniteNum(cam.near) || !isFiniteNum(cam.far) || cam.near <= 0 || cam.far <= cam.near)
        throw new MeshError('需要 0 < near < far', base);
      if (cam.type === 'perspective') {
        out.type = 'perspective';
        if (!isFiniteNum(cam.fovYDeg) || cam.fovYDeg <= 0 || cam.fovYDeg >= 180)
          throw new MeshError('fovYDeg 必须在 (0,180)', base + '.fovYDeg');
        out.fovYDeg = cam.fovYDeg;
      } else if (cam.type === 'orthographic') {
        out.type = 'orthographic';
        if (!isFiniteNum(cam.orthoHeight) || cam.orthoHeight <= 0)
          throw new MeshError('orthoHeight 必须为正数', base + '.orthoHeight');
        out.orthoHeight = cam.orthoHeight;
      } else {
        throw new MeshError(`未知相机类型 ${JSON.stringify(cam.type)}`, base + '.type');
      }
      out.aspect = cam.aspect; out.near = cam.near; out.far = cam.far;
      return out;
    });
  }

  /** 生成压力测试网格：n*n 网格平面 + 穹顶，三角形数约 2*n*n，确定性 */
  function generateStressMesh(n, opts = {}) {
    const verts = [];
    const idx = [];
    const s = opts.scale || 10;
    for (let j = 0; j <= n; j++) {
      for (let i = 0; i <= n; i++) {
        const x = (i / n - 0.5) * s;
        const z = (j / n - 0.5) * s;
        const y = Math.sin(i * 0.7) * Math.cos(j * 0.6) * 0.8;
        verts.push([x, y, z]);
      }
    }
    const W = n + 1;
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const a = j * W + i, b = a + 1, d = (j + 1) * W + i, c = d + 1;
        idx.push(a, b, c, a, c, d);
      }
    }
    // 注入少量退化面（零面积）与一个镜像实例
    if (opts.injectDegenerate) {
      const p = verts.length;
      verts.push([s + 5, 0, 0], [s + 6, 0, 0], [s + 5.5, 0, 0]);
      idx.push(p, p + 1, p + 2);
    }
    const data = {
      name: `stress_${n}x${n}`,
      maxVerts: opts.maxVerts || 32,
      maxPrims: opts.maxPrims || 64,
      coneWeight: opts.coneWeight ?? 0.5,
      vertices: verts,
      indices: idx,
      instances: [
        { id: 'unit', matrix: MC.identity4() },
        {
          id: 'mirror_nonuniform',
          matrix: [-1.5, 0, 0, 4, 0, 2, 0, 0, 0, 0, 0.75, 0, 0, 0, 0, 1],
        },
      ],
      cameras: [
        {
          id: 'persp', type: 'perspective', pos: [s, s * 0.8, s], target: [0, 0, 0],
          up: [0, 1, 0], fovYDeg: 55, aspect: 1.5, near: 0.1, far: 200,
        },
        {
          id: 'ortho', type: 'orthographic', pos: [-s, 6, -s], target: [0, 0, 0],
          up: [0, 1, 0], orthoHeight: 14, aspect: 1.5, near: 0.1, far: 200,
        },
      ],
    };
    return data;
  }

  MC.MeshError = MeshError;
  MC.loadMeshJSON = loadMeshJSON;
  MC.generateStressMesh = generateStressMesh;
  if (typeof module !== 'undefined' && module.exports) module.exports = MC;
})(typeof globalThis !== 'undefined' ? globalThis : this);
