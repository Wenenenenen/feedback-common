# descriptor-perturb-cases 格式与管线绑定状态机约定

## 1. 输入格式（JSON）
- `min_offset_alignment`: 正整数（如 `256`），动态缓冲偏移必须为其非负整数倍。
- `push_constant_size`: 正整数（`128` 字节）。
- `set_layouts`: `id -> {"bindings": [{"binding": int, "type": str, "count": int, "stages": [str]}]}`。`type` 取 `"UNIFORM_BUFFER"`, `"STORAGE_BUFFER"`, `"UNIFORM_BUFFER_DYNAMIC"`, `"STORAGE_BUFFER_DYNAMIC"`, `"SAMPLED_IMAGE"`, `"SAMPLER"` 之一；`stages` 为 `["VERTEX", "FRAGMENT", "COMPUTE"]` 非空子集。
- `pipeline_layouts`: `id -> {"set_layouts": [set_layout_id...], "push_ranges": [{"stages": [str], "offset": int, "size": int}]}`（最多 8 槽 `0..7`）。
- `pipelines`: `id -> {"bind_point": "GRAPHICS"|"COMPUTE", "layout": pipeline_layout_id, "used_bindings": [{"set": int, "binding": int, "stages": [str]}], "used_push_ranges": [{"stages": [str], "offset": int, "size": int}]}`。
- `descriptor_sets`: `id -> {"layout": set_layout_id, "dynamic_ranges": [{"binding": int, "range": int, "buffer_size": int}]}`。
- `commands`: 最多 40000 条，索引 `0..M-1`：
  1. `{"op": "bind_pipeline", "pipeline": pid}`
  2. `{"op": "bind_descriptor_sets", "bind_point": "GRAPHICS"|"COMPUTE", "layout": lid, "first_set": int, "sets": [ds_id...], "dynamic_offsets": [int...]}`
  3. `{"op": "push_constants", "bind_point": "GRAPHICS"|"COMPUTE", "layout": lid, "stages": [str], "offset": int, "size": int}`
  4. `{"op": "draw"}`（`GRAPHICS`）或 `{"op": "dispatch"}`（`COMPUTE`）
  5. `{"op": "reset_bind_point", "bind_point": "GRAPHICS"|"COMPUTE"}`

## 2. 双绑定点隔离与布局兼容性定义
- `GRAPHICS` 与 `COMPUTE` 各自维护独立状态：`bound_pipeline`、`sets[0..7]`（`ds_id`, `bound_layout`, `state: "UNBOUND"|"VALID"|"DISTURBED"`, `culprit_cmd`, `dynamic_offsets_map`）与 `push_bytes[0..127][stage]`（`valid`, `layout`, `culprit_cmd`）。
- 两个 Pipeline Layout `L1, L2`：
  - `pc_compat(L1, L2)`：两者的 `push_ranges` 规范化集合（按 `(offset, size, sorted(stages))` 排序去重）完全相同。
  - `set_compat(L1, L2, k)`：`pc_compat(L1, L2)` 为真，且对所有 `0 <= i <= k`，`L1.set_layouts[i]` 与 `L2.set_layouts[i]` 的绑定槽列表按 `binding` 排序后逐项 `(binding, type, count, stage_set)` 完全相同。

## 3. 命令执行与级联扰动规则
1. `bind_pipeline`（命令号 `idx`）：更新对应 `bind_point` 的 `bound_pipeline`（布局 `L_new`）。对当前 `state == "VALID"` 的每个槽 `s = 0..7`，若 `!set_compat(sets[s].bound_layout, L_new, s)`，置 `state = "DISTURBED", culprit_cmd = idx`。
2. `bind_descriptor_sets`（命令号 `idx`，布局 `L_cmd`）：
   - 校验 `0 <= first_set`、`first_set + len(sets) <= len(L_cmd.set_layouts)` 及每个 `sets[j]` 的绑定槽定义与 `L_cmd.set_layouts[first_set+j]` 一致；动态偏移按 `j` 升序、集合内按动态槽 `binding` 升序消费，数量必须严格匹配，每项须满足 `off >= 0`、`off % min_offset_alignment == 0` 且 `off + range <= buffer_size`。若违反，上报 `DYNAMIC_OFFSET_ERROR`（或 `INVALID_COMMAND`）并将该受损槽标记为 `DISTURBED, culprit_cmd = idx`。
   - 低位检查：对 `s < first_set` 且 `state == "VALID"`，若 `!set_compat(sets[s].bound_layout, L_cmd, s)`，置 `DISTURBED, culprit_cmd = idx`。
   - 写入本批通过校验的槽为 `VALID, bound_layout = L_cmd, culprit_cmd = -1`。
   - 高位级联扰动：对 `s >= first_set + len(sets)` 且 `state == "VALID"`，若 `!set_compat(sets[s].bound_layout, L_cmd, s)`，置 `DISTURBED, culprit_cmd = idx`。
3. `push_constants`（命令号 `idx`，布局 `L_cmd`，阶段 `S_cmd`，`[offset, offset+size)`）：
   - 区间须在 `[0, push_constant_size]` 内且被 `L_cmd.push_ranges` 中包含全部 `S_cmd` 的单条范围完整覆盖；否则报错。
   - 对本 `bind_point` 任意字节 `b` 与阶段 `st`：若 `valid == true` 且 `!pc_compat(layout, L_cmd)`，置 `valid = false, culprit_cmd = idx`。
   - 对本 `bind_point` 任意 `sets[s]` 若 `state == "VALID"` 且 `!pc_compat(sets[s].bound_layout, L_cmd)`，置 `DISTURBED, culprit_cmd = idx`。
   - 将 `[offset, offset+size)` 内每字节及每个 `st in S_cmd` 置为 `{valid: true, layout: L_cmd, culprit_cmd: -1}`。
4. `draw` / `dispatch`（命令号 `idx`）：
   - 无已绑管线报 `NO_PIPELINE`。
   - 仅检查管线 `used_bindings` 中的 `(set, binding, stages)`：对应 `sets[set]` 须 `state == "VALID"` 且与当前管线布局在 `set` 兼容，否则报 `SET_UNBOUND` 或 `SET_DISTURBED` 并附 `culprit_cmd`。
   - 仅检查管线 `used_push_ranges` 中每条的字节与阶段：须 `valid == true` 且 `pc_compat(layout, bound_pipeline.layout)`，否则按连续字节区间和相同 `culprit_cmd` 合并报 `PUSH_CONSTANT_INVALID`。未静态使用的失效槽位与字节不得报错。
5. `reset_bind_point`（命令号 `idx`）：清空该绑定点管线、集合（`UNBOUND, culprit_cmd = idx`）与 Push Constant 字节。

## 4. 导出 JSON
包含 `summary`、`violations`（按 `cmd_index` 升序，含 `cmd_index, bind_point, kind, set, binding, byte_range, stages, culprit_cmd`）和编辑后的 `commands`。
