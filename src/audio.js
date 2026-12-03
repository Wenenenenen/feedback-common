// 音频：解析同包可选的单声道 16 位 16kHz WAV，提供解码后的 PCM、
// 波形降采样（每像素 min/max 包络）与播放控制。
export const FRAME_SAMPLES = 160; // 每帧 160 采样
export const SAMPLE_RATE = 16000;
export const FRAME_SECONDS = FRAME_SAMPLES / SAMPLE_RATE; // 0.01

export function parseWav(buffer) {
  const dv = new DataView(buffer);
  const readStr = (off, len) => String.fromCharCode(...new Uint8Array(buffer, off, len));
  if (readStr(0, 4) !== 'RIFF' || readStr(8, 4) !== 'WAVE') {
    throw new Error('不是合法的 WAV 文件');
  }
  let off = 12;
  let fmt = null;
  let pcm = null;
  while (off + 8 <= buffer.byteLength) {
    const id = readStr(off, 4);
    const size = dv.getUint32(off + 4, true);
    const dataOff = off + 8;
    if (id === 'fmt ') {
      fmt = {
        audioFormat: dv.getUint16(dataOff, true),
        channels: dv.getUint16(dataOff + 2, true),
        sampleRate: dv.getUint32(dataOff + 4, true),
        bitsPerSample: dv.getUint16(dataOff + 14, true),
      };
    } else if (id === 'data') {
      pcm = new DataView(buffer, dataOff, size);
    }
    off = dataOff + size + (size & 1); // 区块偶数字节对齐
  }
  if (!fmt || !pcm) throw new Error('WAV 缺少 fmt/data 区块');
  if (fmt.audioFormat !== 1) throw new Error('仅支持未压缩 PCM WAV');
  if (fmt.bitsPerSample !== 16) throw new Error('仅支持 16 位 WAV');
  if (fmt.channels !== 1) throw new Error('仅支持单声道 WAV');
  if (fmt.sampleRate !== SAMPLE_RATE) throw new Error('仅支持 16kHz WAV');

  const n = pcm.byteLength / 2;
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i++) samples[i] = pcm.getInt16(i * 2, true) / 32768;
  return { samples, sampleRate: fmt.sampleRate, frames: Math.ceil(n / FRAME_SAMPLES) };
}

// 按显示宽度把整段 PCM 降采样成每像素 [min,max] 包络，避免逐采样绘制。
export function buildEnvelope(samples, width) {
  const mins = new Float32Array(width);
  const maxs = new Float32Array(width);
  const n = samples.length;
  const per = n / width;
  for (let x = 0; x < width; x++) {
    const a = Math.floor(x * per);
    const b = Math.max(a + 1, Math.floor((x + 1) * per));
    let mn = Infinity;
    let mx = -Infinity;
    for (let i = a; i < b && i < n; i++) {
      const v = samples[i];
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    mins[x] = mn === Infinity ? 0 : mn;
    maxs[x] = mx === -Infinity ? 0 : mx;
  }
  return { mins, maxs };
}

export class AudioPlayer {
  constructor() {
    this.ctx = null;
    this.buffer = null;
    this.source = null;
    this.startedAt = 0;
    this.offset = 0;
    this.playing = false;
    this.onTime = null;
    this._raf = 0;
  }

  load(samples, sampleRate) {
    this.stop();
    this.ensureCtx();
    const buf = this.ctx.createBuffer(1, samples.length, sampleRate);
    buf.copyToChannel(samples, 0);
    this.buffer = buf;
    this.offset = 0;
  }

  ensureCtx() {
    if (!this.ctx) this.ctx = new (window.AudioContext || window.webkitAudioContext)();
  }

  get currentTime() {
    if (this.playing) return this.offset + (this.ctx.currentTime - this.startedAt);
    return this.offset;
  }

  async play() {
    if (!this.buffer || this.playing) return;
    this.ensureCtx();
    await this.ctx.resume();
    const src = this.ctx.createBufferSource();
    src.buffer = this.buffer;
    src.onended = () => {
      if (this.source === src) {
        this.playing = false;
        this.offset = Math.min(this.offset, this.buffer.duration);
      }
    };
    src.connect(this.ctx.destination);
    src.start(0, this.offset);
    this.source = src;
    this.startedAt = this.ctx.currentTime;
    this.playing = true;
    const tick = () => {
      if (!this.playing) return;
      if (this.onTime) this.onTime(this.currentTime);
      this._raf = requestAnimationFrame(tick);
    };
    this._raf = requestAnimationFrame(tick);
  }

  pause() {
    if (!this.playing) return;
    this.offset = this.currentTime;
    this.playing = false;
    cancelAnimationFrame(this._raf);
    if (this.source) {
      try { this.source.stop(); } catch { /* 已停止 */ }
      this.source = null;
    }
  }

  stop() {
    this.pause();
    this.offset = 0;
    if (this.onTime) this.onTime(0);
  }

  seek(seconds) {
    const wasPlaying = this.playing;
    this.pause();
    this.offset = Math.max(0, Math.min(seconds, this.buffer ? this.buffer.duration : seconds));
    if (this.onTime) this.onTime(this.offset);
    if (wasPlaying) this.play();
  }
}
