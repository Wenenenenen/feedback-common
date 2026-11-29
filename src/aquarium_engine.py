"""Exact jump engine for the aquarium idle offline-gain preview.

The rules implemented here follow samples/aquarium-idle.json:

* Ticks are numbered from 0.  A query at tick T settles only ticks ``[0, T)``.
* Every pool starts with 0 beads, 0 remainder (progress) and multiplier 1.
* A pool's ``phase`` is an offset; the supplied period is indexed by
  ``(t + phase) % len(period)`` (non-negative).
* At the start of each tick, settings are applied in file order.  Paused pools
  do not accumulate, but the global cycle keeps running.
* An enabled pool adds ``base[t] * multiplier`` to its progress.  Every full
  ``unit`` of progress mints one bead and the remainder is kept; one tick can
  mint several beads.
* After production, every threshold newly reached on the accumulated bead
  count raises the multiplier.  The new multiplier applies from the next tick.
* All values are exact integers; decimal strings are accepted.
* Reverse lookup (``firstTotal``) is searched only in ``[0, horizon]``.

Rather than settling every tick, each pool's timeline is split into segments
of constant (enabled, phase, multiplier).  Within a segment production is
periodic, so any span costs O(period length) and threshold crossings are found
directly.  A horizon of 10**12 therefore costs the same as a horizon of 10.
"""

from __future__ import annotations

import json
import sys
from bisect import bisect_right

MAX_POOLS = 64
MAX_PERIOD_LEN = 64
MAX_UPGRADES = 1024
MAX_SETTINGS = 2048
MAX_QUERIES = 512
INF = None  # sentinel handled explicitly


class InputError(ValueError):
    """The input document violates the documented constraints."""


# ---------------------------------------------------------------------------
# Parsing helpers
# ---------------------------------------------------------------------------
def parse_int(value, field: str) -> int:
    if isinstance(value, bool):
        raise InputError(f"{field}: boolean is not an integer")
    if isinstance(value, int):
        result = value
    elif isinstance(value, str):
        text = value.strip()
        if not text or not (text.isdigit() or (text[0] in "+-" and text[1:].isdigit())):
            raise InputError(f"{field}: not a decimal integer: {value!r}")
        result = int(text, 10)
    else:
        raise InputError(f"{field}: expected integer or decimal string")
    return result


def _require_non_negative(value: int, field: str) -> int:
    if value < 0:
        raise InputError(f"{field}: must be non-negative")
    return value


def _require_positive(value: int, field: str) -> int:
    if value <= 0:
        raise InputError(f"{field}: must be positive")
    return value


