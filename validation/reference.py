#!/usr/bin/env python3
"""Reference implementation of the phase-consistency reconstruction (oracle).

Follows guide.txt exactly:
  fixed 48 kHz; n in {256,512,1024}; hop H = n/4
  frame t start s_t = t*H + H - n; frames with s_t < length kept; outside = 0
  window w[i] = sqrt((1-cos(2*pi*i/n))/2)  (sine / sqrt-Hann window)
  forward DFT: negative exponent, unnormalised; inverse: divide by n
  weighted OLA, divide by per-sample sum of squared windows -> fixed `length` stereo
  magnitudes laid out [frame][channel][non-neg bin 0..n/2]
  anchors [t,ch,k,q], pairs [t,k,q], q in 0..3 => i**q
  anchor fixes unit phase; pair: phase_R = phase_L * D (D = i**q)
  DC/Nyquist real phase only; negatives by conjugate
  projection rules per guide; |.| < 1e-12 -> +1
  zero magnitude: may carry prescribed unit phase, coefficient itself 0
  duplicate anchors / pairs illegal
  start from all-positive real magnitudes; each iteration:
    project constraints -> inverse DFT -> OLA time domain -> re-window + forward DFT
  residual = sum |reanalysed - projected|^2 over half spectrum (all frames, both ch)
  PCM: *32768, half away from zero, clamp to int16
Run with -I (isolated) when reading untrusted case files.
"""
import json
import math
import sys

I = 1j
SAMPLE_RATE = 48000
UNIT_EPS = 1e-12


class CaseError(ValueError):
    """Illegal constraint / data conflict, with frame and bin located."""


def window(n):
    return [math.sqrt((1.0 - math.cos(2.0 * math.pi * i / n)) / 2.0)
            for i in range(n)]


def dft_direct(x):
    """Reference O(n^2) DFT, negative exponent, unnormalised."""
    n = len(x)
    return [sum(x[j] * math.e ** (-2j * math.pi * k * j / n) for j in range(n))
            for k in range(n)]


def idft_direct(X):
    n = len(X)
    return [sum(X[k] * math.e ** (2j * math.pi * k * j / n) for k in range(n)) / n
            for j in range(n)]


# ---------------------------------------------------------------- FFT (Cooley-Tukey)
def fft(a, inverse=False):
    """In-place iterative radix-2 FFT on a list of complex; returns same list."""
    n = len(a)
    j = 0
    for i in range(1, n):
        bit = n >> 1
        while j & bit:
            j ^= bit
            bit >>= 1
        j ^= bit
        if i < j:
            a[i], a[j] = a[j], a[i]
    length = 2
    sign = 1.0 if inverse else -1.0
    while length <= n:
        half = length >> 1
        ang = sign * 2.0 * math.pi / length
        wlen = math.cos(ang) + 1j * math.sin(ang)
        for i in range(0, n, length):
            w = 1.0 + 0.0j
            for k in range(i, i + half):
                u = a[k]
                v = a[k + half] * w
                a[k] = u + v
                a[k + half] = u - v
                w *= wlen
        length <<= 1
    if inverse:
        for i in range(n):
            a[i] /= n
    return a


# ---------------------------------------------------------------- helpers
def unitize(z):
    """Unit phase of z; magnitude below 1e-12 -> +1."""
    mag = abs(z)
    if mag < UNIT_EPS:
        return 1.0 + 0.0j
    return z / mag


def unitize_real(z):
    """Unit phase restricted to real (DC/Nyquist): +/-1; tiny -> +1."""
    if abs(z) < UNIT_EPS:
        return 1.0
    return 1.0 if z.real >= 0.0 else -1.0


def frame_starts(length, n):
    h = n // 4
    starts = []
    t = 0
    while True:
        s = t * h + h - n
        if s >= length:
            break
        starts.append(s)
        t += 1
    return starts


