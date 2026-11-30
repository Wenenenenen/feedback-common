/* 确定性邻接前沿分簇（不使用任何现成分簇库）
 * 规则严格遵循 convention.md 第 2 节：
 *  - 邻接 = 共享顶点；种子 = 未访问邻居数最少，平局取最小三角形编号
 *  - 前沿候选受 maxVerts 约束；得分 shared/3 - coneWeight*(1-dot(n,avg))，平局取最小编号
 */
(function (global) {
  'use strict';
  const MC = global.MC || (global.MC = {});
  const v3 = MC.v3;

  function buildAdjacency(mesh) {
    const nv = mesh.vertices.length / 3;
    const vertTris = new Array(nv);
    for (let i = 0; i < nv; i++) vertTris[i] = [];
    const alive = new Uint8Array(mesh.triCount); // 1 = 非退化、参与分簇
    for (let t = 0; t < mesh.triCount; t++) {
      if (mesh.faceNormal[3 * t] !== 0 || mesh.faceNormal[3 * t + 1] !== 0 ||
          mesh.faceNormal[3 * t + 2] !== 0) {
        alive[t] = 1;
        const a = mesh.indices[3 * t], b = mesh.indices[3 * t + 1], c = mesh.indices[3 * t + 2];
        vertTris[a].push(t);
        if (b !== a) vertTris[b].push(t);
        if (c !== a && c !== b) vertTris[c].push(t);
      }
    }
    return { vertTris, alive };
  }

  /** 未访问邻居数（去重），用 stamp 数组标记 */
  function countUnvisitedNeighbors(t, mesh, adj, visited, stamp, mark) {
    const ids = mesh.indices;
    let count = 0;
    for (let k = 0; k < 3; k++) {
      const list = adj.vertTris[ids[3 * t + k]];
      for (let j = 0; j < list.length; j++) {
        const u = list[j];
        if (u === t || visited[u] || stamp[u] === mark) continue;
        stamp[u] = mark;
        count++;
      }
    }
    return count;
  }

  function clusterMesh(mesh, params) {
    const { indices, faceNormal, triCount } = mesh;
    const adj = buildAdjacency(mesh);
    const { vertTris, alive } = adj;
    const visited = new Uint8Array(triCount);

    // 邻居数初始化与递减（去重）
    const neighborCount = new Int32Array(triCount);
    const stamp = new Int32Array(triCount);
    let mark = 1;
    for (let t = 0; t < triCount; t++) {
      if (alive[t]) neighborCount[t] = countUnvisitedNeighbors(t, mesh, adj, visited, stamp, mark++);
    }

    const clusters = [];
    const { maxVerts, maxPrims, coneWeight } = params;

    // 复用缓冲
    const inFrontier = new Int32Array(triCount); // 标记当前簇前沿（用簇序号）
    let frontier = [];
    let clusterSeq = 0;

    const addNeighborsToFrontier = (t) => {
      for (let k = 0; k < 3; k++) {
        const list = vertTris[indices[3 * t + k]];
        for (let j = 0; j < list.length; j++) {
          const u = list[j];
          if (!visited[u] && inFrontier[u] !== clusterSeq) {
            inFrontier[u] = clusterSeq;
            frontier.push(u);
          }
        }
      }
    };

    let totalAlive = 0;
    for (let t = 0; t < triCount; t++) totalAlive += alive[t];
    let assigned = 0;

    while (assigned < totalAlive) {
      // 1) 选种子：未访问邻居数最少，平局最小编号
      let seed = -1, bestCount = Infinity;
      for (let t = 0; t < triCount; t++) {
        if (alive[t] && !visited[t] && neighborCount[t] < bestCount) {
          bestCount = neighborCount[t];
          seed = t;
        }
      }

      // 开新簇
      clusterSeq++;
      frontier.length = 0;
      const clusterVerts = [];
      const localMap = new Map(); // global vert -> local
      const clusterTris = [];
      let sumNx = 0, sumNy = 0, sumNz = 0;

      const addTri = (t) => {
        visited[t] = 1;
        assigned++;
        clusterTris.push(t);
        for (let k = 0; k < 3; k++) {
          const g = indices[3 * t + k];
          if (!localMap.has(g)) {
            localMap.set(g, clusterVerts.length);
            clusterVerts.push(g);
          }
        }
        sumNx += faceNormal[3 * t];
        sumNy += faceNormal[3 * t + 1];
        sumNz += faceNormal[3 * t + 2];
        // 邻居数递减（去重）
        for (let k = 0; k < 3; k++) {
          const list = vertTris[indices[3 * t + k]];
          for (let j = 0; j < list.length; j++) {
            const u = list[j];
            if (u === t || visited[u] || stamp[u] === mark) continue;
            stamp[u] = mark;
            neighborCount[u]--;
          }
        }
        mark++;
        addNeighborsToFrontier(t);
      };

      addTri(seed);

      // 2) 前沿扩张
      while (clusterTris.length < maxPrims) {
        const sl = Math.hypot(sumNx, sumNy, sumNz);
        const avgOk = sl > 0;
        const ax = avgOk ? sumNx / sl : 0;
        const ay = avgOk ? sumNy / sl : 0;
        const az = avgOk ? sumNz / sl : 0;

        let best = -1, bestScore = -Infinity;
        let write = 0;
        for (let fi = 0; fi < frontier.length; fi++) {
          const t = frontier[fi];
          if (visited[t]) continue;
          // 顶点预算：新增唯一顶点数
          let newVerts = 0;
          for (let k = 0; k < 3; k++) {
            if (!localMap.has(indices[3 * t + k])) newVerts++;
          }
          if (clusterVerts.length + newVerts > maxVerts) continue; // 顶点集单调，本簇内永不合法
          // 压缩保留合法候选
          frontier[write++] = t;
          let shared = 0;
          for (let k = 0; k < 3; k++) if (localMap.has(indices[3 * t + k])) shared++;
          const nx = faceNormal[3 * t], ny = faceNormal[3 * t + 1], nz = faceNormal[3 * t + 2];
          const dot = avgOk ? nx * ax + ny * ay + nz * az : 0;
          const score = shared / 3.0 - coneWeight * (1.0 - dot);
          if (score > bestScore || (score === bestScore && t < best)) {
            bestScore = score;
            best = t;
          }
        }
        frontier.length = write;
        if (best < 0) break;
        addTri(best);
      }

      // 封簇：局部索引（首次加入顺序映射）
      const localIndices = new Uint8Array(clusterTris.length * 3);
      for (let i = 0; i < clusterTris.length; i++) {
        const t = clusterTris[i];
        localIndices[3 * i] = localMap.get(indices[3 * t]);
        localIndices[3 * i + 1] = localMap.get(indices[3 * t + 1]);
        localIndices[3 * i + 2] = localMap.get(indices[3 * t + 2]);
      }
      clusters.push({
        triangles: clusterTris.slice(),
        globalVertices: clusterVerts.slice(),
        localIndices,
        vertCount: clusterVerts.length,
        primCount: clusterTris.length,
      });
    }

    // 后处理：偏移量（primOffset 以局部索引数为单位，每面 3 个）
    let vertOffset = 0, primOffset = 0;
    for (const cl of clusters) {
      cl.vertOffset = vertOffset;
      cl.primOffset = primOffset;
      vertOffset += cl.vertCount;
      primOffset += cl.primCount * 3;
    }

    return clusters;
  }

  MC.clusterMesh = clusterMesh;
  if (typeof module !== 'undefined' && module.exports) module.exports = MC;
})(typeof globalThis !== 'undefined' ? globalThis : this);
