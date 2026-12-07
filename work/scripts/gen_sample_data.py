import base64, json, pathlib
root = pathlib.Path('/home/wendy/jianzhi/feedback-tasks/anamorphic-safe-insert')
cfg = (root/'samples/clean-window/delivery.json').read_text(encoding='utf-8')
ppm = (root/'samples/clean-window/master.ppm').read_bytes()
b64 = base64.b64encode(ppm).decode('ascii')
obj = {'config': json.loads(cfg), 'ppmBase64': b64,
       'source': 'samples/clean-window-cases.zip 内嵌副本（delivery.json + master.ppm）'}
out = '/* 自动生成：内置样例 clean-window-cases（由 samples/clean-window/ 生成，勿手改） */\n'
out += '(function (global) {\n'
out += '  \'use strict\';\n'
out += '  global.SAMPLE_CASE = ' + json.dumps(obj, ensure_ascii=False, separators=(',', ':')) + ';\n'
out += '  if (typeof module !== \'undefined\' && module.exports) module.exports = global.SAMPLE_CASE;\n'
out += '})(typeof globalThis !== \'undefined\' ? globalThis : this);\n'
(root/'js/sample-data.js').write_text(out, encoding='utf-8')
print('wrote js/sample-data.js', len(out), 'bytes; ppm b64 len', len(b64))
