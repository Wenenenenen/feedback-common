#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Generate verification fixtures for Tonewheel Contact Reel.

  edge.json    — small dense fixture covering every ordering/race rule:
                 same-frame release+press, release-vs-due same frame,
                 repeat-held press, empty release, strike replacement within
                 pulse, undefined key events, out-of-range event, chord batch.
  stress.json  — exactly 160,000 events over exactly 30 s (1,440,000 frames),
                 deterministic seeded stream with clustered same-frame events,
                 rapid release/repress and long empty gaps.

Usage: python3 -I tools/make_fixtures.py <out_dir>
"""
import json
import os
import sys

TABLE = [0, 574, 1061, 1386, 1500, 1386, 1061, 574,
         0, -574, -1061, -1386, -1500, -1386, -1061, -574]


def pulse(n, first=2000, last=10):
    # Smooth-ish decaying integer envelope (shape is data, not logic).
    out = []
    for i in range(n):
        t = i / max(1, n - 1)
        out.append(int(round(first * (1 - t) ** 1.6 + last * t)))
    return out


def write(path, obj):
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(obj, fh, ensure_ascii=False)
    print("wrote", path, os.path.getsize(path), "bytes")


def make_edge(out_dir):
    events = [
        [100, "K1", 1],          # strike #1; P1 contacts due 100/105/130
        [120, "K1", 1],          # repeat held -> ignored
        [130, "K1", 0],          # release same frame as contact due@130 -> that reservation voided
        [130, "K1", 1],          # same-frame repress -> P2 independent; no new strike (frame started with key)
        [200, "K1", 0],          # end P2
        [250, "K3", 1],          # strike #2 (no keys at frame start); K3 due 350
        [260, "K2", 1],          # chord while K3 held -> no strike; K2 due 270
        [300, "K3", 0],          # K3 pending contact voided
        [310, "K2", 0],          # K2 closed contact opened
        [400, "K1", 1],          # strike #3 (pulse starts)
        [401, "K1", 0],          # next-frame quick release: frame@400 contact sounds one sample; rest voided
        [450, "K2", 1],          # strike #4 replaces #3 (offset 50 < pulse 120)
        [455, "K2", 0],          # quick release; K2 contact due 460 voided
        [500, "K9", 1],          # key without contact definitions still counts -> strike #5 replaces #4
        [501, "K9", 0],
        [600, "K3", 1],          # strike #6 replaces #5 (offset 100 < 120)
        [750, "K3", 0],          # contact closed @700, opened here
        [800, "K1", 1],          # press+release same frame, order press then release
        [800, "K1", 0],          # -> delay-0 reservation voided by release before due phase; no strike
        [900, "K1", 1],          # chord batch: strike #7
        [900, "K2", 1],
        [900, "K3", 1],
        [910, "K2", 0],          # release exactly when K2 delay-10 contact falls due -> voided
        [950, "K1", 0],
        [960, "K3", 0],
        [50000, "K1", 1],        # out of range (N=20000) -> counted, not processed
    ]
    probes = [0, 99, 100, 105, 120, 129, 130, 131, 135, 160, 200, 250,
              260, 270, 300, 310, 400, 401, 449, 450, 455, 500, 501,
              600, 699, 700, 749, 750, 800, 801, 900, 905, 909, 910,
              930, 950, 960, 1019, 1020, 19999]
    obj = {
        "_probes": probes,
        "frames": 20000,
        "wheels": [
            {"table": TABLE, "phase": 2, "step": 512},
            {"table": TABLE, "phase": 2, "step": 1024},
        ],
        "keys": {
            "K1": [[0, 0, 2], [0, 30, 3], [1, 5, 1]],
            "K2": [[1, 10, 2]],
            "K3": [[0, 100, 5]],
        },
        "pulse": pulse(120, first=2000, last=10),
        "events": events,
    }
    write(os.path.join(out_dir, "edge.json"), obj)


def make_stress(out_dir):
    N = 48000 * 30
    rng_state = 0x12345678
    def rnd():
        nonlocal rng_state
        # LCG (Numerical Recipes constants), deterministic across languages.
        rng_state = (rng_state * 1664525 + 1013904223) & 0xFFFFFFFF
        return rng_state / 4294967296.0

    key_names = ["K%d" % i for i in range(8)]
    key_specs = {}
    for i, k in enumerate(key_names):
        c = []
        c.append([i % 3, 0, 1 + (i % 4)])
        c.append([(i + 1) % 3, 4 + int(rnd() * 40), 1 + int(rnd() * 3)])
        c.append([i % 3, 20 + int(rnd() * 100), 1 + int(rnd() * 2)])
        if i % 2 == 0:
            c.append([(i + 2) % 3, 60 + int(rnd() * 120), 2])
        key_specs[k] = c

    events = []
    held = set()
    f = 0
    total = 160000
    # Reserve the first 24 event frames as explicit probes' neighbors.
    for i in range(total):
        if i > 0:
            r = rnd()
            if r < 0.02:
                gap = 0                    # same-frame cluster
            elif r < 0.55:
                gap = 1 + int(rnd() * 12)  # dense
            elif r < 0.9:
                gap = 12 + int(rnd() * 120)
            else:
                gap = 200 + int(rnd() * 12000)  # long empty stretch
            f += gap
        if f >= N - 2000:
            f = N - 2000 - int(rnd() * 1999)
        k = key_names[int(rnd() * len(key_names))]
        action_r = rnd()
        if k in held:
            if action_r < 0.82:
                kind = 0
                held.discard(k)
            elif action_r < 0.92:
                kind = 1   # repeat press while held -> ignored
            else:
                kind = 0   # duplicate release (already released? no, held) -> normal release
                held.discard(k)
        else:
            if action_r < 0.9:
                kind = 1
                held.add(k)
            elif action_r < 0.97:
                kind = 0   # release with no press -> no-op
            else:
                kind = 1
                held.add(k)
        events.append([f, k, kind])

    assert len(events) == 160000, len(events)
    frames_used = sorted(set(e[0] for e in events))
    probes = [0, 1, 2, 100, N - 1]
    probes.extend(frames_used[:12])
    # Deterministic spread of probe frames.
    for j in range(28):
        idx = int((j + 0.5) / 28 * len(frames_used))
        probes.append(frames_used[min(idx, len(frames_used) - 1)])
    probes = sorted(set(p for p in probes if 0 <= p < N))

    obj = {
        "_probes": probes,
        "frames": N,
        "wheels": [
            {"table": TABLE, "phase": 2, "step": 512},
            {"table": TABLE, "phase": 2, "step": 1024},
            {"table": TABLE, "phase": 1, "step": 2048},
        ],
        "keys": key_specs,
        "pulse": pulse(300, first=9000, last=20),
        "events": events,
    }
    write(os.path.join(out_dir, "stress.json"), obj)
    print("stress: events=%d distinctFrames=%d probes=%d maxFrame=%d"
          % (len(events), len(frames_used), len(probes), events[-1][0]))


def main():
    out_dir = sys.argv[1] if len(sys.argv) > 1 else "/tmp/tw-check"
    os.makedirs(out_dir, exist_ok=True)
    make_edge(out_dir)
    make_stress(out_dir)


if __name__ == "__main__":
    main()
