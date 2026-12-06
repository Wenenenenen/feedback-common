/*
 * config.js — 编码配置解析与校验（spec.md §1）。
 * 纯逻辑、无 DOM 依赖。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.IntraConfig = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  class ConfigError extends Error {
    constructor(message, issues) {
      super(message);
      this.name = 'ConfigError';
      this.issues = Array.isArray(issues) ? issues : [message];
    }
  }

  const MODE_RE = /^(\d+),(\d+)$/;

  /** qp -> 量化步长（spec §1）。qp==0 无损（qstep 记 1）。 */
  function qstepForQP(qp) {
    if (qp === 0) return 1;
    const raw = Math.pow(2, (qp - 4) / 6.0) * 4 + 0.5;
    return Math.max(1, Math.floor(raw));
  }

  function isNonNegInt(v) {
    return typeof v === 'number' && Number.isInteger(v) && v >= 0;
  }

  /**
   * 校验并规范化配置。
   * @param {object|string} input 配置对象或 JSON 文本
   * @param {number} width 图像宽（4 的倍数即可，调用方已保证 16 倍数）
   * @param {number} height 图像高
   * @returns {{qp:number,lambda:number,mbSlices:number[],locked:Map<string,number>,raw:object}}
   */
  function normalizeConfig(input, width, height) {
    let cfg = input;
    if (typeof input === 'string') {
      try {
        cfg = JSON.parse(input);
      } catch (e) {
        throw new ConfigError('配置 JSON 解析失败：' + e.message);
      }
    }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
      throw new ConfigError('配置必须是 JSON 对象，包含 qp / lambda / mb_slices');
    }

    const issues = [];

    // qp: 整数 0..51
    let qp = cfg.qp;
    if (!Number.isInteger(qp) || qp < 0 || qp > 51) {
      issues.push(`qp 必须是 0..51 的整数，收到 ${JSON.stringify(cfg.qp)}`);
      qp = 22; // 兜底，下面若有 issue 会整体拒绝
    }

    // lambda: 非负整数
    let lambda = cfg.lambda;
    if (!isNonNegInt(lambda)) {
      issues.push(`lambda 必须是非负整数，收到 ${JSON.stringify(cfg.lambda)}`);
      lambda = 0;
    }

    const mbW = width / 16;
    const mbH = height / 16;
    const mbCount = mbW * mbH;
    let mbSlices = cfg.mb_slices;
    if (!Array.isArray(mbSlices) || mbSlices.length !== mbCount) {
      issues.push(
        `mb_slices 长度必须为 (W/16)*(H/16)=${mbCount}（当前 ${Array.isArray(mbSlices) ? mbSlices.length : '非数组'}）`
      );
      mbSlices = new Array(mbCount).fill(0);
    } else {
      for (let i = 0; i < mbSlices.length; i++) {
        const s = mbSlices[i];
        if (!Number.isInteger(s) || s < 0) {
          issues.push(`mb_slices[${i}]（宏块 mby=${Math.floor(i / mbW)}, mbx=${i % mbW}）必须是非负整数 Slice ID，收到 ${JSON.stringify(s)}`);
          mbSlices[i] = 0;
        }
      }
    }

    // locked_modes: 可选
    const locked = new Map();
    if (cfg.locked_modes !== undefined && cfg.locked_modes !== null) {
      if (typeof cfg.locked_modes !== 'object' || Array.isArray(cfg.locked_modes)) {
        issues.push('locked_modes 必须是对象，键为 "bx,by"，值为模式号 0..8');
      } else {
        const nBX = width / 4;
        const nBY = height / 4;
        for (const key of Object.keys(cfg.locked_modes)) {
          const m = MODE_RE.exec(key);
          if (!m) {
            issues.push(`locked_modes 键 "${key}" 格式应为 "bx,by"（两个非负整数）`);
            continue;
          }
          const bx = parseInt(m[1], 10);
          const by = parseInt(m[2], 10);
          if (bx < 0 || bx >= nBX || by < 0 || by >= nBY) {
            issues.push(`锁定键 "${key}" 越界：块坐标范围 bx 0..${nBX - 1}, by 0..${nBY - 1}`);
            continue;
          }
          const mode = cfg.locked_modes[key];
          if (!Number.isInteger(mode) || mode < 0 || mode > 8) {
            issues.push(`块 (${bx},${by}) 的锁定模式必须是 0..8 的整数，收到 ${JSON.stringify(mode)}`);
            continue;
          }
          locked.set(`${bx},${by}`, mode);
        }
      }
    }

    if (issues.length) {
      throw new ConfigError('配置校验失败：\n- ' + issues.join('\n- '), issues);
    }

    return { qp, lambda, mbSlices: mbSlices.slice(), locked, raw: cfg };
  }

  /** 从配置中出现的 Slice ID 生成有序色板（按数值升序）。 */
  function sliceIds(mbSlices) {
    return Array.from(new Set(mbSlices)).sort((a, b) => a - b);
  }

  return { ConfigError, normalizeConfig, qstepForQP, sliceIds, isNonNegInt };
});
