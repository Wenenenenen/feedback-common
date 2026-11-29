"""Run the full verification suite: semantics, fuzz, and JS/Python parity."""

from __future__ import annotations

import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent


def run(cmd):
    print(f"$ {' '.join(cmd)}")
    result = subprocess.run(cmd, cwd=ROOT)
    if result.returncode != 0:
        raise SystemExit(result.returncode)


def main():
    py = sys.executable
    run([py, "-I", "test/semantics.py"])
    run([py, "-I", "test/fuzz.py", "3000"])
    tmp = "/tmp/aquarium-js-cases.json"
    run([py, "-I", "test/gen_js_cases.py", "600", tmp])
    run(["node", "test/js_compare.mjs", tmp])
    print("\nall checks passed")


if __name__ == "__main__":
    main()
