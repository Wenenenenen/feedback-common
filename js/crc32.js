/* CRC-32 (IEEE 802.3, reflected poly 0xEDB88320), table-driven, no deps. */
var VC = globalThis.VC || (globalThis.VC = {});

(function (NS) {
  const TABLE = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    TABLE[n] = c >>> 0;
  }

  function crc32(buf, start = 0, end = buf.length) {
    let crc = 0xFFFFFFFF;
    for (let i = start; i < end; i++) crc = TABLE[(crc ^ buf[i]) & 0xFF] ^ (crc >>> 8);
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  NS.crc32 = crc32;
})(VC);

if (typeof module !== "undefined" && module.exports) module.exports = VC;