# ---------------------------------------------------------------------------
# Input model
# ---------------------------------------------------------------------------
class Pool:
    __slots__ = (
        "index",
        "id",
        "unit",
        "period",
        "period_len",
        "period_sum",
        "enabled0",
        "phase0",
        "upgrades",
        "settings",
        "pref2",
    )

    def __init__(self, raw, index: int):
        self.index = index
        if not isinstance(raw, dict):
            raise InputError(f"pools[{index}]: expected object")
        self.id = raw.get("id")
        if not isinstance(self.id, str) or not self.id:
            raise InputError(f"pools[{index}].id: expected non-empty string")
        self.unit = _require_positive(
            parse_int(raw.get("unit"), f"pools[{index}].unit"),
            f"pools[{index}].unit",
        )
        period = raw.get("period")
        if not isinstance(period, list) or not period:
            raise InputError(f"pools[{index}].period: expected non-empty list")
        if len(period) > MAX_PERIOD_LEN:
            raise InputError(
                f"pools[{index}].period: at most {MAX_PERIOD_LEN} entries allowed"
            )
        self.period = [
            _require_non_negative(
                parse_int(v, f"pools[{index}].period[{j}]"),
                f"pools[{index}].period[{j}]",
            )
            for j, v in enumerate(period)
        ]
        self.period_len = len(self.period)
        self.period_sum = sum(self.period)
        on = raw.get("on", True)
        if not isinstance(on, bool):
            raise InputError(f"pools[{index}].on: expected boolean")
        self.enabled0 = on
        self.phase0 = _require_non_negative(
            parse_int(raw.get("phase", 0), f"pools[{index}].phase"),
            f"pools[{index}].phase",
        )
        upgrades = raw.get("upgrades", [])
        if not isinstance(upgrades, list):
            raise InputError(f"pools[{index}].upgrades: expected list")
        parsed = []
        last = 0
        for j, pair in enumerate(upgrades):
            if not isinstance(pair, list) or len(pair) != 2:
                raise InputError(
                    f"pools[{index}].upgrades[{j}]: expected [threshold, multiplier]"
                )
            threshold = _require_positive(
                parse_int(pair[0], f"pools[{index}].upgrades[{j}][0]"),
                f"pools[{index}].upgrades[{j}][0]",
            )
            mult = _require_positive(
                parse_int(pair[1], f"pools[{index}].upgrades[{j}][1]"),
                f"pools[{index}].upgrades[{j}][1]",
            )
            if threshold <= last:
                raise InputError(
                    f"pools[{index}].upgrades: thresholds must strictly increase"
                )
            last = threshold
            parsed.append((threshold, mult))
        self.upgrades = parsed
        self.settings = []  # filled by Document
        # Doubled prefix sums for O(1) rotated period sums.
        doubled = self.period + self.period
        pref = [0] * (len(doubled) + 1)
        acc = 0
        for i, v in enumerate(doubled):
            acc += v
            pref[i + 1] = acc
        self.pref2 = pref

    def rotated_sum(self, offset: int, count: int) -> int:
        """Sum of period[(offset+k) % L] for k in [0, count)."""
        L = self.period_len
        q, r = divmod(count, L)
        off = offset % L
        return q * self.period_sum + (self.pref2[off + r] - self.pref2[off])


# ---------------------------------------------------------------------------
# Timeline for one pool
# ---------------------------------------------------------------------------
class Segment:
    """Constant-production span ``[start, next.start)``.

    Production over the span uses ``(enabled, phase, mult)``.  A tick-start
    snapshot taken exactly at ``start`` must *not* include the settings applied
    at that tick, so the configuration shown for that snapshot is
    ``(snap_enabled, snap_phase)``: the one that was active while the earlier
    ticks were settled.  Upgrades, in contrast, take effect at the tick after
    production, so ``mult``/``upg`` in the incoming state already include any
    upgrade crossed by the previous tick.
    """

    __slots__ = (
        "start",
        "enabled",
        "phase",
        "mult",
        "beads",
        "rem",
        "upg",
        "snap_enabled",
        "snap_phase",
    )

    def __init__(self, start, enabled, phase, mult, beads, rem, upg,
                 snap_enabled, snap_phase):
        self.start = start
        self.enabled = enabled
        self.phase = phase
        self.mult = mult
        self.beads = beads  # beads at start of segment
        self.rem = rem  # remainder at start of segment
        self.upg = upg  # number of upgrades already applied
        self.snap_enabled = snap_enabled
        self.snap_phase = snap_phase


class PoolTimeline:
    __slots__ = ("pool", "segments", "starts", "events")

    def __init__(self, pool: Pool):
        self.pool = pool
        self.segments: list[Segment] = []
        self.starts: list[int] = []
        self.events = []  # (threshold, multiplier, effective_tick)

    # -- state evaluation ------------------------------------------------
    def segment_at(self, tick: int) -> Segment:
        idx = bisect_right(self.starts, tick) - 1
        if idx < 0:
            raise AssertionError("tick before first segment")  # pragma: no cover
        return self.segments[idx]

    def state_at(self, tick: int) -> dict:
        seg = self.segment_at(tick)
        pool = self.pool
        if seg.enabled:
            n = tick - seg.start
            base = pool.rotated_sum(seg.start + seg.phase, n)
            total = seg.rem + base * seg.mult
            beads_add, rem = divmod(total, pool.unit)
            beads = seg.beads + beads_add
        else:
            beads = seg.beads
            rem = seg.rem
        # At the exact segment start the settings of this tick have not yet
        # been applied to the settled state, so display the prior config.
        at_start = tick == seg.start
        return {
            "beads": beads,
            "remainder": rem,
            "multiplier": seg.mult,
            "enabled": seg.snap_enabled if at_start else seg.enabled,
            "phase": seg.snap_phase if at_start else seg.phase,
            "upgradesApplied": seg.upg,
        }

    def beads_at(self, tick: int) -> int:
        seg = self.segment_at(tick)
        if not seg.enabled:
            return seg.beads
        pool = self.pool
        base = pool.rotated_sum(seg.start + seg.phase, tick - seg.start)
        return seg.beads + (seg.rem + base * seg.mult) // pool.unit


