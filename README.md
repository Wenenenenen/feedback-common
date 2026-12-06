# BVH 局部重建调试台

动态场景 BVH 退化排查与预算内局部重建的纯前端工具。物体移动后先整树 Refit，再在单帧图元预算内**精确最优**地挑选互不为祖先的子树集合重建，使整树 SAH 总代价下降最大；同时提供射线遍历核对与包围盒/树结构可视化。

## 运行

直接用浏览器打开 `index.html`（无需服务器，内置样例自动加载），或：

```bash
python3 -m http.server 8000   # 然后访问 http://localhost:8000
```

- **帧**：滑块/按钮切换帧（连续帧演进：每帧在上帧重建后的拓扑上推进）
- **预算 B**：0–512 可调，改动后自动从第 0 帧重算整个序列
- **视图**：仅 Refit / 最优重建后 对比同一帧的两棵树
- **投影**：XY / XZ / YZ 包围盒投影，颜色区分深度，品红粗框为本帧重建子树根
- **射线核对表**：每条射线在两棵树下的 `hit_prim_id / hit_t / visited_nodes / tri_tests`，命中必须一致（不一致红色高亮）
- **导出结果 JSON**：每帧 `frame_index, budget, refit_sah, rebuilt_sah, selected_nodes, used_budget, ray_stats`
- 自定义场景：「加载 JSON…」，格式见 `data/moving_clusters.json`（≤4096 图元，≤512 预算）

## 实现要点（`js/bvh-core.js`，无第三方依赖）

- **16 桶 Binned SAH 建树**：三轴枚举、平手（≤1e-12）先轴号小再切分小；有效切分代价严格小于 `c_isect·N` 才递归；三轴质心跨度全 ≤1e-9 时按 id 升序平分；节点按前序 DFS 连续编号
- **帧间 Refit**：自底向上重算包围盒；`TreeSAH = RawSAH / SA(root)`
- **候选子树**：对每个 `w(u) ≤ B` 的内部节点用最新图元独立重建，`gain = SubRawSAH_refit − SubRawSAH_new`，仅保留 `gain > 1e-12`
- **预算内精确最优选择**：树上背包 DP（`f(u,b)` = 子树 u 内预算 b 的最优解，取 u 则子孙不可取，天然满足互不祖先约束），最大化总降幅；降幅差 ≤1e-9 取占图元更少者；再平手按重建前节点号升序列表字典序最小
- **射线遍历**：原始 dir 的 Slab 求交 + 双面 Möller–Trumbore（容差 1e-9）；子节点按进入距离先近后远（差 ≤1e-12 先左），出栈时 `t_enter > best_t` 剪枝且不计入 `visited_nodes`；同 t 取最小图元 id

性能：4096 图元、预算 512 时单帧 Refit + 最优重建约 270ms（限制 2s）。

## 测试

`test/` 下有独立的 Python 参照实现（`reference.py`）与 JS 核心交叉验证：

```bash
# 样例比对
node test/run_node.js data/moving_clusters.json 16 /tmp/js.json
python3 -I test/reference.py data/moving_clusters.json 16 /tmp/py.json
python3 -I test/compare.py /tmp/js.json /tmp/py.json

# 随机场景生成（seed n_prims n_frames n_rays out）
python3 -I test/gen_cases.py 1 200 5 24 /tmp/case.json
```

已验证：样例 + 25 组随机场景/预算组合 + 退化边界（质心全重合、共面零面积、极少图元）+ 4096 图元压测，JS 与 Python 输出全部一致（浮点 1e-9 相对容差，其余严格相等）。
