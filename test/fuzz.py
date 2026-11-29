"""Differential fuzz test: jump engine vs per-tick brute force."""

from __future__ import annotations

import json
import random
import sys

sys.path.insert(0, "/home/wendy/jianzhi/feedback-tasks/aquarium-idle-jump/src")
sys.path.insert(0, "/home/wendy/jianzhi/feedback-tasks/aquarium-idle-jump/test")

import aquarium_engine
import brute_force


def random_document(rng: random.Random) -> dict:
    horizon = rng.choice([0, 1, 2, 5, 10, 20, 30, 40, 60, 3, 7])
    n_pools = rng.randint(1, 4)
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
    n_set = rng.randint(0, 10)
    for _ in range(n_set):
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


def compare(document):
    jump = aquarium_engine.solve_document(document)["results"]
    brute, _ = brute_force.brute_force(document)
    if jump != brute:
        print("MISMATCH")
        print(json.dumps(document, ensure_ascii=False, indent=1))
        print("jump :", json.dumps(jump, ensure_ascii=False))
        print("brute:", json.dumps(brute, ensure_ascii=False))
        return False
    return True


def main():
    rng = random.Random(12345)
    cases = int(sys.argv[1]) if len(sys.argv) > 1 else 2000
    for i in range(cases):
        doc = random_document(rng)
        if not compare(doc):
            print(f"failed at case {i}")
            return 1
    print(f"all {cases} random cases match")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
