"""参考实现：光照候选复用（按 format.md 的整数约定）。

仅用于校验网页实现。用法：
    python3 -I reference_impl.py <scene.json> <out_dir>
对每一帧输出 <out_dir>/frame-<k>.json，格式与网页导出一致。
"""
import json
import sys
import os

MASK32 = (1 << 32) - 1
NUM_LIGHTS = 8
MAX_GAIN = 4096
REUSE_CAP = 8


class Rng:
    def __init__(self, seed):
        self.r = seed & MASK32

    def next(self):
        self.r = (1664525 * self.r + 1013904223) & MASK32
        return self.r


def update(rec, cand_light, w, n, r):
    """蓄水池更新：先加 w/n，再用更新后的 weight 做精确整数比较。"""
    rec["weight"] += w
    rec["count"] += n
    if r * rec["weight"] < w << 32:
        rec["light"] = cand_light


def finish(rec, score):
    """阶段结束，按选中灯的当前像素灯分计算 gain。"""
    light = rec["light"]
    if light is None:
        rec["gain"] = 0
        return
    p = score[light]
    if p == 0:
        rec["gain"] = 0
        return
    rec["gain"] = min(MAX_GAIN, rec["weight"] // (rec["count"] * p))


def reuse_contrib(src_rec, src_surface, cur_surface, cur_score):
    """返回 (light, w, n)；无来源/表面不同/来源灯空 时贡献为零。"""
    if src_rec is None or src_surface != cur_surface or src_rec["light"] is None:
        return None, 0, 0
    n = min(REUSE_CAP, src_rec["count"])
    w = n * src_rec["gain"] * cur_score[src_rec["light"]]
    return src_rec["light"], w, n


def compute_frames(scene):
    width, height = scene["width"], scene["height"]
    rng = Rng(scene["seed"])
    prev_stage2 = None
    prev_pixels = None
    out_frames = []

    for pixels in scene["frames"]:
        assert len(pixels) == width * height
        # ---- 第一阶段（temporal）：两个本地灯 + 上一帧对应像素的第二阶段记录
        stage1 = []
        for i, px in enumerate(pixels):
            rec = {"light": None, "weight": 0, "count": 0}
            for light in px["local"]:
                r = rng.next()
                update(rec, light, px["score"][light] * 256, 1, r)
            r = rng.next()  # prev 槽：缺失也消耗随机字
            src_rec = src_surface = None
            if prev_stage2 is not None and px["prev"] >= 0:
                src_rec = prev_stage2[px["prev"]]
                src_surface = prev_pixels[px["prev"]]["surface"]
            light, w, n = reuse_contrib(src_rec, src_surface, px["surface"], px["score"])
            update(rec, light, w, n, r)
            finish(rec, px["score"])
            stage1.append(rec)

        # ---- 第二阶段（spatial）：以本像素第一阶段为起点，借四邻第一阶段记录
        stage2 = []
        for i, px in enumerate(pixels):
            s1 = stage1[i]
            rec = {"light": s1["light"], "weight": s1["weight"], "count": s1["count"]}
            x, y = i % width, i // width
            for j in (i - 1 if x > 0 else -1,
                      i + 1 if x < width - 1 else -1,
                      i - width if y > 0 else -1,
                      i + width if y < height - 1 else -1):
                r = rng.next()  # 越界槽跳过，但仍消耗随机字
                src_rec = src_surface = None
                if j >= 0:
                    src_rec = stage1[j]
                    src_surface = pixels[j]["surface"]
                light, w, n = reuse_contrib(src_rec, src_surface, px["surface"], px["score"])
                update(rec, light, w, n, r)
            finish(rec, px["score"])
            stage2.append(rec)

        # ---- 最终亮度：遮挡只把亮度置零，不改第二阶段记录
        out = []
        for px, s1, s2 in zip(pixels, stage1, stage2):
            light = s2["light"]
            bright = 0
            if light is not None and (px["visible"] >> light) & 1:
                bright = 8 * s2["gain"] * px["score"][light]
            out.append({
                "temporal": dict(s1),
                "spatial": dict(s2),
                "brightness256": bright,
            })
        out_frames.append(out)
        prev_stage2 = stage2
        prev_pixels = pixels

    return out_frames


def main():
    scene_path, out_dir = sys.argv[1], sys.argv[2]
    with open(scene_path, encoding="utf-8") as f:
        scene = json.load(f)
    os.makedirs(out_dir, exist_ok=True)
    frames = compute_frames(scene)
    for k, pixels in enumerate(frames):
        doc = {
            "frame": k,
            "width": scene["width"],
            "height": scene["height"],
            "pixels": pixels,
        }
        with open(os.path.join(out_dir, f"frame-{k}.json"), "w", encoding="utf-8") as f:
            json.dump(doc, f, ensure_ascii=False)
    print(f"wrote {len(frames)} frame(s) to {out_dir}")


if __name__ == "__main__":
    main()
