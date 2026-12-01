# LSF 语音共振峰重合成与 LSF1 码流约定 (lsf-vocoder-cases)

## 1. 输入音频与分帧预处理
- 输入：1 到 2 条 16 kHz、16 位小端单声道 PCM WAV，单条最长 60 秒；样本归一化为 `x[n] = int16 / 32768.0`。
- 预加重：`x_p[n] = x[n] - 0.97 * x[n - 1]`（`x[-1] = 0`）。
- 分帧：帧长 `N = 320`（20 ms）、帧移 `H = 160`（10 ms）、帧数 `F = ceil(L / H)`，尾部不足补 0；分析窗为 Hamming 窗 `w[n] = 0.54 - 0.46 * cos(2*pi*n / (N - 1))`（`n = 0..N-1`）。
- LPC 阶数 `p` 可选 `8, 10, 12, 16`（均为偶数）。

## 2. 自相关正则化、Levinson-Durbin 与切比雪夫 LSF 求根
- 加窗帧自相关 `R[k] = sum_{n=0}^{N-1-k} s[n] * s[n+k]`（`k = 0..p`）。
- 静音与奇异帧防护：若 `R[0] < 1e-12`，直接输出中性平坦滤波器（`a = [1, 0, ..., 0]`，均匀 LSF `omega_k = k * pi / (p + 1)`，增益 `0`）；否则执行白噪底与滞后窗正则化：`R[0] *= 1.0001`，`R[k] *= exp(-0.5 * (2*pi*60*k / 16000)^2)`（`k >= 1`）。
- Levinson-Durbin 递推求 `A(z) = 1 + sum_{k=1}^p a_k z^{-k}` 及预测残差能量 `E_p`。
- 构造对称/反对称多项式：
  - `P(z) = A(z) + z^{-(p+1)} A(z^{-1})`，除去 `z = -1` 因子得到 `P'(z) = P(z) / (1 + z^{-1})`（`p` 次对称）。
  - `Q(z) = A(z) - z^{-(p+1)} A(z^{-1})`，除去 `z = +1` 因子得到 `Q'(z) = Q(z) / (1 - z^{-1})`（`p` 次对称）。
- 令 `m = p / 2`，将 `P'(z)` 与 `Q'(z)` 改写为 `x = cos(omega) in [-1, 1]` 的 `m` 次切比雪夫多项式 `F_P(x)`、`F_Q(x)`（利用 `T_0=1, T_1=x, T_k=2xT_{k-1}-T_{k-2}`）。
- 在 `x in (-1, 1)` 上隔离并精炼 `F_P(x)` 与 `F_Q(x)` 的全部 `m` 个实根，换算 `omega = arccos(x)` 并升序合并为严格交错序列 `0 < omega_1 < omega_2 < ... < omega_p < pi`（奇数下标来自 `P'`、偶数下标来自 `Q'`），每个根精度须 `<= 1e-7 rad`。

## 3. LSF 频偏、双轨插值、间距钳位与 Schur-Cohn 核对
- 共振峰频偏参数 `warp in [0.6, 1.5]`：`omega'_k = pi * (omega_k / pi)^(1 / warp)`。
- 双轨互换参数 `morph in [0, 1]`：对齐至较短轨长度，声道包络取 `omega_mix = (1 - morph) * omega_A + morph * omega_B`，激励残差默认取主轨（可选切副轨激励）。
- 最小间距钳位 `delta_min = 0.015 rad`：顺序前推满足 `omega_1 >= delta_min`、`omega_k >= omega_{k-1} + delta_min`，若 `omega_p > pi - delta_min` 再逆序回推压入 `[delta_min, pi - delta_min]`，确保严格有序。
- LSF 逆还原 LPC：将奇数位乘积 `(1 + z^{-1}) * prod (1 - 2 cos(omega_{2j-1}) z^{-1} + z^{-2})` 得 `P(z)`，偶数位乘积 `(1 - z^{-1}) * prod (1 - 2 cos(omega_{2j}) z^{-1} + z^{-2})` 得 `Q(z)`，`A(z) = 0.5 * (P(z) + Q(z))`。
- 极点稳定核对：对每个子帧的 `A(z)` 执行 Schur-Cohn 降阶递推求反射系数 `k_1..k_p`，必须全部满足 `|k_m| < 1.0`。

## 4. 四子帧插值、连续滤波与区间导出一致
- 第 `t` 跳的 `160` 个样本均分为 4 个 `40` 样本子帧（`s = 1..4`），线性插值 `omega(t, s) = (1 - s/4) * omega[t-1] + (s/4) * omega[t]`（`t = 0` 时 `omega[-1] = omega[0]`），每子帧逆还原 `A(z)` 后用直接 I 型全极点滤波器 `y_p[n] = e[n] - sum_{k=1}^p a_k y_p[n-k]` 连续滤波，再经去加重 `y[n] = y_p[n] + 0.97 * y[n-1]` 并舍入 `clamp(round(y[n] * 32768), -32768, 32767)` 为 PCM16。
- 任意子区间 `[startFrame, endFrame)` 的导出或试听必须推进前置状态（或从整轨状态切片），使其 PCM16 样本与整轨从第 0 帧渲染结果的 `[startFrame*160, endFrame*160)` 切片逐样本完全相同。

## 5. LSF1 二进制流格式（小端）
- 文件头（20 字节）：Magic `b"LSF1"` (4B) + `version=1` (u16) + `order p` (u16) + `hop=160` (u16) + `flags` (u16) + `num_frames` (u32) + `header_crc32` (u32，覆盖前 16 字节)。
- 帧体：每帧含 `voiced` (u8, 0/1) + `pitch_lag` (u16, 0 或 20..240) + `log_gain_q16` (i16, `round(log2(max(gain, 2^-15)) * 1024)`) + `p` 个 `u8` 量化 LSF（`q_k = clamp(round(omega_k / pi * 255), 1, 254)` 且严格递增 `q_k > q_{k-1}`）+ 尾部 4 字节整块载荷 CRC-32。
- 解码坏魔数、坏 CRC-32、非法阶数、非严格递增 LSF 或截断帧须报字节偏移与原因，且不覆盖当前有效状态。
