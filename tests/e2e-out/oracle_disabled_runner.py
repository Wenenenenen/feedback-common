
import json, sys
sys.path.insert(0, "/home/wendy/jianzhi/feedback-tasks/masking-bit-auditor/tests")
import reference_oracle as ro
params = json.load(open("/home/wendy/jianzhi/feedback-tasks/masking-bit-auditor/samples/params.json", encoding='utf-8'))
rate, samples = ro.read_wav("/home/wendy/jianzhi/feedback-tasks/masking-bit-auditor/samples/tone_noise_sample.wav")
params['sample_rate'] = rate
export, debug = ro.analyze_track(samples, params, budget=1024,
                                 disabled_by_frame={0: ['tonal@11']}, with_curves=False)
json.dump({'export': export, 'debug': debug}, open("/home/wendy/jianzhi/feedback-tasks/masking-bit-auditor/tests/e2e-out/oracle-disabled.json", 'w', encoding='utf-8'), ensure_ascii=False)
print('disabled oracle ok')
