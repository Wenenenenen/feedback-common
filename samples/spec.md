# masking-bit-cases 格式与心理声学分配约定

## 1. 输入文件
- 单声道 48kHz、16 位有符号小端 PCM WAV（最长 60 秒）。归一化样本 `x[n] = sample_int16 / 32768.0`。非 48kHz、非单声道、非 16 位 PCM 或超长文件须拒绝并指出原因。
- 规格配置 `params.json`（网页可替换）：
  - `fft_size`: 512，`hop_size`: 256（50% 重叠）；帧 `m` 取 `[m*256, m*256+512)`，仅当起始偏移 `< total_samples` 时成帧，末尾不足 512 补零。
  - `bark[0..255]`, `ltq[0..255]`: 谱线 `k` 的 Bark 值与绝对听阈（dB SPL），有效谱线 `k = 1..255`。
  - `critical_bands`: 24 个不重叠临界带闭区间 `[low_k, high_k]`，覆盖 `1..255`。
  - `subbands`: 32 个子带，第 `sb = 0..30` 为 `[sb*8 + 1, sb*8 + 8]`，第 `31` 为 `[249, 255]`。
  - `alloc_table`: 合法档位数组（按 `bits_per_sample` 升序），含 `bits_per_sample` 与 `snr_db`；`header_bits` 为某子带从 0 档首次升档的一次性头开销，`samples_per_subband_frame` 固定为 `12`。从档 `a` 升到 `b` 的增量开销为 `(b.bits - a.bits) * 12 + (header_bits if a.bits == 0 else 0)`。
  - `default_frame_bit_budget`: 每帧默认总比特预算（页面可调）。

## 2. 功率谱计算
- 周期汉宁窗：`w[n] = 0.5 * (1 - cos(2 * pi * n / 512))`（`n = 0..511`）。
- DFT：`X[k] = sum_{n=0}^{511} (x[n] * w[n]) * exp(-j * 2 * pi * k * n / 512)`。
- 功率谱：`P[k] = max(-200.0, 96.0 + 10.0 * log10((|X[k]|^2) / (512.0^2) + 1e-30))`（`k = 1..255`）。

## 3. 音调与非音调掩蔽源提取
- 维护 `consumed[1..255]` 初始全 `false`。
- 音调峰判定（`k` 从 `3` 到 `249` 升序扫描）：
  - 邻域偏移 `J(k)`：`3..62` 为 `{-2,+2}`；`63..126` 为 `{-3,-2,+2,+3}`；`127..249` 为 `{-6..-2,+2..+6}`。
  - 若 `P[k] > P[k-1]` 且 `P[k] >= P[k+1]` 且对全部 `j in J(k)` 有 `P[k] - P[k+j] >= 7.0`：
    - 线性功率合并三线：`P_tm(k) = 10 * log10(10^(P[k-1]/10) + 10^(P[k]/10) + 10^(P[k+1]/10))`；
    - 置 `consumed[k-1] = consumed[k] = consumed[k+1] = true`；
    - 加入音调源 `(index=k, spl=P_tm(k), type="tonal")`。
- 非音调源提取（逐临界带）：
  - 收集带内所有 `consumed[k] == false` 的谱线集合 `U`；若 `U` 非空：
    - 线性功率和：`P_nm = 10 * log10(sum_{k in U} 10^(P[k]/10))`；
    - 几何中心索引：`k_bar = floor(exp(mean_{k in U} ln(k)) + 0.5)`，钳制至 `[low_k, high_k]`；
    - 加入非音调源 `(index=k_bar, spl=P_nm, type="non_tonal")`。

## 4. 掩蔽源删减
1. 听阈过滤：删除所有 `spl < ltq[index]` 的音调与非音调源（网页手动禁用的源同步在此剔除）。
2. 0.5 Bark 邻近淘汰：剩余源按 `(index升序, tonal优先于non_tonal)` 排序，循环直至无相邻对满足 `bark[b.index] - bark[a.index] < 0.5`：
   - 选取最靠前的冲突相邻对 `(a, b)`；
   - 保留 `spl` 更大者（若 `|a.spl - b.spl| <= 1e-12` 保留索引更小者，仍相同保留 `tonal`），立即删除较弱者（已删源不可继续淘汰后续源）。

## 5. 扩展函数、全局掩蔽阈值与 32 子带 SMR
- 令 `dz = bark[i] - bark[j]`，仅当 `-3.0 <= dz < 8.0` 时源 `j` 对线 `i` 有贡献：
  - `av = -1.525 - 0.275 * bark[j] - 4.5`（音调）或 `-1.525 - 0.175 * bark[j] - 0.5`（非音调）。
  - 扩展函数 `vf(dz, spl_j)`：
    - `-3.0 <= dz < -1.0`: `17 * (dz + 1) - (0.4 * spl_j + 6)`
    - `-1.0 <= dz < 0.0`: `(0.4 * spl_j + 6) * dz`
    - `0.0 <= dz < 1.0`: `-17 * dz`
    - `1.0 <= dz < 8.0`: `-(dz - 1) * (17 - 0.15 * spl_j) - 17`
  - `T(i, j) = spl_j + av + vf(dz, spl_j)`。
- 功率域叠加：`LTg[i] = 10 * log10(10^(ltq[i]/10) + sum_j 10^(T(i,j)/10))`（`i = 1..255`）。
- 32 子带信掩比：`SMR[sb] = max_{k in sb} P[k] - min_{k in sb} LTg[k]`。

## 6. 32 子带迭代比特分配
- 初始 `idx[sb] = 0`，剩余预算 `rem = frame_bit_budget`。
- 每轮在所有未达最高档且升至 `idx[sb] + 1` 的增量开销 `cost <= rem` 的可负担子带中，挑选当前 `MNR[sb] = alloc_table[idx[sb]].snr_db - SMR[sb]` 最小者（差 `<= 1e-12` 取小 `sb`），将其升一档并 `rem -= cost`；无任何可负担子带时结束（不可因全局最小 MNR 子带负担不起就提前结束）。

## 7. 导出 JSON
包含 `sample_rate`, `frame_count`, `frame_bit_budget`, `frames`（每帧含 `frame_index, maskers, smr, alloc_level, bits_used, bits_remaining, min_mnr`）。
