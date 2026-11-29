#!/usr/bin/env python3
"""Build web/index.html: inline the engine and the UI into one module script.

The page must ship as a single file (some artifact viewers block fetching
sibling modules), so ``src/aquarium_engine.js`` and ``web/ui.js`` are both
embedded in the template's module script.
"""

from __future__ import annotations

import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
ENGINE = ROOT / "src" / "aquarium_engine.js"
UI = ROOT / "web" / "ui.js"
TEMPLATE = ROOT / "web" / "template.html"
OUTPUT = ROOT / "web" / "index.html"

ENGINE_PLACEHOLDER = "/*__ENGINE_SOURCE__*/"
UI_PLACEHOLDER = "/*__UI_SOURCE__*/"


def _strip_module_exports(source: str) -> str:
    """Turn the ES module engine into plain statements for a shared scope."""
    out = []
    for line in source.splitlines():
        stripped = line.strip()
        if stripped.startswith("export {"):
            continue
        if stripped.startswith("export default"):
            continue
        if line.startswith("export class "):
            line = line[len("export "):]
        elif line.startswith("export function "):
            line = line[len("export "):]
        elif line.startswith("export const "):
            line = line[len("export "):]
        out.append(line)
    return "\n".join(out)


def main() -> int:
    template = TEMPLATE.read_text(encoding="utf-8")
    for ph in (ENGINE_PLACEHOLDER, UI_PLACEHOLDER):
        if ph not in template:
            print(f"placeholder {ph!r} missing from {TEMPLATE}", file=sys.stderr)
            return 1
    engine = _strip_module_exports(ENGINE.read_text(encoding="utf-8"))
    ui = UI.read_text(encoding="utf-8")
    html = template.replace(ENGINE_PLACEHOLDER, engine).replace(UI_PLACEHOLDER, ui)
    OUTPUT.write_text(html, encoding="utf-8")
    print(f"wrote {OUTPUT} ({len(html.encode('utf-8'))} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
