#!/usr/bin/env python3
"""独立实现（itertools + fractions）对拍 src/core.mjs 的 CLI 结果。
用法：python3 tests/crosscheck.py
"""
import itertools
import json
import random
import subprocess
import sys
import tempfile
from fractions import Fraction
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def brute(record):
    """返回 (每分命中数的方案数, 总方案数, 实得分) 的 Fraction 分布。"""
    dist = {0: 1}
    observed = 0
    for batch in record["batches"]:
        trials = batch["trials"]
        fixed_idx = [i for i, t in enumerate(trials) if t.get("fixed")]
        free_idx = [i for i, t in enumerate(trials) if not t.get("fixed")]
        fixed_a = sum(1 for i in fixed_idx if trials[i]["truth"] == "A")
        k = batch["aCount"] - fixed_a
        assert 0 <= k <= len(free_idx)
        local = [0] * (len(trials) + 1)
        for a_set in itertools.combinations(free_idx, k):
            truth = {i: trials[i]["truth"] for i in fixed_idx}
            for i in free_idx:
                truth[i] = "A" if i in a_set else "B"
            hits = sum(
                1
                for i, t in enumerate(trials)
                if t.get("scored", True) and t["guess"] is not None and t["guess"] == truth[i]
            )
            local[hits] += 1
        # 卷积
        top = max(j for j, b in enumerate(local) if b)
        new = [0] * (max(dist) + top + 1)
        for i, a in dist.items():
            for j, b in enumerate(local):
                if b:
                    new[i + j] += a * b
        dist = {i: v for i, v in enumerate(new) if v}
        observed += sum(
            1
            for i, t in enumerate(trials)
            if t.get("scored", True) and t["guess"] is not None and t["guess"] == t["truth"]
        )
    total = sum(dist.values())
    return dist, total, observed


def run_cli(record):
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
        json.dump(record, f, ensure_ascii=False)
        path = f.name
    out = subprocess.run(
        [sys.executable, "-I", str(ROOT / "tests" / "cli.mjs")] if False else ["node", str(ROOT / "tests" / "cli.mjs"), path, "--csv"],
        capture_output=True, text=True, check=False,
    )
    Path(path).unlink()
    if out.returncode != 0:
        return None, out.stderr
    rows = {}
    for line in out.stdout.strip().splitlines()[1:]:
        s, p, ge = line.split(",")
        rows[int(s)] = (Fraction(p), Fraction(ge))
    return rows, None


def main():
    rng = random.Random(20261208)
    cases = 0
    for _ in range(120):
        batches = []
        for b in range(rng.randint(1, 3)):
            n = rng.randint(1, 9)
            trials = [
                {"truth": rng.choice(["A", "B"]), "guess": rng.choice(["A", "B", None]),
                 "fixed": rng.random() < 0.3}
                for _ in range(n)
            ]
            a_count = sum(1 for t in trials if t["truth"] == "A")
            # scored flag mirrors the UI: everything scored by default
            batches.append({"id": f"c{_}_{b}", "aCount": a_count, "trials": trials})
        record = {"batches": batches}
        dist, total, observed = brute(record)
        rows, err = run_cli(record)
        assert rows is not None, err
        ok = True
        for s, frac, ge in [(s, Fraction(v, total), None) for s, v in sorted(dist.items())]:
            if rows.get(s, (None, None))[0] != frac:
                print("mismatch score", s, frac, rows.get(s))
                ok = False
        ge_expect = Fraction(sum(v for s, v in dist.items() if s >= observed), total)
        if next(iter(rows.values()))[1] != ge_expect:
            print("mismatch ge", ge_expect, rows)
            ok = False
        if ok:
            cases += 1
        else:
            print("FAILED record:", json.dumps(record, ensure_ascii=False)[:300])
            break
    print(f"{cases} cases cross-checked against itertools/fractions")
    assert cases == 120


if __name__ == "__main__":
    main()
