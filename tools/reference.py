#!/usr/bin/env python3
"""Independent reference implementation of the light-reuse convention.

This is the oracle used to differential-test app/engine.js. It is written
straight from samples/.../format.md with arbitrary-precision integers.

Usage:
    python3 -I tools/reference.py <scene.json> <out.json>
The output JSON contains, per frame, the export-shaped pixels plus the
consumed random words (r1/r2) for cross-checking the JS engine.
"""
import json
import sys

MOD = 1 << 32
MASK = MOD - 1
LCG_A = 1664525
LCG_C = 1013904223
CAP_GAIN = 4096


def lcg_step(r):
    """One fixed-slot random word: advance LCG, return the NEW state."""
    return (LCG_A * r + LCG_C) & MASK


def apply_slot(rec, light, n, w, r):
    """Add one candidate slot to a stage record.

    Weight and count are accumulated first; the reservoir replacement test
    then uses the *post-add* weight with exact integer arithmetic.
    w == 0 keeps the original light (the strict inequality cannot fire).
    """
    rec["weight"] += w
    rec["count"] += n
    if w != 0 and r * rec["weight"] < w * MOD:
        rec["light"] = light


def finalize(rec, px):
    """Compute the stage gain from the finished record and this pixel."""
    if rec["light"] is None:
        rec["gain"] = 0
        return rec
    p = px["score"][rec["light"]]
    denom = rec["count"] * p
    if denom > 0:
        rec["gain"] = min(CAP_GAIN, rec["weight"] // denom)
    else:
        # Unreachable for well-formed cases: a selected light always won a
        # slot whose w included a positive score for that light.
        rec["gain"] = 0
    return rec


def empty_rec():
    return {"light": None, "weight": 0, "count": 0, "gain": 0}


def run(scene):
    width = scene["width"]
    height = scene["height"]
    npx = width * height
    rng = scene["seed"] & MASK

    all_frames = []
    prev_spatial = None   # previous frame phase-2 records
    prev_pixels = None    # previous frame input pixels (for surface)

    for f, frame_pixels in enumerate(scene["frames"]):
        assert len(frame_pixels) == npx, f"frame {f} pixel count mismatch"

        # ---- Phase 1: all pixels, input order, 3 slots per pixel ----
        temporal = []
        r1_all = []
        for i, px in enumerate(frame_pixels):
            rec = empty_rec()
            rs = []

            # slot 1: first local light, n=1, w = score*256
            rng = lcg_step(rng); rs.append(rng)
            l0 = px["local"][0]
            apply_slot(rec, l0, 1, px["score"][l0] * 256, rng)

            # slot 2: second local light (ordered, repeatable)
            rng = lcg_step(rng); rs.append(rng)
            l1 = px["local"][1]
            apply_slot(rec, l1, 1, px["score"][l1] * 256, rng)

            # slot 3: prev-frame corresponding pixel's phase-2 record
            rng = lcg_step(rng); rs.append(rng)
            if f > 0 and px["prev"] >= 0:
                src_idx = px["prev"]
                src_rec = prev_spatial[src_idx]
                src_px = prev_pixels[src_idx]
                if (src_rec["light"] is not None
                        and src_px["surface"] == px["surface"]):
                    n = min(8, src_rec["count"])
                    w = n * src_rec["gain"] * px["score"][src_rec["light"]]
                    apply_slot(rec, src_rec["light"], n, w, rng)
                # no source / surface differ / null light: zero contribution,
                # but the random word above was still consumed.

            finalize(rec, px)
            temporal.append(rec)
            r1_all.append(rs)

        # ---- Phase 2: all pixels, input order, 4 neighbor slots ----
        spatial = []
        r2_all = []
        for i, px in enumerate(frame_pixels):
            x = i % width
            y = i // width
            # Fixed slot order: left, right, up, down. Out-of-bounds slots
            # still consume a random word and contribute nothing.
            dirs = (
                i - 1 if x > 0 else None,          # left
                i + 1 if x < width - 1 else None,  # right
                i - width if y > 0 else None,      # up
                i + width if y < height - 1 else None,  # down
            )

            # Starts from this pixel's whole phase-1 record; no own slot.
            rec = {
                "light": temporal[i]["light"],
                "weight": temporal[i]["weight"],
                "count": temporal[i]["count"],
                "gain": 0,
            }
            rs = []
            for ni in dirs:
                rng = lcg_step(rng)
                rs.append(rng)
                if ni is None:
                    continue
                src = temporal[ni]
                if (src["light"] is not None
                        and frame_pixels[ni]["surface"] == px["surface"]):
                    n = min(8, src["count"])
                    w = n * src["gain"] * px["score"][src["light"]]
                    apply_slot(rec, src["light"], n, w, rng)

            finalize(rec, px)
            spatial.append(rec)
            r2_all.append(rs)

        # ---- Final brightness from the phase-2 record ----
        export_pixels = []
        for i, px in enumerate(frame_pixels):
            sp = spatial[i]
            brightness = 0
            if sp["light"] is not None and ((px["visible"] >> sp["light"]) & 1):
                brightness = 8 * sp["gain"] * px["score"][sp["light"]]
            export_pixels.append({
                "temporal": {
                    "light": temporal[i]["light"],
                    "weight": temporal[i]["weight"],
                    "count": temporal[i]["count"],
                    "gain": temporal[i]["gain"],
                },
                "spatial": {
                    "light": sp["light"],
                    "weight": sp["weight"],
                    "count": sp["count"],
                    "gain": sp["gain"],
                },
                "brightness256": brightness,
            })

        all_frames.append({
            "frame": f,
            "width": width,
            "height": height,
            "pixels": export_pixels,
            "r1": r1_all,
            "r2": r2_all,
        })

        prev_spatial = spatial
        prev_pixels = frame_pixels

    return {"seed": scene["seed"] & MASK, "frames": all_frames}


def main(argv):
    scene_path, out_path = argv[1], argv[2]
    with open(scene_path, "r", encoding="utf-8") as fh:
        scene = json.load(fh)
    result = run(scene)
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump(result, fh, ensure_ascii=False, indent=1)
    total_px = sum(len(f) for f in scene["frames"]) * scene["width"] * scene["height"] // max(1, len(scene["frames"]))
    nframes = len(scene["frames"])
    npx = scene["width"] * scene["height"]
    print(f"reference: {nframes} frames x {npx} px, cumulative {nframes*npx} px -> {out_path}")


if __name__ == "__main__":
    main(sys.argv)
