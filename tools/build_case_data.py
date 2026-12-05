#!/usr/bin/env python3
"""把解包后的案例目录打包成 js/case-data.js（浏览器离线打开 index.html 即有完整工作态）。

用法：python3 -I tools/build_case_data.py --case-dir work/extracted --out js/case-data.js
只读取 --case-dir 下的 case.json 与其中引用的 wav，输出 window.RETURN_MIX_CASE。
"""
from __future__ import annotations

import argparse
import base64
import json
from pathlib import Path


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--case-dir", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    case_dir = Path(args.case_dir)
    case = json.loads((case_dir / "case.json").read_text(encoding="utf-8"))
    wavs = {}
    for src in case["sources"]:
        p = case_dir / src["file"]
        wavs[src["file"]] = base64.b64encode(p.read_bytes()).decode("ascii")

    payload = json.dumps({"case": case, "wavs": wavs}, ensure_ascii=False, indent=2)
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    header = (
        "/* 自动生成，请勿手改。\n"
        " * 来源：samples/return-mix-cases.zip 解包目录（case.json + 48kHz mono PCM16 wav）。\n"
        " * 由 tools/build_case_data.py 生成；页面默认加载该内置案例，也可导入其它包。\n"
        " */\n"
        "(function (root) {\n"
        "  root.RETURN_MIX_CASE = "
    )
    footer = ";\n})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this));\n"
    out.write_text(header + payload + footer, encoding="utf-8")
    print(f"wrote {out} ({out.stat().st_size} bytes), wavs={list(wavs)}")


if __name__ == "__main__":
    main()
