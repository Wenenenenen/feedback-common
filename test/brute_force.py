"""Brute-force reference implementation, settling every tick.

Used only for differential testing of the jump engine on small horizons.
Mirrors the documented rules literally, including pausing, phase offsets,
multi-bead production per tick and post-production upgrades.
"""

from __future__ import annotations

from aquarium_engine import Aquarium, InputError, parse_int


def _setting_events(aquarium):
    events = {}
    for i, s in enumerate(aquarium.settings):
        events.setdefault(s["tick"], []).append(s)
    for tick in events:
        events[tick].sort(key=lambda s: (s["_order"], s["field"]))
    return events


def brute_force(document, max_tick=None):
    aquarium = Aquarium(document)
    # Recover file order of settings per tick.
    raw_settings = document.get("settings", [])
    by_tick = {}
    for order, raw in enumerate(raw_settings):
        tick = parse_int(raw.get("tick"), "tick")
        pool_id = raw["pool"]
        if "on" in raw:
            by_tick.setdefault(tick, []).append((order, pool_id, "on", raw["on"]))
        if "phase" in raw:
            by_tick.setdefault(tick, []).append(
                (order, pool_id, "phase", parse_int(raw["phase"], "phase"))
            )
    for tick in by_tick:
        by_tick[tick].sort(key=lambda e: e[0])

    horizon = aquarium.horizon if max_tick is None else min(aquarium.horizon, max_tick)
    pools = aquarium.pools
    state = {
        p.id: {
            "beads": 0,
            "rem": 0,
            "mult": 1,
            "enabled": p.enabled0,
            "phase": p.phase0,
            "upg": 0,
        }
        for p in pools
    }
    by_id = {p.id: p for p in pools}
    total = 0

    snapshots = {0: _snapshot(pools, state, 0, total)}
    first = {}
    targets = [v for k, v in aquarium.queries if k == "firstTotal"]
    for target in targets:
        if target <= 0:
            first[target] = 0
    pending = [t for t in sorted(set(targets)) if t > 0]

    def record(settled):
        if not pending:
            return
        while pending and total >= pending[0]:
            first[pending.pop(0)] = settled

    record(0)
    for t in range(horizon):
        for _order, pool_id, field, value in by_tick.get(t, []):
            st = state[pool_id]
            if field == "on":
                st["enabled"] = value
            else:
                st["phase"] = value
        for p in pools:
            st = state[p.id]
            if not st["enabled"]:
                continue
            base = p.period[(t + st["phase"]) % p.period_len]
            total_prog = st["rem"] + base * st["mult"]
            new_beads, st["rem"] = divmod(total_prog, p.unit)
            st["beads"] += new_beads
            total += new_beads
            while st["upg"] < len(p.upgrades) and st["beads"] >= p.upgrades[st["upg"]][0]:
                st["mult"] = p.upgrades[st["upg"]][1]
                st["upg"] += 1
        settled = t + 1
        snapshots[settled] = _snapshot(pools, state, settled, total)
        record(settled)

    for target in pending:
        first[target] = None

    results = []
    for kind, value in aquarium.queries:
        if kind == "at":
            results.append(snapshots[value])
        else:
            results.append(
                {
                    "type": "firstTotal",
                    "target": value,
                    "tick": first[value],
                    "reached": first[value] is not None,
                }
            )
    schedule = {}
    for p in pools:
        schedule[p.id] = []
    return results, schedule


def _snapshot(pools, state, tick, total):
    pool_list = []
    for p in pools:
        st = state[p.id]
        pool_list.append(
            {
                "id": p.id,
                "beads": st["beads"],
                "remainder": st["rem"],
                "multiplier": st["mult"],
                "enabled": st["enabled"],
                "phase": st["phase"],
                "upgradesApplied": st["upg"],
            }
        )
    return {"type": "at", "tick": tick, "totalBeads": total, "pools": pool_list}