def _crossing_tick(
    pool: Pool, start: int, phase: int, beads: int, rem: int, mult: int, threshold: int
):
    """Earliest tick c >= start at which production makes beads >= threshold.

    Assumes the configuration stays constant from ``start`` onward.  Returns
    None when the threshold can never be reached (all-zero period).
    """
    if pool.period_sum <= 0:
        return None
    need = threshold - beads
    if need <= 0:
        return start
    need_progress = need * pool.unit - rem
    need_base = (need_progress + mult - 1) // mult
    full = pool.period_sum
    L = pool.period_len
    k = (need_base - 1) // full
    remaining = need_base - k * full
    base_tick = start + k * L
    off = (base_tick + phase) % L
    period = pool.period
    acc = 0
    for step in range(L):
        acc += period[(off + step) % L]
        if acc >= remaining:
            return base_tick + step
    raise AssertionError("period walk failed")  # pragma: no cover


def build_timeline(pool: Pool, build_max: int) -> PoolTimeline:
    """Split the pool's behaviour into constant segments up to ``build_max``.

    Each segment ``[start, next.start)`` carries two configurations:
      * ``(enabled, phase)`` used to produce beads during the segment, after
        the settings at ``start`` have been applied;
      * ``(snap_enabled, snap_phase)`` shown by a tick-start snapshot taken at
        ``start``, which must reflect only ticks strictly before ``start`` and
        therefore ignores settings applied at ``start`` itself.
    """
    tl = PoolTimeline(pool)
    settings = pool.settings
    si = 0

    # ``enabled``/``phase`` are the production configuration for the segment
    # about to be emitted.  ``snap_*`` is the configuration before this tick's
    # settings were applied.
    snap_enabled = pool.enabled0
    snap_phase = pool.phase0
    enabled = pool.enabled0
    phase = pool.phase0
    mult = 1
    beads = 0
    rem = 0
    upg = 0
    t = 0

    def apply_settings_at(tick):
        nonlocal si, enabled, phase
        while si < len(settings) and settings[si][0] == tick:
            _, _, field, value = settings[si]
            if field == "on":
                enabled = value
            elif field == "phase":
                phase = value
            si += 1

    # Settings at tick 0 do not appear in the tick-0 snapshot but do drive
    # production over [0, ...).
    apply_settings_at(0)

    while True:
        tl.segments.append(
            Segment(t, enabled, phase, mult, beads, rem, upg,
                    snap_enabled, snap_phase)
        )
        tl.starts.append(t)
        if t > build_max:
            break
        next_set = settings[si][0] if si < len(settings) else None
        cross_start = None
        if enabled and upg < len(pool.upgrades):
            c = _crossing_tick(pool, t, phase, beads, rem, mult, pool.upgrades[upg][0])
            if c is not None:
                cross_start = c + 1
        if next_set is None and cross_start is None:
            break
        if next_set is None:
            boundary = cross_start
        elif cross_start is None:
            boundary = next_set
        else:
            boundary = min(next_set, cross_start)
        if boundary > build_max:
            break

        # Produce over [t, boundary) with this segment's configuration.
        if enabled:
            base = pool.rotated_sum(t + phase, boundary - t)
            total = rem + base * mult
            beads_add, rem = divmod(total, pool.unit)
            beads += beads_add

        # Upgrades crossed by the production of tick boundary-1 take effect at
        # tick `boundary`, so the incoming state of the next segment has the
        # new multiplier.
        if boundary == cross_start:
            while upg < len(pool.upgrades) and beads >= pool.upgrades[upg][0]:
                threshold, new_mult = pool.upgrades[upg]
                mult = new_mult
                upg += 1
                tl.events.append((threshold, new_mult, boundary))

        # A snapshot at `boundary` shows the pre-setting configuration, which
        # is exactly the configuration that just produced.
        snap_enabled, snap_phase = enabled, phase

        # Settings at `boundary` drive production from `boundary` onward.
        if boundary == next_set:
            apply_settings_at(boundary)

        t = boundary

    return tl


