"""Generate differential cases (input + Python goldens) for the JS engine."""

from __future__ import annotations

import json
import random
import sys

sys.path.insert(0, "/home/wendy/jianzhi/feedback-tasks/aquarium-idle-jump/src")
sys.path.insert(0, "/home/wendy/jianzhi/feedback-tasks/aquarium-idle-jump/test")

import aquarium_engine
import brute_force


def _stringify(obj):
    if isinstance(obj, bool):
        return obj
    if isinstance(obj, int):
        return str(obj)
    if isinstance(obj, list):
        return [_stringify(v) for v in obj]
    if isinstance(obj, dict):
        return {k: _stringify(v) for k, v in obj.items()}
    return obj


def random_document(rng: random.Random) -> dict:
    horizon = rng.choice([0, 1, 2, 3, 5, 7, 10, 15, 20, 30, 50, 80])
    n_pools = rng.randint(1, 5)
    pools = []
    ids = []
    for i in range(n_pools):
        pid = f"p{i}"
        ids.append(pid)
        period_len = rng.randint(1, 6)
        period = [rng.choice([0, 0, 1, 2, 3, 5, 7, 11]) for _ in range(period_len)]
        unit = rng.choice([1, 1, 2, 3, 4, 5, 7, 10, 13])
        n_up = rng.choice([0, 0, 1, 1, 2, 3, 4])
        upgrades = []
        threshold = 0
        for _ in range(n_up):
            threshold += rng.randint(1, 6)
            upgrades.append([threshold, rng.choice([2, 3, 4, 5, 10])])
        pools.append(
            {
                "id": pid,
                "unit": unit,
                "period": period,
                "on": rng.random() < 0.6,
                "phase": rng.choice([0, 0, 1, 2, 3, 7, 13, 100, 10**6]),
                "upgrades": upgrades,
            }
        )
    settings = []
    for _ in range(rng.randint(0, 10)):
        s = {"tick": rng.randint(0, max(0, horizon)), "pool": rng.choice(ids)}
        r = rng.random()
        if r < 0.4:
            s["on"] = rng.random() < 0.5
        elif r < 0.8:
            s["phase"] = rng.choice([0, 1, 2, 3, 5, 100])
        else:
            s["on"] = rng.random() < 0.5
            s["phase"] = rng.choice([0, 1, 2, 3, 5, 100])
        settings.append(s)
    queries = []
    for _ in range(rng.randint(1, 6)):
        if rng.random() < 0.5:
            queries.append({"at": rng.randint(0, horizon)})
        else:
            queries.append({"firstTotal": rng.randint(0, 200)})
    return {
        "horizon": horizon,
        "pools": pools,
        "settings": settings,
        "queries": queries,
    }


def main():
    count = int(sys.argv[1]) if len(sys.argv) > 1 else 500
    out = sys.argv[2] if len(sys.argv) > 2 else "/tmp/js_cases.json"
    rng = random.Random(20261130)
    cases = []
    for _ in range(count):
        doc = random_document(rng)
        jump = aquarium_engine.solve_document(doc)["results"]
        brute, _ = brute_force.brute_force(doc)
        assert jump == brute, json.dumps(doc)
        cases.append(
            {
                "input": json.dumps(doc, ensure_ascii=False),
                "expected": {"results": _stringify(jump)},
            }
        )
    with open(out, "w", encoding="utf-8") as fh:
        json.dump(cases, fh, ensure_ascii=False)
    print(f"wrote {len(cases)} cases to {out}")


if __name__ == "__main__":
    main()
