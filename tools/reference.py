#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Tonewheel Contact Reel — independent reference implementation.

This is a *second, independent transcription* of the four conventions embedded
in samples/wheel-contacts.json, written in the most literal frame-by-frame way
(no shared code with src/engine.js). It produces:
  <outdir>/ref.pcm        raw signed-16-bit little-endian samples
  <outdir>/ref.wav        PCM16 mono 48 kHz WAV
  <outdir>/ref.trace.json canonical timeline + probe-frame states

Usage: python3 -I tools/reference.py <input.json> <outdir>
"""
import json
import os
import sys
import wave
from array import array
from collections import defaultdict

SR = 48000
MAX_N = SR * 30
MOD = 65536
DIV = 4096

DEFAULT_PROBES = [
    0, 1, 1199, 1200, 1201, 1207, 1208, 1219, 1220, 1221, 1439, 1440,
    18000, 18008, 18012, 23999, 24000, 24001, 35999, 36000, 36001, 47999,
]

KIND_PRESS = ("1", "press", "down", "on", "p", "按下", True, 1)
KIND_RELEASE = ("0", "release", "up", "off", "r", "松键", "松开", False, 0)


def parse_kind(k):
    if k in KIND_PRESS:
        return 1
    if k in KIND_RELEASE:
        return 0
    raise ValueError("unknown event kind: %r" % (k,))


def wheel_at(w, f):
    phase = (int(w["phase"]) + f * int(w["step"])) % MOD
    ti = phase // DIV
    tv = w["table"][ti]
    return phase, ti, int(tv)


def main():
    in_path = sys.argv[1]
    out_dir = sys.argv[2]
    os.makedirs(out_dir, exist_ok=True)

    with open(in_path, "r", encoding="utf-8") as fh:
        data = json.load(fh)

    declared = data.get("frames")
    if isinstance(declared, int) and declared > 0:
        n_frames = min(declared, MAX_N)
        capped = declared > MAX_N
    else:
        max_f = max((int(e[0]) for e in data.get("events", []) if isinstance(e, list)), default=-1)
        n_frames = min(MAX_N, max(1, max_f + 1))
        capped = False

    wheels = data["wheels"]
    keys = data.get("keys", {})
    pulse = [int(x) for x in data.get("pulse", [])]
    raw_events = data.get("events", [])
    probes = [int(x) for x in data.get("_probes", DEFAULT_PROBES)]
    probe_set = set(probes)

    # Events bucketed by frame; each bucket keeps file order (we iterate the
    # original array and append in order).
    events = []  # {order, frame, key, kind}
    by_frame = defaultdict(list)  # frame -> [event index in `events`]
    out_of_range = 0
    for order, e in enumerate(raw_events):
        if not isinstance(e, list) or len(e) < 3:
            continue
        f = int(e[0])
        key = str(e[1])
        kind = parse_kind(e[2])
        ei = len(events)
        events.append({"order": order, "frame": f, "key": key, "kind": kind})
        if 0 <= f < n_frames:
            by_frame[f].append(ei)
        else:
            out_of_range += 1

    instances = []          # canonical id == creation order
    due = defaultdict(list)  # frame -> [instance id]
    outcomes = {}           # event `order` -> outcome dict
    endings = defaultdict(list)  # frame -> [{id, kind}]
    changes = defaultdict(list)  # frame -> [(id, add_bool)]

    gain_by_w = [0] * len(wheels)
    active = set()
    held = set()
    press_by_key = {}
    press_insts = {}  # pressId -> [instance id]
    press_seq = 0
    strike_start = -1
    strikes = []
    strike_frames = set()

    pcm = []
    raws = []
    strike_start_arr = []
    held_count_arr = []
    probe_states = {}

    for f in range(n_frames):
        held_before = len(held)

        # 1) events in file order
        for ei in by_frame.get(f, []):
            ev = events[ei]
            k = ev["key"]
            if ev["kind"] == 1:
                if k in held:
                    outcomes[ev["order"]] = {"applied": False, "reason": "repeat-held"}
                else:
                    held.add(k)
                    press_seq += 1
                    pid = press_seq
                    press_by_key[k] = pid
                    press_insts[pid] = []
                    outcomes[ev["order"]] = {"applied": True, "reason": "press", "pressId": pid}
                    for sp in keys.get(k, []):
                        w, d, g = int(sp[0]), max(0, int(sp[1])), int(sp[2])
                        iid = len(instances)
                        inst = {
                            "id": iid, "key": k, "wheel": w, "gain": g,
                            "pressId": pid, "pressFrame": f, "delay": d,
                            "due": f + d, "status": "pending",
                            "closeFrame": -1, "endFrame": -1,
                        }
                        instances.append(inst)
                        press_insts[pid].append(iid)
                        if f + d < n_frames:
                            due[f + d].append(iid)
            else:
                if k not in held:
                    outcomes[ev["order"]] = {"applied": False, "reason": "release-not-held"}
                else:
                    held.discard(k)
                    pid = press_by_key.pop(k)
                    outcomes[ev["order"]] = {"applied": True, "reason": "release", "pressId": pid}
                    for iid in press_insts.get(pid, []):
                        inst = instances[iid]
                        if inst["status"] == "pending":
                            inst["status"] = "voided"
                            inst["endFrame"] = f
                            endings[f].append({"id": inst["id"], "kind": "void"})
                        elif inst["status"] == "closed":
                            inst["status"] = "opened"
                            inst["endFrame"] = f
                            gain_by_w[inst["wheel"]] -= inst["gain"]
                            active.discard(inst["id"])
                            changes[f].append((inst["id"], False))
                            endings[f].append({"id": inst["id"], "kind": "open"})

        # 2) due contacts (creation order; voided ones skipped)
        for iid in due.get(f, []):
            inst = instances[iid]
            if inst["status"] != "pending":
                continue
            inst["status"] = "closed"
            inst["closeFrame"] = f
            gain_by_w[inst["wheel"]] += inst["gain"]
            active.add(iid)
            changes[f].append((iid, True))

        # strike onset rule
        if held_before == 0 and len(held) > 0:
            strike_start = f
            strikes.append({"frame": f})
            strike_frames.add(f)

        # 3) mix
        wheel_mix = 0
        wheel_rows = []
        gain_sum = [0] * len(wheels)
        for iid in active:
            gain_sum[instances[iid]["wheel"]] += instances[iid]["gain"]
        for wi, w in enumerate(wheels):
            phase, ti, tv = wheel_at(w, f)
            contrib = tv * gain_by_w[wi]
            wheel_mix += contrib
            wheel_rows.append({
                "index": wi, "rawPhase": phase, "tableIndex": ti,
                "tableValue": tv, "gainSum": gain_by_w[wi], "contribution": contrib,
            })

        offset = f - strike_start if strike_start >= 0 else None
        pulse_add = pulse[offset] if (offset is not None and 0 <= offset < len(pulse)) else 0

        strike_start_arr.append(strike_start)
        held_count_arr.append(len(held))
        mixed = wheel_mix + pulse_add
        raws.append(mixed)
        clipped = max(-32768, min(32767, mixed))
        pcm.append(clipped)

        if f in probe_set:
            closed = []
            for iid in sorted(active):
                inst = instances[iid]
                _, ti, tv = wheel_at(wheels[inst["wheel"]], f)
                closed.append({
                    "id": inst["id"], "key": inst["key"], "wheel": inst["wheel"],
                    "gain": inst["gain"], "closeFrame": inst["closeFrame"],
                    "due": inst["due"], "tableIndex": ti, "tableValue": tv,
                    "contribution": tv * inst["gain"],
                })
            pending = []
            for k in sorted(held):
                pid = press_by_key.get(k)
                if pid is None:
                    continue
                for iid in press_insts.get(pid, []):
                    inst = instances[iid]
                    if inst["due"] > f:
                        pending.append({
                            "id": inst["id"], "key": k, "wheel": inst["wheel"],
                            "gain": inst["gain"], "due": inst["due"],
                            "framesLeft": inst["due"] - f,
                        })
            pending.sort(key=lambda x: (x["due"], x["id"]))
            frame_events = []
            for ei in by_frame.get(f, []):
                ev = events[ei]
                oc = outcomes[ev["order"]]
                frame_events.append({
                    "order": ev["order"], "key": ev["key"],
                    "kind": "press" if ev["kind"] == 1 else "release",
                    "applied": oc["applied"], "reason": oc["reason"],
                })
            frame_events.sort(key=lambda x: x["order"])
            probe_states[str(f)] = {
                "frame": f,
                "timeSec": f / SR,
                "heldCountAfter": len(held),
                "heldKeysAfter": sorted(held),
                "heldCountBefore": held_before,
                "events": frame_events,
                "endings": sorted(({
                    "id": e["id"],
                    "kind": e["kind"],
                    "key": instances[e["id"]]["key"],
                    "wheel": instances[e["id"]]["wheel"],
                    "gain": instances[e["id"]]["gain"],
                } for e in endings.get(f, [])), key=lambda x: x["id"]),
                "closed": closed,
                "pending": pending,
                "wheels": wheel_rows,
                "strike": {
                    "startedHere": f in strike_frames,
                    "activeStart": strike_start if strike_start >= 0 else None,
                    "offset": offset,
                    "pulseValue": pulse_add,
                },
                "mix": {
                    "wheelMix": wheel_mix,
                    "pulseAdd": pulse_add,
                    "raw": mixed,
                    "pcm": clipped,
                    "clipped": mixed != clipped,
                },
            }

    # ---- outputs ----
    samples = array("h", pcm)
    if sys.byteorder != "little":
        samples.byteswap()
    pcm_bytes = samples.tobytes()
    with open(os.path.join(out_dir, "ref.pcm"), "wb") as fh:
        fh.write(pcm_bytes)
    with wave.open(os.path.join(out_dir, "ref.wav"), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        wf.writeframes(pcm_bytes)

    status_code = {"pending": 0, "closed": 1, "opened": 2, "voided": 3}
    trace = {
        "N": n_frames,
        "capped": capped,
        "sampleRate": SR,
        "stats": {
            "events": len(raw_events),
            "outOfRangeEvents": out_of_range,
            "strikes": len(strikes),
            "instances": len(instances),
            "clippedSamples": sum(1 for a, b in zip(raws, pcm) if a != b),
        },
        "events": [
            [ev["frame"], ev["key"], ev["kind"],
             outcomes.get(ev["order"], {"applied": False, "reason": "out-of-range"})["applied"],
             outcomes.get(ev["order"], {"applied": False, "reason": "out-of-range"})["reason"]]
            for ev in sorted(events, key=lambda e: (e["frame"], e["order"]))
        ],
        "strikes": [s["frame"] for s in strikes],
        "instances": [
            [inst["key"], inst["wheel"], inst["gain"], inst["pressFrame"],
             inst["due"], status_code[inst["status"]], inst["closeFrame"],
             inst["endFrame"], inst["pressId"]]
            for inst in instances
        ],
        "probes": probe_states,
    }
    with open(os.path.join(out_dir, "ref.trace.json"), "w", encoding="utf-8") as fh:
        json.dump(trace, fh, ensure_ascii=False, indent=1)

    print("reference: N=%d events=%d instances=%d strikes=%d clipped=%d -> %s"
          % (n_frames, len(raw_events), len(instances), len(strikes),
             trace["stats"]["clippedSamples"], out_dir))


if __name__ == "__main__":
    main()
