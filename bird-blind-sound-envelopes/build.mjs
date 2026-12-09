import fs from 'node:fs';
import path from 'node:path';

// 构建发布目录：
//   dist/index.html, dist/app.js        —— 页面
//   dist/data/<i>.bin                    —— 第 i 段原始 PCM（4096 个 int16，8000Hz 单声道，8192 B）
//   dist/data/envelopes.bin              —— 48 段波形摘要（16 B 头 + 48×32 个 uint16 区间峰值 = 3088 B）
// 页面展开波形册时只拉取 envelopes.bin；<i>.bin 仅在首次试听第 i 段时按需请求。

fs.mkdirSync('dist/data', { recursive: true });
for (const f of ['index.html', 'app.js']) {
  fs.copyFileSync(path.join('src', f), path.join('dist', f));
}

const MAX = 48;          // 最大声段数
const BUCKETS = 32;      // 每段等长区间数
const BUCKET_SAMPLES = 128; // 每区间采样数（32 × 128 = 4096）
const SAMPLES = BUCKETS * BUCKET_SAMPLES;
const SAMPLE_RATE = 8000;
const HEADER_SIZE = 16;

const summaryRows = [];

for (let i = 1; i <= MAX; i++) {
  // 与任务初始素材完全一致的合成公式，保证原声可被独立复核。
  const pcm = Buffer.alloc(SAMPLES * 2);
  for (let j = 0; j < SAMPLES; j++) {
    const value = Math.round(
      Math.sin(j * (0.1 + i / 300)) * (((Math.floor(j / BUCKET_SAMPLES) + i) % BUCKETS) + 1) * 750,
    );
    pcm.writeInt16LE(value, j * 2);
  }
  fs.writeFileSync(path.join('dist', 'data', `${i}.bin`), pcm);

  // 由同一份 PCM 计算 32 个等长区间的绝对峰值（16 位无符号），作为波形摘要。
  const peaks = new Uint16Array(BUCKETS);
  for (let k = 0; k < BUCKETS; k++) {
    let peak = 0;
    for (let j = k * BUCKET_SAMPLES; j < (k + 1) * BUCKET_SAMPLES; j++) {
      const amplitude = Math.abs(pcm.readInt16LE(j * 2));
      if (amplitude > peak) peak = amplitude;
    }
    peaks[k] = peak;
  }
  summaryRows.push(Buffer.from(peaks.buffer));
}

// 摘要二进制格式（小端）：
//   0..3   魔数 "BEN1"
//   4..5   格式版本 uint16 = 1
//   6..7   声段数 uint16 = 48
//   8..9   每段区间数 uint16 = 32
//   10..11 采样率 uint16 = 8000
//   12..13 每段采样数 uint16 = 4096
//   14..15 保留 uint16 = 0
//   16..   48 × 32 × uint16LE 峰值（共 3072 B）
const header = Buffer.alloc(HEADER_SIZE);
header.write('BEN1', 0, 'ascii');
header.writeUInt16LE(1, 4);
header.writeUInt16LE(MAX, 6);
header.writeUInt16LE(BUCKETS, 8);
header.writeUInt16LE(SAMPLE_RATE, 10);
header.writeUInt16LE(SAMPLES, 12);
header.writeUInt16LE(0, 14);

const summary = Buffer.concat([header, ...summaryRows]);
fs.writeFileSync(path.join('dist', 'data', 'envelopes.bin'), summary);

console.log(
  `build ok: ${MAX} 段原声 ${MAX * SAMPLES * 2} B（按需加载）；` +
  `envelopes.bin ${summary.length} B（峰值正文 ${MAX * BUCKETS * 2} B，上限 8192 B）`,
);