# ---------------------------------------------------------------------------
# Document / solve
# ---------------------------------------------------------------------------
class Aquarium:
    def __init__(self, document):
        if not isinstance(document, dict):
            raise InputError("root: expected object")
        raw_pools = document.get("pools")
        if not isinstance(raw_pools, list):
            raise InputError("pools: expected list")
        if len(raw_pools) > MAX_POOLS:
            raise InputError(f"pools: at most {MAX_POOLS} allowed")
        self.pools = [Pool(raw, i) for i, raw in enumerate(raw_pools)]
        self.pool_index = {}
        for i, p in enumerate(self.pools):
            if p.id in self.pool_index:
                raise InputError(f"pools[{i}].id: duplicate id {p.id!r}")
            self.pool_index[p.id] = i
        total_upgrades = sum(len(p.upgrades) for p in self.pools)
        if total_upgrades > MAX_UPGRADES:
            raise InputError(f"upgrades: at most {MAX_UPGRADES} allowed")

        self.horizon = _require_non_negative(
            parse_int(document.get("horizon", 0), "horizon"), "horizon"
        )

        raw_settings = document.get("settings", [])
        if not isinstance(raw_settings, list):
            raise InputError("settings: expected list")
        if len(raw_settings) > MAX_SETTINGS:
            raise InputError(f"settings: at most {MAX_SETTINGS} allowed")
        self.settings = []
        for i, raw in enumerate(raw_settings):
            if not isinstance(raw, dict):
                raise InputError(f"settings[{i}]: expected object")
            tick = _require_non_negative(
                parse_int(raw.get("tick"), f"settings[{i}].tick"),
                f"settings[{i}].tick",
            )
            pool_id = raw.get("pool")
            if not isinstance(pool_id, str) or pool_id not in self.pool_index:
                raise InputError(f"settings[{i}].pool: unknown pool {pool_id!r}")
            fields = []
            if "on" in raw:
                if not isinstance(raw["on"], bool):
                    raise InputError(f"settings[{i}].on: expected boolean")
                fields.append(("on", raw["on"]))
            if "phase" in raw:
                phase = _require_non_negative(
                    parse_int(raw["phase"], f"settings[{i}].phase"),
                    f"settings[{i}].phase",
                )
                fields.append(("phase", phase))
            if not fields:
                raise InputError(f"settings[{i}]: expected 'on' and/or 'phase'")
            for field, value in fields:
                self.pools[self.pool_index[pool_id]].settings.append(
                    (tick, i, field, value)
                )
                self.settings.append(
                    {"tick": tick, "pool": pool_id, "field": field, "value": value}
                )
        for pool in self.pools:
            pool.settings.sort(key=lambda s: (s[0], s[1]))

        raw_queries = document.get("queries", [])
        if not isinstance(raw_queries, list):
            raise InputError("queries: expected list")
        if len(raw_queries) > MAX_QUERIES:
            raise InputError(f"queries: at most {MAX_QUERIES} allowed")
        self.queries = []
        for i, raw in enumerate(raw_queries):
            if not isinstance(raw, dict):
                raise InputError(f"queries[{i}]: expected object")
            has_at = "at" in raw
            has_first = "firstTotal" in raw
            if has_at == has_first:
                raise InputError(
                    f"queries[{i}]: expected exactly one of 'at' / 'firstTotal'"
                )
            if has_at:
                tick = _require_non_negative(
                    parse_int(raw["at"], f"queries[{i}].at"), f"queries[{i}].at"
                )
                self.queries.append(("at", tick))
            else:
                target = _require_non_negative(
                    parse_int(raw["firstTotal"], f"queries[{i}].firstTotal"),
                    f"queries[{i}].firstTotal",
                )
                self.queries.append(("firstTotal", target))

    # -- solving ---------------------------------------------------------
    def solve(self):
        at_ticks = [v for k, v in self.queries if k == "at"]
        first_targets = [v for k, v in self.queries if k == "firstTotal"]
        build_max = max([self.horizon] + at_ticks) if (at_ticks or first_targets) else self.horizon

        timelines = [build_timeline(p, build_max) for p in self.pools]
        self.timelines = timelines

        def total_at(tick: int) -> int:
            return sum(tl.beads_at(tick) for tl in timelines)

        first_cache = {}

        def first_total(target: int):
            if target <= 0:
                return 0
            if target not in first_cache:
                if total_at(self.horizon) < target:
                    first_cache[target] = None
                else:
                    lo, hi = 0, self.horizon
                    # Invariant: total_at(lo) < target <= total_at(hi).
                    while lo + 1 < hi:
                        mid = (lo + hi) // 2
                        if total_at(mid) >= target:
                            hi = mid
                        else:
                            lo = mid
                    first_cache[target] = hi
            return first_cache[target]

        results = []
        for kind, value in self.queries:
            if kind == "at":
                snap = self._snapshot(timelines, value)
                results.append({"type": "at", "tick": value, **snap})
            else:
                reached = first_total(value)
                results.append(
                    {
                        "type": "firstTotal",
                        "target": value,
                        "tick": reached,
                        "reached": reached is not None,
                    }
                )
        return results

    def _snapshot(self, timelines, tick: int):
        pools = []
        total = 0
        for tl in timelines:
            st = tl.state_at(tick)
            total += st["beads"]
            pools.append(
                {
                    "id": tl.pool.id,
                    "beads": st["beads"],
                    "remainder": st["remainder"],
                    "multiplier": st["multiplier"],
                    "enabled": st["enabled"],
                    "phase": st["phase"],
                    "upgradesApplied": st["upgradesApplied"],
                }
            )
        return {"totalBeads": total, "pools": pools}

    def upgrade_schedule(self):
        schedule = {}
        for tl in self.timelines:
            schedule[tl.pool.id] = [
                {"threshold": th, "multiplier": m, "effectiveTick": tick}
                for th, m, tick in tl.events
            ]
        return schedule


