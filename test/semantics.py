"""Targeted semantic tests against the brute-force reference."""

from __future__ import annotations

import json
import sys

sys.path.insert(0, "/home/wendy/jianzhi/feedback-tasks/aquarium-idle-jump/src")
sys.path.insert(0, "/home/wendy/jianzhi/feedback-tasks/aquarium-idle-jump/test")

import aquarium_engine
import brute_force


def check(name, document, note=""):
    jump = aquarium_engine.solve_document(document)["results"]
    brute, _ = brute_force.brute_force(document)
    ok = jump == brute
    print(("PASS " if ok else "FAIL ") + name + (f"  ({note})" if note else ""))
    if not ok:
        print("  doc  :", json.dumps(document, ensure_ascii=False))
        print("  jump :", json.dumps(jump, ensure_ascii=False))
        print("  brute:", json.dumps(brute, ensure_ascii=False))
    return ok


def main():
    results = []

    # 1. Multi-bead per tick with remainder carry.
    results.append(
        check(
            "multi-bead per tick + remainder",
            {
                "horizon": 10,
                "pools": [{"id": "a", "unit": 5, "period": [20], "on": True, "phase": 0, "upgrades": []}],
                "queries": [{"at": str(i)} for i in range(11)],
            },
        )
    )

    # 2. Threshold exactly reached counts as crossed, multiplier next tick.
    results.append(
        check(
            "threshold exact hit",
            {
                "horizon": 10,
                "pools": [{"id": "a", "unit": 1, "period": [2], "on": True, "phase": 0, "upgrades": [[4, 10]]}],
                "queries": [{"at": str(i)} for i in range(11)],
            },
            "beads 2,4 -> mult 10 from tick 3",
        )
    )

    # 3. Paused pool banks nothing but cycle keeps running; phase set before resume.
    results.append(
        check(
            "pause then resume honors phase",
            {
                "horizon": 30,
                "pools": [{"id": "a", "unit": 1, "period": [1, 2, 3, 4], "on": False, "phase": 0, "upgrades": []}],
                "settings": [
                    {"tick": 3, "pool": "a", "phase": 2},
                    {"tick": 5, "pool": "a", "on": True},
                    {"tick": 9, "pool": "a", "on": False},
                ],
                "queries": [{"at": str(i)} for i in range(0, 31)],
            },
            "global cycle keeps ticking while paused",
        )
    )

    # 4. Settings applied in file order: later phase overrides earlier on same tick.
    results.append(
        check(
            "settings file order",
            {
                "horizon": 12,
                "pools": [{"id": "a", "unit": 1, "period": [1, 0, 0, 0], "on": True, "phase": 0, "upgrades": []}],
                "settings": [
                    {"tick": 2, "pool": "a", "phase": 1},
                    {"tick": 2, "pool": "a", "phase": 3},
                ],
                "queries": [{"at": str(i)} for i in range(13)],
            },
        )
    )

    # 5. Zero-mean period never crosses; reverse lookup returns None.
    results.append(
        check(
            "all-zero period never upgrades",
            {
                "horizon": 50,
                "pools": [{"id": "a", "unit": 1, "period": [0, 0, 0], "on": True, "phase": 0, "upgrades": [[1, 5]]}],
                "queries": [{"at": "50"}, {"firstTotal": "1"}],
            },
        )
    )

    # 6. Several thresholds crossed on one tick.
    results.append(
        check(
            "multiple thresholds one tick",
            {
                "horizon": 5,
                "pools": [{"id": "a", "unit": 1, "period": [100], "on": True, "phase": 0,
                           "upgrades": [[1, 2], [2, 3], [3, 4], [50, 9]]}],
                "queries": [{"at": str(i)} for i in range(6)],
            },
            "all four crossed after tick 0 production",
        )
    )

    # 7. Reverse lookup target 0 and target 1 before any production.
    results.append(
        check(
            "firstTotal edge targets",
            {
                "horizon": 5,
                "pools": [{"id": "a", "unit": 2, "period": [3], "on": True, "phase": 0, "upgrades": []}],
                "queries": [{"firstTotal": "0"}, {"firstTotal": "1"}, {"firstTotal": "2"}, {"firstTotal": "99"}],
            },
        )
    )

    # 8. Large phase offset wraps correctly.
    results.append(
        check(
            "huge phase wraps",
            {
                "horizon": 20,
                "pools": [{"id": "a", "unit": 1, "period": [0, 0, 5, 0, 0, 0, 9], "on": True,
                           "phase": 10**12 + 3, "upgrades": []}],
                "queries": [{"at": str(i)} for i in range(21)],
            },
        )
    )

    # 9. Tick 0 settings must not appear in the tick-0 snapshot but must drive
    # production of tick 0.
    results.append(
        check(
            "tick-0 setting snapshot vs production",
            {
                "horizon": 4,
                "pools": [{"id": "a", "unit": 1, "period": [1, 7], "on": False, "phase": 0, "upgrades": []}],
                "settings": [{"tick": 0, "pool": "a", "on": True}],
                "queries": [{"at": "0"}, {"at": "1"}],
            },
            "snapshot T=0 shows paused; T=1 shows 1 bead",
        )
    )

    # 10. Strings for all big integers + upgrades with string multipliers.
    results.append(
        check(
            "decimal-string inputs",
            {
                "horizon": "30",
                "pools": [{"id": "a", "unit": "3", "period": ["1000000000000", "0"], "on": True,
                           "phase": "0", "upgrades": [["999999999999", "7"]]}],
                "settings": [{"tick": "5", "pool": "a", "phase": "1"}],
                "queries": [{"at": "29"}, {"firstTotal": "1000000000000"}],
            },
        )
    )

    # 11. Two pools, interleaved settings on the same ticks, file order across pools.
    results.append(
        check(
            "interleaved pools and settings",
            {
                "horizon": 25,
                "pools": [
                    {"id": "x", "unit": 2, "period": [1, 4, 0], "on": True, "phase": 0, "upgrades": [[3, 2], [9, 4]]},
                    {"id": "y", "unit": 3, "period": [2, 0, 5, 1], "on": False, "phase": 1, "upgrades": [[2, 3]]},
                ],
                "settings": [
                    {"tick": 4, "pool": "y", "on": True},
                    {"tick": 4, "pool": "x", "phase": 2},
                    {"tick": 7, "pool": "y", "phase": 3},
                    {"tick": 7, "pool": "y", "on": False},
                    {"tick": 11, "pool": "x", "on": False},
                    {"tick": 13, "pool": "x", "on": True},
                ],
                "queries": [{"at": str(i)} for i in range(0, 26, 1)] + [{"firstTotal": "40"}],
            },
        )
    )

    print()
    print(f"{sum(results)}/{len(results)} passed")
    return 0 if all(results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
