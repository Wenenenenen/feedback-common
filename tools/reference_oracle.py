#!/usr/bin/env python3 -I
"""Independent reference solver for dropout-covariance-repair.

Literal transcription of guide.txt:
  holes: [ch, start, end) half-open; union per channel.
  a[k] for k=1..p is a 2x2 matrix (order index k-1 in JSON).
  x[n] is the real PCM code value; x[m]=0 outside [0,N); in-domain
  samples not in the union mask are fixed to their PCM codes.
  for n in 0..N+p-1:  r[n] = x[n] - sum_{k=1..p} A[k] x[n-k]
  J = sum_n sum_c w[c] * r[n,c]^2 + lambda * sum_{missing i} x_i^2
Solve the unique SPD normal equations with numpy dense LU.

Usage:
  python3 -I reference_oracle.py <dropout.wav> <fit.json> <out.json>
"""
import sys, json, struct, wave
import numpy as np


def read_wav_pcm16(path):
    with wave.open(path, "rb") as w:
        assert w.getnchannels() == 2, "only stereo supported"
        assert w.getsampwidth() == 2, "only PCM16 supported"
        assert w.getframerate() == 48000, "only 48kHz supported"
        assert w.getcomptype() == "NONE", "PCM only"
        n = w.getnframes()
        raw = w.readframes(n)
    x = np.frombuffer(raw, dtype="<i2").astype(np.float64)
    x = x.reshape(n, 2)
    return x  # shape (N,2), code values


def union_mask(holes, n):
    mask = [set() for _ in range(2)]
    for ch, s, e in holes:
        for f in range(s, min(e, n)):
            mask[ch].add(f)
    return mask


def solve(wav_path, fit_path):
    x = read_wav_pcm16(wav_path)
    N = x.shape[0]
    fit = json.load(open(fit_path, "r", encoding="utf-8"))
    holes = fit["holes"]
    A = [np.asarray(m, dtype=np.float64) for m in fit["a"]]  # A[0] = lag 1
    p = len(A)
    w = np.asarray(fit["w"], dtype=np.float64)
    lam = float(fit["lambda"])

    mask = union_mask(holes, N)
    # variable ordering: frame-major interleaved scalar (frame, ch)
    var_index = {}
    vars_ = []
    for f in range(N):
        for c in range(2):
            if f in mask[c]:
                var_index[(f, c)] = len(vars_)
                vars_.append((f, c))
    M = len(vars_)

    # full signal vector indexed by (f,c); outside-domain accesses -> 0
    X = np.zeros((N + p + 1, 2), dtype=np.float64)  # room for tail rows
    X[:N, :] = x

    # known fill: observed codes everywhere except missing -> 0 at missing
    xk = x.copy()
    for c in range(2):
        for f in mask[c]:
            xk[f, c] = 0.0

    # Build H (M x M) and b (M,) by literal residual-row accumulation.
    # Residual row n uses coefficient L[n][(f,c)] for f in {n, n-1..n-p}.
    H = np.zeros((M, M), dtype=np.float64)
    b = np.zeros(M, dtype=np.float64)

    def coeff(n, f, c_out, c_in):
        """Coefficient of X[f,c_in] in r[n,c_out]."""
        if f == n:
            return 1.0 if c_out == c_in else 0.0
        for k in range(1, p + 1):
            if f == n - k:
                return -A[k - 1][c_out, c_in]
        return 0.0

    for n in range(0, N + p):
        # residual with missing zero (known-only signal)
        rk = np.zeros(2, dtype=np.float64)
        if 0 <= n < N:
            rk += xk[n]
        for k in range(1, p + 1):
            f = n - k
            if 0 <= f < N:
                rk -= A[k - 1] @ xk[f]
        # stencil frames
        frames = set()
        if 0 <= n < N:
            frames.add(n)
        for k in range(1, p + 1):
            f = n - k
            if 0 <= f < N:
                frames.add(f)
        # for each output channel, accumulate outer product over missing vars
        for cout in range(2):
            wc = w[cout]
            mis_pos = [(f, cin) for f in frames for cin in range(2)
                       if (f, cin) in var_index]
            if not mis_pos:
                # still contributes to nothing (no unknowns in stencil)
                continue
            L = np.array([coeff(n, f, cout, cin) for (f, cin) in mis_pos])
            idx = [var_index[p] for p in mis_pos]
            # H[idx_i, idx_j] += wc * L_i * L_j
            H[np.ix_(idx, idx)] += wc * np.outer(L, L)
            # b_i += -wc * L_i * rk[cout]  (solve H u = b)
            b[idx] += -wc * L * rk[cout]

    for i in range(M):
        H[i, i] += lam

    u = np.linalg.solve(H, b)
    # residual check
    res = H @ u - b

    out = {
        "N": N, "sr": 48000, "p": p, "M": M,
        "lambda": lam, "w": fit["w"],
        "variables": [
            {"ch": c, "frame": f,
             "before": int(x[f, c]),
             "unquantized": float(u[var_index[(f, c)]])}
            for (f, c) in vars_
        ],
        "max_normal_residual": float(np.max(np.abs(res))),
        "H_cond_est": float(np.linalg.cond(H)),
    }
    return out, x, u, var_index, mask


def main():
    wav_path, fit_path, out_path = sys.argv[1], sys.argv[2], sys.argv[3]
    out, x, u, vidx, mask = solve(wav_path, fit_path)
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, indent=2)
    print(f"M={out['M']} max|H u-b|={out['max_normal_residual']:.3e} "
          f"cond~{out['H_cond_est']:.3e}")
    for v in out["variables"][:8]:
        print(v)
    # build repaired int16 and save for listening comparison
    rep = x.copy()
    for v in out["variables"]:
        rep[v["frame"], v["ch"]] = v["unquantized"]
    q = np.rint(rep).astype(np.int64)  # banker's? np.rint is half-to-even
    # spec wants half-away-from-zero for WAV export
    qa = np.where(rep >= 0, np.floor(rep + 0.5), np.ceil(rep - 0.5)).astype(np.int64)
    qa = np.clip(qa, -32768, 32767).astype("<i2")
    wav_out = out_path.replace(".json", "_ref_repaired.wav")
    with wave.open(wav_out, "wb") as w:
        w.setnchannels(2); w.setsampwidth(2); w.setframerate(48000)
        w.writeframes(qa.tobytes())
    print("wrote", out_path, "and", wav_out)


if __name__ == "__main__":
    main()
