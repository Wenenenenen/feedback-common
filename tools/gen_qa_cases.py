#!/usr/bin/env python3
"""Generate small QA case zips for the browser Playwright check.

Outputs (under work/analysis/qa-cases/):
  case-singular.zip  : one segment whose calibration sees a single phase row
                       -> rank deficient -> segment must be flagged and kept
  case-multiseg.zip  : two independent ok segments with an unlocked gap;
                       each fits its own coefficients; gap frames pass through
These are synthetic, self-consistent cases (not the untrusted sample package).
"""
import json
import os
import wave
import zipfile
import array
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BASIS = json.load(open(os.path.join(ROOT, 'tests', 'fixtures', 'reference-sample.json'), encoding='utf-8'))['basis']
OUT = os.path.join(ROOT, 'work', 'analysis', 'qa-cases')
os.makedirs(OUT, exist_ok=True)


def write_wav(path, samples, sr=8000):
    a = array.array('h', [int(max(-32768, min(32767, v))) for v in samples])
    with wave.open(path, 'wb') as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr)
        w.writeframes(a.tobytes())


def make_zip(zip_path, wav_path, ref):
    with zipfile.ZipFile(zip_path, 'w', zipfile.ZIP_DEFLATED) as z:
        z.write(wav_path, 'transfer.wav')
        z.writestr('reference.json', json.dumps(ref, ensure_ascii=False))


def gen_singular():
    n = 800
    phase = [0] * n  # every frame selects basis row 0 -> all design rows identical
    samples = [1012] * n  # constant code; even with DC only it is one column
    wav_path = os.path.join(OUT, 'singular.wav')
    write_wav(wav_path, samples)
    ref = {
        'basis': BASIS,
        'phase': phase,
        'harmonics': 2,
        'segments': [{'start': 0, 'end': n, 'fade': 40, 'calibration': [[0, 200]]}],
    }
    zp = os.path.join(OUT, 'case-singular.zip')
    make_zip(zp, wav_path, ref)
    print('wrote', zp)


def gen_multiseg():
    n = 1600
    phase = [int(i // 10) % 16 for i in range(n)]
    samples = []
    for k in range(n):
        row = BASIS[phase[k]]
        v = 123  # background
        if k < 400:                      # segment A: h1cos coefficient 1 (raw basis units)
            v += 1 * row[0]
        elif 600 <= k < 1200:           # segment B: h2sin coefficient 2
            v += 2 * row[3]
        samples.append(v)
    wav_path = os.path.join(OUT, 'multiseg.wav')
    write_wav(wav_path, samples)
    ref = {
        'basis': BASIS,
        'phase': phase,
        'harmonics': 2,
        'segments': [
            {'start': 0, 'end': 400, 'fade': 0, 'calibration': [[0, 400]]},
            {'start': 600, 'end': 1200, 'fade': 0, 'calibration': [[600, 1200]]},
        ],
    }
    zp = os.path.join(OUT, 'case-multiseg.zip')
    make_zip(zp, wav_path, ref)
    print('wrote', zp)


if __name__ == '__main__':
    gen_singular()
    gen_multiseg()