def validate(case):
    """Structural validation; raises CaseError with [frame, bin] location."""
    n = case["n"]
    if n not in (256, 512, 1024):
        raise CaseError(f"unsupported n={n}")
    h = n // 4
    half = n // 2
    length = case["length"]
    if length <= 0:
        raise CaseError("length must be positive")
    mags = case["magnitudes"]
    t_count = len(frame_starts(length, n))
    if len(mags) > 2400:
        raise CaseError(f"frame count {len(mags)} exceeds 2400")
    if len(mags) != t_count:
        raise CaseError(
            f"frame count {len(mags)} != framing rule {t_count} for length={length}, n={n}")
    for t, frame in enumerate(mags):
        if len(frame) != 2:
            raise CaseError(f"frame {t}: expected 2 channels")
        for ch, spec in enumerate(frame):
            if len(spec) != half + 1:
                raise CaseError(f"frame {t} ch {ch}: {len(spec)} bins != {half + 1}")
            for k, v in enumerate(spec):
                if not isinstance(v, (int, float)) or math.isnan(v) or math.isinf(v):
                    raise CaseError(f"frame {t} ch {ch} bin {k}: non-numeric magnitude")
                if v < 0.0:
                    raise CaseError(f"frame {t} ch {ch} bin {k}: negative magnitude")

    anchors = case.get("anchors", [])
    pairs = case.get("pairs", [])
    seen_a = set()
    for a in anchors:
        t, ch, k, q = a
        key = (t, ch, k)
        if key in seen_a:
            raise CaseError(f"duplicate anchor at frame {t} ch {ch} bin {k}")
        seen_a.add(key)
        if not (0 <= t < t_count):
            raise CaseError(f"anchor frame {t} out of range")
        if ch not in (0, 1):
            raise CaseError(f"anchor at frame {t} bin {k}: bad channel {ch}")
        if not (0 <= k <= half):
            raise CaseError(f"anchor frame {t} ch {ch}: bin {k} out of range")
        if q not in (0, 1, 2, 3):
            raise CaseError(f"anchor frame {t} ch {ch} bin {k}: bad q {q}")
        if k in (0, half) and q % 2 == 1:
            raise CaseError(
                f"anchor frame {t} ch {ch} bin {k}: DC/Nyquist requires real phase (even q)")

    seen_p = set()
    for p in pairs:
        t, k, q = p
        key = (t, k)
        if key in seen_p:
            raise CaseError(f"duplicate pair at frame {t} bin {k}")
        seen_p.add(key)
        if not (0 <= t < t_count):
            raise CaseError(f"pair frame {t} out of range")
        if not (0 <= k <= half):
            raise CaseError(f"pair frame {t}: bin {k} out of range")
        if q not in (0, 1, 2, 3):
            raise CaseError(f"pair frame {t} bin {k}: bad q {q}")
        if k in (0, half) and q % 2 == 1:
            raise CaseError(
                f"pair frame {t} bin {k}: DC/Nyquist requires real D (even q)")

    # double-anchor vs pair consistency, located at [frame, bin]
    anchor_idx = {}
    for (t, ch, k, q) in anchors:
        anchor_idx[(t, ch, k)] = q
    for (t, k, q) in pairs:
        dl = anchor_idx.get((t, 0, k))
        dr = anchor_idx.get((t, 1, k))
        if dl is not None and dr is not None:
            if (dr - dl) % 4 != q:
                raise CaseError(
                    f"conflict at frame {t} bin {k}: double anchors "
                    f"qL={dl}, qR={dr} disagree with pair q={q}")


# ---------------------------------------------------------------- projection
def project(case, z):
    """One combined projection pass over the current half-spectrum z.

    z: nested list [frame][ch] of complex lists length n/2+1.
    Returns projected half spectrum p (same shape) and conflict list.
    Anchors and pairs are applied together in the same pass (never sequentially).
    """
    n = case["n"]
    half = n // 2
    mags = case["magnitudes"]
    anchors = case.get("anchors", [])
    pairs = case.get("pairs", [])
    t_count = len(mags)

    anchor_idx = {}
    for (t, ch, k, q) in anchors:
        anchor_idx[(t, ch, k)] = q
    pair_idx = {}
    for (t, k, q) in pairs:
        pair_idx[(t, k)] = q

    p = [[[0.0j] * (half + 1) for _ in range(2)] for _ in range(t_count)]
    conflicts = []
    for t in range(t_count):
        for k in range(half + 1):
            mag_l = mags[t][0][k]
            mag_r = mags[t][1][k]
            real_only = (k == 0 or k == half)
            qp = pair_idx.get((t, k))
            ql = anchor_idx.get((t, 0, k))
            qr = anchor_idx.get((t, 1, k))
            coupled = qp is not None

            if coupled:
                d = I ** qp
                if ql is not None and qr is not None:
                    # structural validation already proved agreement
                    phi_l = I ** ql
                    phi_r = I ** qr
                elif ql is not None:
                    phi_l = I ** ql
                    phi_r = phi_l * d
                elif qr is not None:
                    phi_r = I ** qr
                    phi_l = phi_r * d.conjugate()
                else:
                    zl = z[t][0][k]
                    zr = z[t][1][k]
                    combined = mag_l * zl + mag_r * d.conjugate() * zr
                    phi_l = unitize(combined)
                    phi_r = phi_l * d
                if real_only:
                    # numerical guard: prescribed phase must already be real
                    if abs(phi_l.imag) > 1e-10 or abs(phi_r.imag) > 1e-10:
                        conflicts.append(
                            {"frame": t, "bin": k,
                             "reason": "non-real phase at DC/Nyquist coupled bin"})
                        phi_l = unitize_real(phi_l) + 0j
                        phi_r = unitize_real(phi_r) + 0j
                # zero magnitude keeps the prescribed phase but coefficient is 0
                p[t][0][k] = mag_l * phi_l
                p[t][1][k] = mag_r * phi_r
            else:
                for ch, q_anc, mag, zz in (
                        (0, ql, mag_l, z[t][0][k]),
                        (1, qr, mag_r, z[t][1][k])):
                    if q_anc is not None:
                        phi = I ** q_anc
                        if real_only:
                            phi = unitize_real(phi.real) + 0j
                    elif real_only:
                        phi = unitize_real(zz) + 0j
                    else:
                        phi = unitize(zz)
                    p[t][ch][k] = mag * phi
    return p, conflicts


