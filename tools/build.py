#!/usr/bin/env python3
"""把 src/page.html + src/core.mjs + src/app.js + 示例数据打包成单文件 dist/abx-balance-auditor.html。"""
import base64
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = ROOT / "src"
OUT = ROOT / "dist" / "abx-balance-auditor.html"


def read_text(name: str) -> str:
    return (SRC / name).read_text(encoding="utf-8")


def main() -> int:
    page = read_text("page.html")
    core = read_text("core.mjs")
    app = read_text("app.js")

    # core.mjs 的 export 关键字在 <script> 里不能保留，去掉
    core_inline = "\n".join(
        line.replace("export ", "", 1) if line.startswith("export ") else line
        for line in core.splitlines()
    )
    # app 用到 core 的符号，去掉 import 语句（本来也没有）
    if "import " in "\n".join(app.splitlines()[:12]):
        app = "\n".join(l for l in app.splitlines() if not l.startswith("import "))

    sample = json.loads((SRC / "data" / "sample-trials.json").read_text(encoding="utf-8"))
    app = app.replace("__SAMPLE__", json.dumps(sample, ensure_ascii=False, separators=(",", ":")))

    audio_a = base64.b64encode((SRC / "data" / "audio" / "A.wav").read_bytes()).decode("ascii")
    audio_b = base64.b64encode((SRC / "data" / "audio" / "B.wav").read_bytes()).decode("ascii")

    html = page
    for token, value in (("AUDIO_A_B64", audio_a), ("AUDIO_B_B64", audio_b)):
        if token not in html:
            print(f"missing token {token}", file=sys.stderr)
            return 1
        html = html.replace(token, value)
    if "/* __CORE__ */" not in html or "/* __APP__ */" not in html:
        print("missing script markers", file=sys.stderr)
        return 1
    html = html.replace("/* __CORE__ */", core_inline, 1)
    html = html.replace("/* __APP__ */", app, 1)

    if "__SAMPLE__" in html or "AUDIO_" in html:
        print("unreplaced placeholder remains", file=sys.stderr)
        return 1
    OUT.parent.mkdir(exist_ok=True)
    OUT.write_text(html, encoding="utf-8")
    print(f"wrote {OUT} ({len(html.encode('utf-8'))} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
