// 演练器的“机器”模型：当前包（磁盘）、一块备用区、进度日志。
// 约束：
//   - 执行阶段只允许读写磁盘块、备用区、进度日志（计划由引擎读取，不经过本机）。
//   - 日志只存元数据（块号、哈希、序号），任何块内容都不进日志。
//   - 备用区同时只允许持有一块：占用时不能再写，释放后才能复用。

export class MachineError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "MachineError";
    this.code = code;
  }
}

export class Machine {
  constructor({ disk, blockSize, spare = null, spareSha256 = null, log = [] }) {
    this.disk = disk;
    this.blockSize = blockSize;
    this.blockCount = disk.length / blockSize;
    this.spare = spare; // Uint8Array | null
    this.spareSha256 = spareSha256; // 备用块内容哈希（元数据，不是内容本身）
    this.log = log;
    // 审计轨迹：只记录动作类型与块号，不记录内容，供测试核对“不读已改写源”。
    // eventSeq 单调递增，独立于日志条数，避免 spill 后 log 增长干扰先后比较。
    this.audit = [];
    this.eventSeq = 0;
    // 审计分段：执行期动作进当前段；reconcile 的校验读取另起一段，不污染执行期审计。
    this.auditSegments = [this.audit];
  }

  // 恢复对账时调用：此后的读写只进新审计段，执行期“不读已改写源”的结论不受影响。
  beginAuditSegment() {
    this.audit = [];
    this.auditSegments.push(this.audit);
  }

  get executionAudit() {
    return this.auditSegments[0];
  }

  static fromOld(oldBytes, blockSize) {
    if (oldBytes.length % blockSize !== 0) {
      throw new MachineError("BAD_SIZE", "旧包长度不是整块");
    }
    return new Machine({ disk: new Uint8Array(oldBytes), blockSize });
  }

  readBlock(i) {
    this._checkIndex(i);
    this.audit.push({ op: "read", block: i, eventSeq: this.eventSeq++ });
    // 返回副本，避免调用方绕过 writeBlock 直接改磁盘。
    return this.disk.slice(i * this.blockSize, (i + 1) * this.blockSize);
  }

  // 校验/对账专用读取：不进执行期审计（审计只约束真实执行动作的读写顺序）。
  peekBlock(i) {
    this._checkIndex(i);
    return this.disk.slice(i * this.blockSize, (i + 1) * this.blockSize);
  }

  writeBlock(i, data) {
    this._checkIndex(i);
    if (data.length !== this.blockSize) {
      throw new MachineError("BAD_SIZE", "写入块长度必须等于块大小");
    }
    this.disk.set(data, i * this.blockSize);
    this.audit.push({ op: "write", block: i, eventSeq: this.eventSeq++ });
  }

  writeSpare(data) {
    if (this.spare !== null) {
      throw new MachineError("SPARE_BUSY", "备用区已占用，必须先释放");
    }
    if (data.length !== this.blockSize) {
      throw new MachineError("BAD_SIZE", "备用块长度必须等于块大小");
    }
    this.spare = new Uint8Array(data);
    this.audit.push({ op: "writeSpare", eventSeq: this.eventSeq++ });
  }

  readSpare() {
    if (this.spare === null) {
      throw new MachineError("SPARE_EMPTY", "备用区为空，无法读取");
    }
    this.audit.push({ op: "readSpare", eventSeq: this.eventSeq++ });
    return this.spare.slice();
  }

  peekSpare() {
    if (this.spare === null) {
      throw new MachineError("SPARE_EMPTY", "备用区为空，无法读取");
    }
    return this.spare.slice();
  }

  releaseSpare() {
    if (this.spare === null) {
      throw new MachineError("SPARE_EMPTY", "备用区本就为空，不能重复释放");
    }
    this.spare = null;
    this.spareSha256 = null;
    this.audit.push({ op: "release", eventSeq: this.eventSeq++ });
  }

  appendLog(record) {
    this.log.push(record);
  }

  get spareOccupied() {
    return this.spare !== null;
  }

  _checkIndex(i) {
    if (!Number.isInteger(i) || i < 0 || i >= this.blockCount) {
      throw new MachineError("BAD_INDEX", `块号越界: ${i}`);
    }
  }
}