def half_to_full(half_spec, n):
    """Conjugate completion of a half spectrum; DC/Nyquist passed through."""
    full = [0.0j] * n
    half = n // 2
    for k in range(half + 1):
        full[k] = half_spec[k]
    for k in range(1, half):
        full[n - k] = half_spec[k].conjugate()
    return full


def full_to_half(full):
    return full[: len(full) // 2 + 1]


# ---------------------------------------------------------------- iteration
def reconstruct(case, iterations=None, record_history=False):
    """Full reconstruction. Returns dict with time-domain stereo, residuals, etc."""
    validate(case)
    n = case["n"]
    h = n // 4
    length = case["length"]
    half = n // 2
    t_count = len(case["magnitudes"])
    if iterations is None:
        iterations = case.get("iterations", 16)
    if not (1 <= iterations <= 32):
        raise CaseError(f"iterations {iterations} outside 1..32")

    w = window(n)
    starts = frame_starts(length, n)
    assert len(starts) == t_count

    # per-sample squared-window sum for OLA normalisation
    wsq_sum = [0.0] * length
    for s in starts:
        for i in range(n):
            idx = s + i
            if 0 <= idx < length:
                wsq_sum[idx] += w[i] * w[i]
    for idx, v in enumerate(wsq_sum):
        if v <= 0.0:
            raise CaseError(f"sample {idx} covered by no window")

    # start: all-positive real magnitudes
    z = [[[complex(case["magnitudes"][t][ch][k], 0.0)
           for k in range(half + 1)] for ch in range(2)]
         for t in range(t_count)]

    residuals = []
    history = [] if record_history else None
    last_p = None
    y = None
    for _ in range(iterations):
        p, conflicts = project(case, z)
        residual = 0.0
        # time domain via inverse DFT + weighted OLA
        y = [[0.0] * length for _ in range(2)]
        re_half = [[[0.0j] * (half + 1) for _ in range(2)]
                   for _ in range(t_count)]
        for t in range(t_count):
            s = starts[t]
            for ch in range(2):
                full = half_to_full(p[t][ch], n)
                frame = fft(full, inverse=True)
                for i in range(n):
                    idx = s + i
                    if 0 <= idx < length:
                        y[ch][idx] += w[i] * frame[i].real
                # re-analysis: window the (zero-padded) frame and forward DFT
                buf = [0.0j] * n
                for i in range(n):
                    idx = s + i
                    if 0 <= idx < length:
                        buf[i] = w[i] * y[ch][idx]
                spec = fft(buf, inverse=False)
                re_half[t][ch] = full_to_half(spec)
                for k in range(half + 1):
                    d = re_half[t][ch][k] - p[t][ch][k]
                    residual += d.real * d.real + d.imag * d.imag
        for ch in range(2):
            for idx in range(length):
                y[ch][idx] /= wsq_sum[idx]
        residuals.append(residual)
        if record_history:
            history.append({
                "projected": [[list(p[t][ch]) for ch in range(2)]
                              for t in range(t_count)],
                "reanalysed": [[list(re_half[t][ch]) for ch in range(2)]
                               for t in range(t_count)],
            })
        z = re_half
        last_p = p

    return {
        "length": length,
        "n": n,
        "hop": h,
        "frames": t_count,
        "iterations": iterations,
        "starts": starts,
        "window": w,
        "wsq_sum": wsq_sum,
        "time": y,
        "residuals": residuals,
        "projected": last_p,
        "history": history,
    }


def pcm16(y):
    """*32768, half away from zero, clamp to signed 16-bit."""
    out = []
    for v in y:
        x = v * 32768.0
        r = math.copysign(math.floor(abs(x) + 0.5), x) if x != 0.0 else 0
        if r > 32767:
            r = 32767
        elif r < -32768:
            r = -32768
        out.append(int(r))
    return out


def main():
    if len(sys.argv) < 2:
        print("usage: python -I reference.py case.json [iterations] [out_prefix]")
        sys.exit(2)
    with open(sys.argv[1], "rb") as f:
        case = json.loads(f.read())
    iters = int(sys.argv[2]) if len(sys.argv) > 2 else case.get("iterations", 16)
    result = reconstruct(case, iters)
    print("frames", result["frames"], "residuals",
          ["%.6g" % r for r in result["residuals"]])
    y_l, y_r = result["time"]
    print("time L first 8:", ["%.9f" % v for v in y_l[:8]])
    print("time R first 8:", ["%.9f" % v for v in y_r[:8]])
    pcm = pcm16(y_l[:4] + y_r[:4])
    print("pcm interleave first 8:", pcm)
    if len(sys.argv) > 3:
        prefix = sys.argv[3]
        with open(prefix + ".f64.bin", "wb") as f:
            import struct
            for i in range(result["length"]):
                f.write(struct.pack("<dd", y_l[i], y_r[i]))
        with open(prefix + ".residual.json", "w") as f:
            json.dump({"residuals": result["residuals"],
                       "iterations": iters,
                       "length": result["length"],
                       "n": result["n"]}, f, indent=2)


if __name__ == "__main__":
    main()