def solve_document(document):
    aquarium = Aquarium(document)
    results = aquarium.solve()
    return {
        "horizon": str(aquarium.horizon),
        "results": results,
        "upgradeSchedule": aquarium.upgrade_schedule(),
    }


def export_settings(document):
    """Canonical settings document that round-trips through import.

    Contains the horizon, pools (with their base `on`/`phase` and upgrades) and
    the settings list, plus a re-importable copy of queries.  Everything is
    normalised to decimal strings so a re-import is exact.
    """
    aquarium = Aquarium(document)
    pools = []
    for p in aquarium.pools:
        pools.append(
            {
                "id": p.id,
                "unit": str(p.unit),
                "period": [str(v) for v in p.period],
                "on": p.enabled0,
                "phase": str(p.phase0),
                "upgrades": [[str(t), str(m)] for t, m in p.upgrades],
            }
        )
    queries = []
    for kind, value in aquarium.queries:
        if kind == "at":
            queries.append({"at": str(value)})
        else:
            queries.append({"firstTotal": str(value)})
    return {
        "format": "aquarium-idle-settings/v1",
        "horizon": str(aquarium.horizon),
        "pools": pools,
        "settings": [
            {"tick": str(s["tick"]), "pool": s["pool"], s["field"]: s["value"] if isinstance(s["value"], bool) else str(s["value"])}
            for s in aquarium.settings
        ],
        "queries": queries,
    }


def _stringify(obj):
    """Recursively convert ints to decimal strings for JSON output."""
    if isinstance(obj, bool):
        return obj
    if isinstance(obj, int):
        return str(obj)
    if isinstance(obj, list):
        return [_stringify(v) for v in obj]
    if isinstance(obj, dict):
        return {k: _stringify(v) for k, v in obj.items()}
    return obj


def main(argv):
    if len(argv) != 2:
        print("usage: aquarium_engine.py <input.json>", file=sys.stderr)
        return 2
    with open(argv[1], "r", encoding="utf-8") as fh:
        document = json.load(fh)
    try:
        result = solve_document(document)
    except InputError as exc:
        print(json.dumps({"error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 1
    print(json.dumps(_stringify(result), ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
