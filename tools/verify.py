#!/usr/bin/env python3
"""Independent exact-rational oracle for samples/diffuse-coating-cases.json.

Implements the contract embedded in the package's `spec` lines:
  * codes / 255; layer update F = Rf + T^2 B / (1 - Rb B), bottom-up;
  * flipped layer swaps Rf/Rb; T == 0 returns the incident-face reflectance;
  * null stack is the independent black reference (F = 0); [] is bare substrate;
  * difference reading: q - 1/2 <= 255*(Fa - Fb) < q + 1/2;
  * intersect readings in file order per band; keep all contiguous grade
    segments (closed integer ranges); report first reading that empties a band;
  * proof codes quantize the preview stack's absolute reflectance with the
    same half-open rule: code c iff c - 1/2 <= 255 F < c + 1/2.

Prints the export JSON and writes tools/sample-export.json.
Run: python3 -I tools/verify.py
"""
import json
from fractions import Fraction
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CASE_PATH = ROOT / "samples" / "diffuse-coating-cases.json"
OUT_PATH = ROOT / "tools" / "sample-export.json"


def stack_reflectance(case, stack, band_i, substrate_code):
    """Exact reflectance (Fraction in [0,1]) of a stack at one band."""
    if stack is None:
        return Fraction(0)  # independent black reference
    b = Fraction(substrate_code, 255)  # below-stack combined reflectance
    for name, flipped in reversed(stack):  # listed incident->substrate; compose bottom-up
        rf_code, rb_code, t_code = case["layers"][name][band_i]
        rf = Fraction(rb_code if flipped else rf_code, 255)
        rb = Fraction(rf_code if flipped else rb_code, 255)
        t = Fraction(t_code, 255)
        if t == 0:
            f = rf  # opaque layer: incident-facing face only
        else:
            f = rf + t * t * b / (1 - rb * b)
        b = f
    return b


def quantize_code(x: Fraction) -> int:
    """Floor(x + 1/2): half-open bins [c-1/2, c+1/2) with ties to +inf."""
    return (x + Fraction(1, 2)).__floor__()


def grade_segments(grades):
    """Compress a sorted iterable of ints into closed contiguous [lo, hi] pairs."""
    grades = sorted(grades)
    if not grades:
        return []
    segs = []
    lo = hi = grades[0]
    for g in grades[1:]:
        if g == hi + 1:
            hi = g
        else:
            segs.append([lo, hi])
            lo = hi = g
    segs.append([lo, hi])
    return segs


def solve(case):
    bands = case["bands"]
    readings = case["readings"]
    preview = case.get("preview")
    export_bands = []

    for bi, band in enumerate(bands):
        feasible = set(range(256))
        first_conflict = None
        for ri, reading in enumerate(readings, start=1):
            q = reading["q"][bi]
            if q is None:
                continue  # no observation for this band
            survivors = set()
            qlo = Fraction(q) - Fraction(1, 2)
            qhi = Fraction(q) + Fraction(1, 2)
            for s in range(256):
                fa = stack_reflectance(case, reading["a"], bi, s)
                fb = stack_reflectance(case, reading["b"], bi, s)
                x = 255 * (fa - fb)
                if qlo <= x < qhi:
                    survivors.add(s)
            if not survivors and feasible:
                first_conflict = ri
            feasible &= survivors
            if not feasible:
                break  # firstConflict already recorded; nothing more to intersect

        ranges = grade_segments(feasible)
        if ranges and preview is not None:
            codes = [quantize_code(255 * stack_reflectance(case, preview, bi, s))
                     for s in feasible]
            pmin, pmax = min(codes), max(codes)
        else:
            pmin = pmax = None

        export_bands.append({
            "band": band,
            "ranges": ranges,
            "firstConflict": first_conflict if not feasible else None,
            "min": pmin,
            "max": pmax,
        })

    return {"bands": export_bands}


def main():
    case = json.loads(CASE_PATH.read_text(encoding="utf-8"))
    result = solve(case)
    OUT_PATH.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n",
                        encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))

    # Extra diagnostic: show the real difference curve and proof codes at extremes.
    for bi, band in enumerate(case["bands"]):
        print(f"\n== {band} ==")
        for ri, r in enumerate(case["readings"], start=1):
            q = r["q"][bi]
            print(f" reading {ri}: q={q} bin=[{q - 0.5}, {q + 0.5})")
            vals = []
            for s in (0, 64, 128, 192, 255):
                d = 255 * (stack_reflectance(case, r["a"], bi, s)
                           - stack_reflectance(case, r["b"], bi, s))
                vals.append(f"s={s}:255d={float(d):.6f}")
            print("   " + "  ".join(vals))
        if case.get("preview"):
            for s in (0, 128, 255):
                f = stack_reflectance(case, case["preview"], bi, s)
                print(f" preview s={s}: F={float(f):.6f} 255F={float(255*f):.6f} "
                      f"code={quantize_code(255*f)}")


if __name__ == "__main__":
    main()
