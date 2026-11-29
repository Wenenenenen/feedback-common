"""Command-line batch runner for the aquarium idle engine.

Usage:
    python3 -I aquarium_engine.py <input.json> [output.json]

Reads a document (the format of samples/aquarium-idle.json), settles the
queries with the jump engine and writes exact results as JSON.  All integers in
the output are decimal strings, so nothing loses low digits.
"""

from __future__ import annotations

import json
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import aquarium_engine


def main(argv):
    if len(argv) not in (2, 3):
        print("usage: aquarium_engine.py <input.json> [output.json]", file=sys.stderr)
        return 2
    with open(argv[1], "r", encoding="utf-8") as fh:
        document = json.load(fh)
    try:
        result = aquarium_engine.solve_document(document)
    except aquarium_engine.InputError as exc:
        print(json.dumps({"error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 1
    text = json.dumps(
        aquarium_engine._stringify(result), ensure_ascii=False, indent=2
    )
    if len(argv) == 3:
        with open(argv[2], "w", encoding="utf-8") as fh:
            fh.write(text + "\n")
    else:
        print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
