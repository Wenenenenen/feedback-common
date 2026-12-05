#!/usr/bin/env bash
# 从提交的 samples/return-mix-cases.zip 重新生成全部派生制品：
#   work/extracted/                 解包目录（gitignore，供 oracle / 打包脚本读取）
#   tests/fixtures/real/            Python 参考实现的 s16/WAV/audit 基准
#   js/case-data.js                 页面内置案例（base64 内嵌 WAV，file:// 也能开）
#   work/browser-cases/             浏览器 E2E 用的 AP1/AP2 合成案例
set -euo pipefail
cd "$(dirname "$0")/.."

mkdir -p work/extracted work/browser-cases
python3 -I - <<'PY'
import zipfile
zipfile.ZipFile('samples/return-mix-cases.zip').extractall('work/extracted')
print('extracted samples/return-mix-cases.zip -> work/extracted')
PY

python3 -I tools/reference_mix.py --case-dir work/extracted --out tests/fixtures/real
python3 -I tools/build_case_data.py --case-dir work/extracted --out js/case-data.js
python3 -I tools/make_synth_cases.py --out work/browser-cases
echo 'regen complete'
