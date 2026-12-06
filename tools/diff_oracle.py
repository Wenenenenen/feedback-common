#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
diff_oracle.py — descriptor-perturb-reel 的独立 Python 参考实现 + 差分用例生成。

它只依据 samples/descriptor-perturb-cases.zip 内 spec.md 的规则独立编码状态机，
生成一批随机/定向用例并产出期望导出 violations（tools/generated/diff_cases.json），
供 tools/test_engine.mjs 与 js/engine.js 的实现逐行比对。

安全约定：本脚本是我们自己写的生成/预言代码；读取的样例 JSON 仅作数据。
运行：python3 -I tools/diff_oracle.py   （在仓库根目录）
"""
import json
import os
import random
import sys
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "tools", "generated", "diff_cases.json")
SAMPLE_ZIP = os.path.join(ROOT, "samples", "descriptor-perturb-cases.zip")
SAMPLE_MEMBER = "graphics_compute_basic.json"


def load_shipped_sample():
    """直接从题给 zip 读取样例 JSON（zip 与其中内容仅作数据，不执行任何代码）。"""
    with zipfile.ZipFile(SAMPLE_ZIP) as zf:
        with zf.open(SAMPLE_MEMBER) as f:
            return json.loads(f.read().decode("utf-8"))

STAGE_ORDER = {"VERTEX": 0, "FRAGMENT": 1, "COMPUTE": 2}
STAGES = ["VERTEX", "FRAGMENT", "COMPUTE"]
BP_LIST = ["GRAPHICS", "COMPUTE"]
TYPES = [
    "UNIFORM_BUFFER", "STORAGE_BUFFER", "UNIFORM_BUFFER_DYNAMIC",
    "STORAGE_BUFFER_DYNAMIC", "SAMPLED_IMAGE", "SAMPLER",
]
STAGE_SETS = [
    ["VERTEX"], ["FRAGMENT"], ["VERTEX", "FRAGMENT"],
    ["COMPUTE"], ["VERTEX", "FRAGMENT", "COMPUTE"],
]


def canon_stages(ss):
    if not isinstance(ss, list):
        return []
    seen = set()
    out = []
    for s in ss:
        if s in STAGE_ORDER and s not in seen:
            seen.add(s)
            out.append(s)
    out.sort(key=lambda s: STAGE_ORDER[s])
    return out


def set_sig(sl):
    bs = sorted(sl.get("bindings", []), key=lambda b: (b.get("binding"), str(b.get("type"))))
    return ";".join(
        f'{b.get("binding")}:{b.get("type")}:{b.get("count")}:{",".join(canon_stages(b.get("stages")))}'
        for b in bs
    )


def pc_sig(pl):
    tuples = {
        f'{r.get("offset")}|{r.get("size")}|{",".join(canon_stages(r.get("stages")))}'
        for r in pl.get("push_ranges", [])
    }
    return "||".join(sorted(tuples))


class Oracle:
    """按 spec 第 2/3/4 节执行命令流，产出导出形状的 violations。"""

    def __init__(self, case):
        self.case = case
        self.align = int(case.get("min_offset_alignment", 256))
        self.pc = int(case.get("push_constant_size", 128))
        self.sl = case.get("set_layouts", {})
        self.pl = case.get("pipeline_layouts", {})
        self.pipes = case.get("pipelines", {})
        self.ds = case.get("descriptor_sets", {})
        self.commands = case.get("commands", [])
        self._sl_sig = {sid: set_sig(s) for sid, s in self.sl.items()}
        self._pc_sig = {pid: pc_sig(p) for pid, p in self.pl.items()}
        self._pair = {}
        self.rows = []
        self.seq = 0
        self.st = {bp: self._new_bp() for bp in BP_LIST}

    def _new_bp(self):
        return {
            "pipe": None, "lay": None,
            "sets": [{"ds": None, "lay": None, "state": "UNBOUND", "cul": -1} for _ in range(8)],
            "push": [[{"v": False, "l": None, "c": -1} for _ in range(self.pc)] for _ in range(3)],
        }

    # ---- 兼容性 ----
    def pair_info(self, a, b):
        key = (a, b) if str(a) < str(b) else (b, a)
        if key in self._pair:
            return self._pair[key]
        pa, pb = self.pl.get(a), self.pl.get(b)
        pc = bool(pa and pb and self._pc_sig[a] == self._pc_sig[b])
        pref = [0] * 8
        alive = 1 if pc else 0
        for k in range(8):
            if alive:
                ia = pa["set_layouts"][k] if pa and k < len(pa.get("set_layouts", [])) else None
                ib = pb["set_layouts"][k] if pb and k < len(pb.get("set_layouts", [])) else None
                if not ia or not ib or self._sl_sig.get(ia) != self._sl_sig.get(ib):
                    alive = 0
            pref[k] = alive
        info = {"pc": pc, "pref": pref}
        self._pair[key] = info
        return info

    def pc_compat(self, a, b):
        if a == b:
            return True
        return self.pair_info(a, b)["pc"]

    def set_compat(self, a, b, k):
        if a == b:
            return True
        return self.pair_info(a, b)["pref"][max(0, min(7, k))] == 1

    # ---- 违规 ----
    def add(self, cmd, bp, kind, set=None, binding=None, br=None, stages=None, cul=-1):
        row = {
            "seq": self.seq,
            "cmd_index": cmd,
            "bind_point": bp,
            "kind": kind,
            "set": set,
            "binding": binding,
            "byte_range": br,
            "stages": canon_stages(stages) if stages is not None else [],
            "culprit_cmd": cul,
        }
        self.seq += 1
        self.rows.append(row)

    def mark_disturbed(self, rec, idx):
        if rec["state"] != "DISTURBED":
            rec["state"] = "DISTURBED"
            rec["cul"] = idx
        elif rec["cul"] in (-1, None):
            rec["cul"] = idx

    # ---- 主循环 ----
    def run(self):
        for i, cmd in enumerate(self.commands):
            op = cmd.get("op")
            if op == "bind_pipeline":
                self.cmd_bind_pipeline(i, cmd)
            elif op == "bind_descriptor_sets":
                self.cmd_bind_sets(i, cmd)
            elif op == "push_constants":
                self.cmd_push(i, cmd)
            elif op == "draw":
                self.cmd_draw(i, cmd, "GRAPHICS")
            elif op == "dispatch":
                self.cmd_draw(i, cmd, "COMPUTE")
            elif op == "reset_bind_point":
                self.cmd_reset(i, cmd)
            else:
                self.add(i, cmd.get("bind_point"), "INVALID_COMMAND")
        rows = sorted(self.rows, key=lambda r: (r["cmd_index"], r["seq"]))
        return [{k: r[k] for k in (
            "cmd_index", "bind_point", "kind", "set", "binding",
            "byte_range", "stages", "culprit_cmd")} for r in rows]

    def cmd_bind_pipeline(self, i, cmd):
        p = self.pipes.get(cmd.get("pipeline"))
        if not p:
            self.add(i, None, "INVALID_COMMAND")
            return
        bp = p["bind_point"]
        st = self.st[bp]
        Lnew = p["layout"]
        st["pipe"] = p["id"] if "id" in p else cmd["pipeline"]
        st["lay"] = Lnew
        for s in range(8):
            rec = st["sets"][s]
            if rec["state"] == "VALID" and not self.set_compat(rec["lay"], Lnew, s):
                self.mark_disturbed(rec, i)

    def cmd_bind_sets(self, i, cmd):
        bp = cmd.get("bind_point", "GRAPHICS")
        if bp not in BP_LIST:
            bp = "GRAPHICS"
        st = self.st[bp]
        Lid = cmd.get("layout")
        L = self.pl.get(Lid)
        first = cmd.get("first_set")
        batch = cmd.get("sets", []) or []
        offsets = cmd.get("dynamic_offsets", []) or []
        n = len(batch)
        if not L or not isinstance(first, int) or isinstance(first, bool) or first < 0 \
                or first + n > len(L.get("set_layouts", [])):
            self.add(i, bp, "INVALID_COMMAND", set=first if isinstance(first, int) else None)
            return

        struct_ok = [True] * n
        damaged = set()
        for j in range(n):
            s = first + j
            ds_id = batch[j]
            ds = self.ds.get(ds_id)
            target_sl_id = L["set_layouts"][s]
            target_sig = self._sl_sig.get(target_sl_id)
            ds_sig = self._sl_sig.get(ds["layout"]) if ds else None
            if not (ds and target_sig is not None and ds_sig == target_sig):
                struct_ok[j] = False
                damaged.add(s)
                self.add(i, bp, "INVALID_COMMAND", set=s)
                self.mark_disturbed(st["sets"][s], i)

        plan = []
        for j in range(n):
            s = first + j
            ds = self.ds.get(batch[j])
            if not ds:
                continue
            dyn = sorted(ds.get("dynamic_ranges", []), key=lambda d: d.get("binding", 0))
            for dr in dyn:
                plan.append({"j": j, "s": s, "binding": dr.get("binding"),
                             "range": dr.get("range"), "buffer_size": dr.get("buffer_size")})

        if len(offsets) != len(plan):
            anchor = plan[min(len(offsets), len(plan) - 1)] if plan else None
            self.add(i, bp, "DYNAMIC_OFFSET_ERROR",
                     set=anchor["s"] if anchor else first,
                     binding=anchor["binding"] if anchor else None, stages=[], cul=i)
            for p in plan:
                damaged.add(p["s"])

        for k, p in enumerate(plan):
            if k >= len(offsets):
                break
            off = offsets[k]
            problem = None
            if not isinstance(off, int) or isinstance(off, bool) or off < 0:
                problem = "bad"
            elif off % self.align != 0:
                problem = "align"
            elif off + p["range"] > p["buffer_size"]:
                problem = "bounds"
            if problem:
                damaged.add(p["s"])
                self.add(i, bp, "DYNAMIC_OFFSET_ERROR", set=p["s"], binding=p["binding"],
                         stages=[], cul=i)
                self.mark_disturbed(st["sets"][p["s"]], i)
            else:
                st["sets"][p["s"]]["offsets"] = st["sets"][p["s"]].get("offsets", {})
                st["sets"][p["s"]]["offsets"][p["binding"]] = off

        for k in range(len(plan), len(offsets)):
            self.add(i, bp, "DYNAMIC_OFFSET_ERROR", set=first + n - 1, binding=None,
                     stages=[], cul=i)

        for s in range(0, min(first, 8)):
            rec = st["sets"][s]
            if rec["state"] == "VALID" and not self.set_compat(rec["lay"], Lid, s):
                self.mark_disturbed(rec, i)

        for j in range(n):
            s = first + j
            if s >= 8:
                break
            if struct_ok[j] and s not in damaged:
                rec = st["sets"][s]
                rec["ds"] = batch[j]
                rec["lay"] = Lid
                rec["state"] = "VALID"
                rec["cul"] = -1

        for s in range(first + n, 8):
            rec = st["sets"][s]
            if rec["state"] == "VALID" and not self.set_compat(rec["lay"], Lid, s):
                self.mark_disturbed(rec, i)

    def _mutate_grid(self, grid, cmd, i):
        Lid = cmd.get("layout")
        for si in range(3):
            cell = grid[si]
            for b in range(self.pc):
                if cell[b]["v"]:
                    if not self.pc_compat(cell[b]["l"], Lid):
                        cell[b]["v"] = False
                        cell[b]["c"] = i
        off = cmd.get("offset", 0)
        size = cmd.get("size", 0)
        for b in range(off, off + size):
            if 0 <= b < self.pc:
                for stg in canon_stages(cmd.get("stages")):
                    c = grid[STAGE_ORDER[stg]][b]
                    c["v"] = True
                    c["l"] = Lid
                    c["c"] = -1

    def cmd_push(self, i, cmd):
        bp = cmd.get("bind_point", "GRAPHICS")
        if bp not in BP_LIST:
            bp = "GRAPHICS"
        st = self.st[bp]
        Lid = cmd.get("layout")
        L = self.pl.get(Lid)
        stages = canon_stages(cmd.get("stages"))
        off = cmd.get("offset")
        size = cmd.get("size")
        range_ok = False
        if L and stages and isinstance(off, int) and isinstance(size, int) \
                and not isinstance(off, bool) and not isinstance(size, bool) \
                and off >= 0 and size > 0 and off + size <= self.pc:
            for r in L.get("push_ranges", []):
                rs = canon_stages(r.get("stages"))
                if r.get("offset") <= off and off + size <= r.get("offset") + r.get("size") \
                        and all(s in rs for s in stages):
                    range_ok = True
                    break
        if not range_ok:
            br = [off, off + size] if isinstance(off, int) and isinstance(size, int) else None
            self.add(i, bp, "INVALID_COMMAND", br=br, stages=stages, cul=i)

        self._mutate_grid(st["push"], cmd, i)

        for s in range(8):
            rec = st["sets"][s]
            if rec["state"] == "VALID" and not self.pc_compat(rec["lay"], Lid):
                self.mark_disturbed(rec, i)

    def cmd_reset(self, i, cmd):
        bp = cmd.get("bind_point", "GRAPHICS")
        if bp not in BP_LIST:
            bp = "GRAPHICS"
        st = self.st[bp]
        st["pipe"] = None
        st["lay"] = None
        for s in range(8):
            st["sets"][s] = {"ds": None, "lay": None, "state": "UNBOUND", "cul": i}
        for si in range(3):
            for b in range(self.pc):
                c = st["push"][si][b]
                c["v"] = False
                c["l"] = None
                c["c"] = i

    def cmd_draw(self, i, cmd, bp):
        st = self.st[bp]
        if not st["pipe"]:
            self.add(i, bp, "NO_PIPELINE")
            return
        p = self.pipes.get(st["pipe"], {})
        cur = st["lay"]
        used_slots = set()
        for ub in p.get("used_bindings", []):
            s, b = ub.get("set"), ub.get("binding")
            stages = canon_stages(ub.get("stages"))
            if not isinstance(s, int) or s < 0 or s >= 8:
                self.add(i, bp, "INVALID_COMMAND", set=s, binding=b, stages=stages)
                continue
            used_slots.add(s)
            rec = st["sets"][s]
            if rec["state"] == "UNBOUND":
                self.add(i, bp, "SET_UNBOUND", set=s, binding=b, stages=stages, cul=rec["cul"])
            elif rec["state"] == "DISTURBED":
                self.add(i, bp, "SET_DISTURBED", set=s, binding=b, stages=stages, cul=rec["cul"])
            elif not self.set_compat(rec["lay"], cur, s):
                self.mark_disturbed(rec, i)
                self.add(i, bp, "SET_DISTURBED", set=s, binding=b, stages=stages, cul=i)

        for upr in p.get("used_push_ranges", []):
            o = upr.get("offset", 0)
            sz = upr.get("size", 0)
            stages = canon_stages(upr.get("stages"))
            run_start = -1
            run_end = -1
            run_cul = -1
            run_sig = None
            run_stages = None

            def flush():
                nonlocal run_start, run_end, run_cul, run_sig, run_stages
                if run_start >= 0:
                    self.add(i, bp, "PUSH_CONSTANT_INVALID",
                             br=[run_start, run_end], stages=run_stages, cul=run_cul)
                run_start = -1
                run_end = -1
                run_cul = -1
                run_sig = None
                run_stages = None

            for b in range(o, o + sz):
                fail = []
                culs = set()
                for stg in stages:
                    cell = st["push"][STAGE_ORDER[stg]][b] if 0 <= b < self.pc else None
                    bad = False
                    if b < 0 or b >= self.pc or cell is None:
                        bad = True
                    elif not cell["v"]:
                        bad = True
                    elif not self.pc_compat(cell["l"], cur):
                        bad = True
                    if bad:
                        fail.append(stg)
                        culs.add(cell["c"] if cell is not None else -1)
                if not fail:
                    flush()
                    continue
                cul = max(culs) if culs else -1
                sig = ",".join(fail)
                if run_start >= 0 and b == run_end and cul == run_cul and run_sig == sig:
                    run_end = b + 1
                else:
                    flush()
                    run_start, run_end = b, b + 1
                    run_cul = cul
                    run_sig = sig
                    run_stages = list(fail)
            flush()


# ----------------------------------------------------------------------
# 随机用例生成
# ----------------------------------------------------------------------

def make_base(rng):
    align = rng.choice([128, 256])
    pc = 128
    nsl = rng.randint(4, 10)
    sl = {}
    sl_ids = []
    for i in range(nsl):
        sid = f"SL_{i}"
        sl_ids.append(sid)
        bids = sorted(rng.sample(range(0, 4), rng.randint(1, 3)))
        bindings = []
        for b in bids:
            bindings.append({
                "binding": b,
                "type": rng.choice(TYPES),
                "count": rng.choice([1, 1, 2]),
                "stages": rng.choice(STAGE_SETS),
            })
        sl[sid] = {"bindings": bindings}

    npl = rng.randint(3, 8)
    pl = {}
    pl_ids = []
    for i in range(npl):
        pid = f"PL_{i}"
        pl_ids.append(pid)
        ns = rng.randint(1, 7)
        setids = [rng.choice(sl_ids) for _ in range(ns)]
        ranges = []
        off = 0
        for k in range(rng.randint(1, 3)):
            size = rng.choice([8, 16, 32])
            o = 0 if k == 0 else min(pc - size, off + rng.choice([0, 16]))
            ranges.append({"stages": rng.choice(STAGE_SETS), "offset": o, "size": size})
            off = o + size
        pl[pid] = {"set_layouts": setids, "push_ranges": ranges}

    npipes = rng.randint(npl, npl + 3)
    pipes = {}
    pids = []
    for i in range(npipes):
        pid = f"P_{i}"
        pids.append(pid)
        L = rng.choice(pl_ids)
        pld = pl[L]
        ub = []
        for _ in range(rng.randint(0, 3)):
            s = rng.randrange(len(pld["set_layouts"]))
            bd = rng.choice(sl[pld["set_layouts"][s]]["bindings"])
            ub.append({"set": s, "binding": bd["binding"], "stages": list(bd["stages"])})
        upr = []
        for r in rng.sample(pld["push_ranges"], rng.randint(0, min(2, len(pld["push_ranges"])))):
            upr.append({"stages": list(r["stages"]), "offset": r["offset"], "size": r["size"]})
        pipes[pid] = {
            "bind_point": rng.choice(BP_LIST), "layout": L,
            "used_bindings": ub, "used_push_ranges": upr,
        }

    ds = {}
    for sid in sl_ids:
        idx = sid.split("_")[1]
        dyn = []
        for b in sl[sid]["bindings"]:
            if b["type"] in ("UNIFORM_BUFFER_DYNAMIC", "STORAGE_BUFFER_DYNAMIC"):
                rsize = rng.choice([64, 128, 256])
                dyn.append({"binding": b["binding"], "range": rsize,
                            "buffer_size": rsize * rng.randint(2, 8)})
        ds[f"DS_{idx}"] = {"layout": sid, "dynamic_ranges": dyn}

    return {
        "min_offset_alignment": align,
        "push_constant_size": pc,
        "set_layouts": sl,
        "pipeline_layouts": pl,
        "pipelines": pipes,
        "descriptor_sets": ds,
    }, sl_ids, pl_ids, pids


def dyn_plan_for(base, batch):
    plan = []
    for ds_id in batch:
        d = base["descriptor_sets"].get(ds_id)
        if not d:
            continue
        for dr in sorted(d.get("dynamic_ranges", []), key=lambda x: x.get("binding", 0)):
            plan.append(dr)
    return plan


def make_commands(rng, base, sl_ids, pl_ids, pids):
    cmds = []
    m = rng.randint(24, 140)
    for _ in range(m):
        op = rng.choices(
            ["bind_pipeline", "bind_descriptor_sets", "push_constants", "draw", "dispatch", "reset_bind_point"],
            weights=[22, 24, 20, 14, 10, 8], k=1)[0]
        if op == "bind_pipeline":
            cmds.append({"op": op, "pipeline": rng.choice(pids)})
        elif op == "reset_bind_point":
            cmds.append({"op": op, "bind_point": rng.choice(BP_LIST)})
        elif op == "push_constants":
            L = rng.choice(pl_ids)
            r = rng.choice(base["pipeline_layouts"][L]["push_ranges"])
            cmds.append({"op": op, "bind_point": rng.choice(BP_LIST), "layout": L,
                         "stages": list(r["stages"]), "offset": r["offset"], "size": r["size"]})
        elif op in ("draw", "dispatch"):
            cmds.append({"op": op})
        else:
            bp = rng.choice(BP_LIST)
            L = rng.choice(pl_ids)
            Ld = base["pipeline_layouts"][L]
            first = rng.randint(0, 2)
            maxn = len(Ld["set_layouts"]) - first
            if maxn <= 0:
                first = 0
                maxn = len(Ld["set_layouts"])
            n = rng.randint(1, max(1, min(3, maxn)))
            target_sl = Ld["set_layouts"][first:first + n]
            batch = [f"DS_{sid.split('_')[1]}" for sid in target_sl]
            # 少量结构错配：把其中一个 DS 换成别的布局
            if rng.random() < 0.12 and len(sl_ids) > 1:
                j = rng.randrange(n)
                other = rng.choice([s for s in sl_ids if s != target_sl[j]])
                batch[j] = f"DS_{other.split('_')[1]}"
            plan = dyn_plan_for(base, batch)
            mode = rng.choices(["ok", "align", "bounds", "negative", "count"],
                               weights=[62, 12, 10, 6, 10], k=1)[0]
            offsets = []
            align = base["min_offset_alignment"]
            for k, dr in enumerate(plan):
                rsize, buf = dr["range"], dr["buffer_size"]
                maxm = max(1, (buf - rsize) // align)
                off = align * rng.randint(1, maxm)
                offsets.append(off)
            if mode == "align" and offsets:
                k = rng.randrange(len(offsets))
                offsets[k] = offsets[k] + rng.choice([1, 7, 13])
            elif mode == "bounds" and plan:
                k = rng.randrange(len(plan))
                dr = plan[k]
                offsets[k] = (dr["buffer_size"] // align + 1) * align
            elif mode == "negative" and offsets:
                k = rng.randrange(len(offsets))
                offsets[k] = -rng.randint(1, 512)
            elif mode == "count":
                if rng.random() < 0.5 and offsets:
                    offsets.pop(rng.randrange(len(offsets)))
                else:
                    offsets.append(align * rng.randint(1, 4))
            cmds.append({"op": op, "bind_point": bp, "layout": L, "first_set": first,
                         "sets": batch, "dynamic_offsets": offsets})
    return cmds


def main():
    rng = random.Random(20261207)
    cases = []

    # 1) 题给样例（金标准）：Python 预言机必须复现两条 cmd=11 SET_DISTURBED culprit=9
    sample = load_shipped_sample()
    exp_sample = Oracle(sample).run()
    golden = [
        {"cmd_index": 11, "bind_point": "GRAPHICS", "kind": "SET_DISTURBED",
         "set": 0, "binding": 0, "byte_range": None, "stages": ["VERTEX"], "culprit_cmd": 9},
        {"cmd_index": 11, "bind_point": "GRAPHICS", "kind": "SET_DISTURBED",
         "set": 1, "binding": 0, "byte_range": None, "stages": ["FRAGMENT"], "culprit_cmd": 9},
    ]
    if exp_sample != golden:
        print("Python oracle 样例金标准不符：")
        print(json.dumps(exp_sample, ensure_ascii=False, indent=2))
        sys.exit(1)
    cases.append({"name": "shipped_sample_golden", "input": sample, "expected": exp_sample})
    print(f"[ok] shipped sample golden: {len(exp_sample)} violations")

    # 2) 随机差分用例
    N = 90
    for ci in range(N):
        base, sl_ids, pl_ids, pids = make_base(rng)
        base["commands"] = make_commands(rng, base, sl_ids, pl_ids, pids)
        expected = Oracle(base).run()
        cases.append({"name": f"rand_{ci:03d}", "input": base, "expected": expected})

    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(cases, f, ensure_ascii=False)
    total_rows = sum(len(c["expected"]) for c in cases)
    print(f"[ok] wrote {len(cases)} cases ({total_rows} oracle rows) -> {OUT}")


if __name__ == "__main__":
    main()
