/* file:// 协议下 fetch 同目录 JSON 会被 CORS 拦截，此内联副本用于兜底 */
window.MV_SAMPLE_FALLBACK = {
  flags: ['fog', 'normal'],
  slots: 2,
  forbidden: [],
  varyings: [
    { name: 'uv', width: 2, interpolation: 'smooth', pin: 0 },
    { name: 'fogcoord', width: 1, interpolation: 'smooth', on: ['fog'], off: ['normal'] },
    { name: 'normaldir', width: 3, interpolation: 'smooth', on: ['normal'] }
  ]
};
