      // 6b) 确定性配对选择（重合链已在步骤 5 冻结）：
      //  小规模枚举 IN↔OUT 双射，用局部几何罚分选择：同源自配对 / 平行对 / 前向无解重罚，
      //  角度角距作 tie-break（分裂事件的正确交叉配对由此选出；自配对 M0 被重罚淘汰）。
      //  大规模或端数不匹配时用角度循环对齐贪心，保证接线闭合且 O(k log k)。
      const chosen = new Map();
      function pairLocalCost(pr) {
        const eA = EMap.get(pr.inEnd.f.eid), eB = EMap.get(pr.outEnd.f.eid);
        let cost = 0;
        if (pr.inEnd.f.eid === pr.outEnd.f.eid) cost += 1e9;
        const detN = eA.nx * eB.ny - eA.ny * eB.nx;
        if (Math.abs(detN) < 1e-9) cost += 1e9;
        const dang = Math.abs(Math.atan2(
          Math.sin(pr.inEnd.angle - pr.outEnd.angle),
          Math.cos(pr.inEnd.angle - pr.outEnd.angle)));
        cost += dang; // tie-break：射线方向越接近（共线续接）越优先
        return cost;
      }
      function angularGreedy(ends) {
        const sorted = ends.slice().sort((a, b) => a.angle - b.angle);
        const inS = sorted.filter(e => e.role === 'in');
        const outS = sorted.filter(e => e.role === 'out');
        if (inS.length === 0) return [];
        if (outS.length === 0) return inS.map(ie => ({ inEnd: ie, outEnd: null }));
        if (inS.length === outS.length) {
          let bestOff = 0, bestCost = Infinity;
          for (let off = 0; off < outS.length; off++) {
            let c = 0;
            for (let k = 0; k < inS.length; k++) {
              const o = outS[(k + off) % outS.length];
              c += Math.abs(Math.atan2(Math.sin(inS[k].angle - o.angle), Math.cos(inS[k].angle - o.angle)));
            }
            if (c < bestCost) { bestCost = c; bestOff = off; }
          }
          return inS.map((ie, k) => ({ inEnd: ie, outEnd: outS[(k + bestOff) % outS.length] }));
        }
        return inS.map((ie, k) => ({ inEnd: ie, outEnd: outS[k % outS.length] }));
      }
      for (const cl of clusters) {
        const ends = openByCl.get(cl.id);
        const ins = ends.filter(e => e.role === 'in');
        const outs = ends.filter(e => e.role === 'out');
        let opt;
        if (ins.length === 0 && outs.length === 0) opt = [];
        else if (ins.length !== outs.length || ins.length > 3) opt = angularGreedy(ends);
        else {
          const perms = [];
          const used = new Array(outs.length).fill(false);
          (function dfs(k, cur) {
            if (k === ins.length) { perms.push(cur.slice()); return; }
            for (let j = 0; j < outs.length; j++) {
              if (used[j]) continue;
              used[j] = true; cur.push({ inEnd: ins[k], outEnd: outs[j] });
              dfs(k + 1, cur); cur.pop(); used[j] = false;
            }
          })(0, []);
          let best = perms[0], bestC = Infinity;
          for (const p of perms) {
            const c = p.reduce((s, pr) => s + pairLocalCost(pr), 0);
            if (c < bestC) { bestC = c; best = p; }
          }
          opt = best;
        }
        chosen.set(cl.id, opt);
      }
