/*
 * CraftReceiptEngine —— 游戏工单签发 / 封存 / 撤回复核引擎
 * 纯逻辑、无 DOM 依赖，浏览器与 Node 均可加载。
 *
 * 核心规则：
 *  - 按事件文件顺序处理，批次余额为非负整数，领料按批次 FIFO
 *  - 同一工单多行领用同物品先合并、统一做足额校验，任一物品不足则整单失败、余额不动
 *  - 成功工单 id 与产物批次序号永久保留（撤回、回放倒退均不复用编号）
 *  - 撤回沿「产物批次 -> 消耗工单」边递归求闭包，按签发逆序逐张撤回
 *  - 闭包内存在封存单则整次拒绝，返回全部阻挡单；任何余额都不改动
 */
(function (global) {
  'use strict';

  const isPosInt = (v) => Number.isInteger(v) && v > 0;

  function mulberry32(seed) {
    let a = seed | 0;
    return function () {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  class Engine {
    constructor() {
      this.reset();
    }

    reset() {
      // key -> { key, item, gen, qty, active, sourceIdx }
      this.lots = new Map();
      // item -> [lotKey]，按产生顺序排列（含已耗尽/已撤回的批次，取用时靠头指针跳过）
      this.itemLots = new Map();
      // item -> FIFO 头指针：该下标之前的批次已知全部 inactive
      this.itemHead = new Map();
      // orderId -> 工单记录
      this.orders = new Map();
      // 成功签发过的工单 id，永久保留
      this.usedIds = new Set();
      // item -> 已用最大批次序号，单调递增、永不回退
      this.counters = new Map();
      // lotKey -> [orderId]，哪些工单消耗过该批次（撤回后索引保留）
      this.lotConsumers = new Map();
      // 与事件一一对应的可逆日记账，length === position
      this.journal = [];
      // 与事件一一对应的展示结果
      this.results = [];
      this.position = 0;
      this.stats = {
        craftOk: 0,
        sealOk: 0,
        undoOk: 0,
        rejected: 0,
        failed: 0,
        reversedOrders: 0,
      };
    }

    /** 装载初始批次，返回错误信息数组（空数组表示全部通过）。 */
    loadInitialLots(lots) {
      const errors = [];
      if (!Array.isArray(lots)) {
        return ['lots 必须是数组'];
      }
      const seen = new Set();
      lots.forEach((lot, i) => {
        if (!lot || typeof lot !== 'object') {
          errors.push(`第 ${i + 1} 条初始批次不是对象`);
          return;
        }
        if (typeof lot.id !== 'string' || !lot.id) {
          errors.push(`第 ${i + 1} 条初始批次 id 非法`);
          return;
        }
        if (!isPosInt(lot.qty)) {
          errors.push(`初始批次 ${lot.id} 的数量必须是正整数`);
          return;
        }
        if (seen.has(lot.id) || this.lots.has(lot.id)) {
          errors.push(`初始批次 ${lot.id} 重复定义`);
          return;
        }
        seen.add(lot.id);
        const rec = {
          key: lot.id,
          item: lot.id,
          gen: 0,
          qty: lot.qty,
          active: true,
          sourceIdx: -1,
          itemIdx: -1,
        };
        this.lots.set(lot.id, rec);
        rec.itemIdx = this._pushItemLot(lot.id, lot.id);
      });
      return errors;
    }

    _pushItemLot(item, key) {
      let arr = this.itemLots.get(item);
      if (!arr) {
        arr = [];
        this.itemLots.set(item, arr);
      }
      arr.push(key);
      return arr.length - 1;
    }

    /** 批次重新可用时，把该物品的 FIFO 头指针回拨到它之前（撤回 / 回放共用）。 */
    _reactivateLot(key) {
      const lot = this.lots.get(key);
      lot.active = true;
      const head = this.itemHead.get(lot.item);
      if (head === undefined || lot.itemIdx < head) {
        this.itemHead.set(lot.item, lot.itemIdx);
      }
    }

    _normRows(rows, label) {
      if (!Array.isArray(rows)) {
        return { error: `${label} 必须是 [物品, 数量] 数组` };
      }
      const out = [];
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (!Array.isArray(row) || row.length !== 2) {
          return { error: `${label} 第 ${i + 1} 行必须是 [物品, 数量]` };
        }
        const [item, qty] = row;
        if (typeof item !== 'string' || !item) {
          return { error: `${label} 第 ${i + 1} 行物品名非法` };
        }
        if (!isPosInt(qty)) {
          return { error: `${label} 第 ${i + 1} 行数量必须是正整数（收到 ${JSON.stringify(qty)}）` };
        }
        out.push([item, qty]);
      }
      return { rows: out };
    }

    _fail(r, status, title, lines, extra) {
      const rec = Object.assign(
        { idx: r.idx, op: r.op, id: r.id, ok: false, status, title, lines: lines || [] },
        extra || {}
      );
      this.results.push(rec);
      this.journal.push({ type: 'noop', ref: r.idx });
      this.stats.failed += status === 'fail' ? 1 : 0;
      this.stats.rejected += status === 'rejected' ? 1 : 0;
      this.position += 1;
      return rec;
    }

    _ok(r, status, title, lines, extra) {
      const rec = Object.assign(
        { idx: r.idx, op: r.op, id: r.id, ok: true, status, title, lines: lines || [] },
        extra || {}
      );
      this.results.push(rec);
      this.position += 1;
      return rec;
    }

    /** 处理一条事件；任何异常都收敛为失败结果，不抛出。 */
    handle(ev, idx) {
      const r = { idx, op: ev && ev.op, id: ev && ev.id };
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
        return this._fail(r, 'fail', '指令格式非法：不是对象');
      }
      try {
        if (ev.op === 'craft') return this._handleCraft(ev, idx);
        if (ev.op === 'seal') return this._handleSeal(ev, idx);
        if (ev.op === 'undo') return this._handleUndo(ev, idx);
        return this._fail(r, 'fail', `未知操作类型 ${JSON.stringify(ev.op)}`);
      } catch (e) {
        return this._fail(r, 'fail', `处理异常：${e && e.message ? e.message : String(e)}`);
      }
    }

    _handleCraft(ev, idx) {
      const r = { idx, op: 'craft', id: ev.id };
      if (typeof ev.id !== 'string' || !ev.id) {
        return this._fail(r, 'fail', '工单编号缺失或非法');
      }
      if (this.usedIds.has(ev.id)) {
        return this._fail(r, 'fail', `工单 ${ev.id} 已成功使用，编号永久保留不可复用`);
      }
      const take = this._normRows(ev.take, 'take');
      if (take.error) return this._fail(r, 'fail', take.error);
      const make = this._normRows(ev.make, 'make');
      if (make.error) return this._fail(r, 'fail', make.error);
      if (!take.rows.length) return this._fail(r, 'fail', 'take 至少需要一行原料');
      if (!make.rows.length) return this._fail(r, 'fail', 'make 至少需要一行产物');

      // 同物品多行领用合并为一次校验
      const need = new Map();
      for (const [item, qty] of take.rows) {
        need.set(item, (need.get(item) || 0) + qty);
      }

      // 先做全部物品的足额计划，任一不足则整单失败、不动余额
      const plan = [];
      for (const [item, total] of need) {
        const keys = this.itemLots.get(item);
        const headKey = this.itemHead.get(item) || 0;
        let remain = total;
        const alloc = [];
        if (keys) {
          for (let ai = headKey; ai < keys.length && remain > 0; ai++) {
            const lot = this.lots.get(keys[ai]);
            if (!lot.active || lot.qty <= 0) continue;
            const x = Math.min(remain, lot.qty);
            alloc.push({ key: lot.key, qty: x, at: ai });
            remain -= x;
          }
        }
        if (remain > 0) {
          const have = total - remain;
          return this._fail(
            r,
            'fail',
            `签发失败：原料 ${item} 不足`,
            [
              `合并后需要 ${item} ×${total}，当前可用 ${have}，缺口 ${remain}`,
              '本次签发未改动任何批次余额',
            ]
          );
        }
        plan.push({ item, alloc });
      }

      // 扣减输入
      const consumed = [];
      const lines = [];
      for (const { item, alloc } of plan) {
        const parts = [];
        let maxAt = -1;
        for (const a of alloc) {
          const lot = this.lots.get(a.key);
          lot.qty -= a.qty;
          if (lot.qty === 0) lot.active = false;
          consumed.push({ key: a.key, qty: a.qty });
          parts.push(`${a.key} −${a.qty}`);
          if (a.at > maxAt) maxAt = a.at;
        }
        // 推进该物品的 FIFO 头指针，跳过已知耗尽的批次
        const keys = this.itemLots.get(item);
        let head = this.itemHead.get(item) || 0;
        while (head < keys.length) {
          const lot = this.lots.get(keys[head]);
          if (lot.active && lot.qty > 0) break;
          head += 1;
        }
        this.itemHead.set(item, head);
        lines.push(`领用 ${item}：${parts.join('，')}`);
      }

      // 生成产物批次（序号永久保留）
      const products = [];
      for (const [item, qty] of make.rows) {
        const gen = (this.counters.get(item) || 0) + 1;
        this.counters.set(item, gen);
        const key = `${item}#${gen}`;
        const lot = { key, item, gen, qty, active: true, sourceIdx: idx, itemIdx: -1 };
        this.lots.set(key, lot);
        lot.itemIdx = this._pushItemLot(item, key);
        products.push(key);
        lines.push(`产物 ${key} ＋${qty}`);
      }

      const order = {
        id: ev.id,
        idx,
        takeRows: take.rows,
        makeRows: make.rows,
        consumed,
        products,
        sealed: false,
        undone: false,
      };
      this.orders.set(ev.id, order);
      this.usedIds.add(ev.id);
      for (const c of consumed) {
        let arr = this.lotConsumers.get(c.key);
        if (!arr) {
          arr = [];
          this.lotConsumers.set(c.key, arr);
        }
        if (arr[arr.length - 1] !== ev.id) arr.push(ev.id);
      }

      this.stats.craftOk += 1;
      this.journal.push({ type: 'craft', idx, orderId: ev.id, consumed, products });
      return this._ok(r, 'ok', `工单 ${ev.id} 签发成功`, lines);
    }

    _handleSeal(ev, idx) {
      const r = { idx, op: 'seal', id: ev.id };
      if (typeof ev.id !== 'string' || !ev.id) {
        return this._fail(r, 'fail', '封存指令缺少工单编号');
      }
      const o = this.orders.get(ev.id);
      if (!o) {
        return this._fail(r, 'fail', `封存失败：工单 ${ev.id} 不存在或从未成功签发`);
      }
      if (o.undone) {
        return this._fail(r, 'fail', `封存失败：工单 ${ev.id} 已撤回`);
      }
      if (o.sealed) {
        return this._fail(r, 'fail', `封存失败：工单 ${ev.id} 已是封存单`);
      }
      o.sealed = true;
      this.stats.sealOk += 1;
      this.journal.push({ type: 'seal', idx, orderId: ev.id });
      return this._ok(r, 'sealed', `工单 ${ev.id} 已封存`, [
        '封存单不可撤回；任何包含它的撤回闭包都会被整次拒绝',
      ]);
    }

    /** 计算仍有效、且沿产物消耗边可达的全部工单闭包。 */
    _closure(targetId) {
      const closure = new Map();
      const tree = { id: targetId, children: [] };
      const nodeMap = new Map([[targetId, tree]]);
      const queue = [targetId];
      const enqueued = new Set([targetId]);
      let qh = 0;
      while (qh < queue.length) {
        const oid = queue[qh++];
        if (closure.has(oid)) continue;
        const o = this.orders.get(oid);
        if (!o || o.undone) continue;
        closure.set(oid, o);
        const parentNode = nodeMap.get(oid);
        for (const pk of o.products) {
          const cons = this.lotConsumers.get(pk);
          if (!cons) continue;
          for (const cid of cons) {
            const c = this.orders.get(cid);
            if (!c || c.undone || closure.has(cid) || cid === oid || enqueued.has(cid)) continue;
            enqueued.add(cid);
            queue.push(cid);
            if (!nodeMap.has(cid)) {
              const node = { id: cid, children: [] };
              nodeMap.set(cid, node);
              parentNode.children.push(node);
            }
          }
        }
      }
      return { closure, tree };
    }

    _handleUndo(ev, idx) {
      const r = { idx, op: 'undo', id: ev.id };
      if (typeof ev.id !== 'string' || !ev.id) {
        return this._fail(r, 'fail', '撤回指令缺少工单编号');
      }
      const target = this.orders.get(ev.id);
      if (!target) {
        return this._fail(r, 'fail', `撤回失败：工单 ${ev.id} 不存在或从未成功签发`);
      }
      if (target.undone) {
        return this._fail(r, 'fail', `撤回失败：工单 ${ev.id} 已被撤回，不能重复撤回`);
      }

      const { closure, tree } = this._closure(ev.id);
      const blockers = [];
      for (const o of closure.values()) {
        if (o.sealed) blockers.push(o);
      }
      blockers.sort((a, b) => a.idx - b.idx);

      if (blockers.length) {
        const lines = [
          `撤回闭包共 ${closure.size} 张工单，其中 ${blockers.length} 张已封存：`,
          ...blockers.map((o) => `阻挡单 ${o.id}（第 ${o.idx + 1} 条签发）`),
          '整次拒绝，未改动任何批次余额',
        ];
        return this._fail(
          r,
          'rejected',
          `撤回被拒绝：闭包内含 ${blockers.length} 张封存单`,
          lines,
          {
            closure: {
              root: ev.id,
              tree,
              order: [...closure.values()].map((o) => o.id),
              blockers: blockers.map((o) => o.id),
            },
          }
        );
      }

      // 签发逆序逐张撤回
      const chain = [...closure.values()].sort((a, b) => b.idx - a.idx);
      const reversed = [];
      const lines = [];
      chain.forEach((o, step) => {
        const consumed = o.consumed.map((c) => ({ key: c.key, qty: c.qty }));
        const products = o.products.map((pk) => ({
          key: pk,
          qty: this.lots.get(pk).qty,
        }));
        for (const c of consumed) {
          const lot = this.lots.get(c.key);
          lot.qty += c.qty;
          this._reactivateLot(c.key);
        }
        for (const pk of o.products) {
          const lot = this.lots.get(pk);
          lot.qty = 0;
          lot.active = false;
        }
        o.undone = true;
        reversed.push({ id: o.id, idx: o.idx, consumed, products });
        lines.push(
          `${step + 1}. 撤回 ${o.id}：退回 ${consumed
            .map((c) => `${c.key} ＋${c.qty}`)
            .join('，') || '无输入'}；收回 ${o.products.join('、')}`
        );
      });

      this.stats.undoOk += 1;
      this.stats.reversedOrders += chain.length;
      this.journal.push({ type: 'undo', idx, target: ev.id, reversed });
      return this._ok(
        r,
        'undo-ok',
        `撤回 ${ev.id} 成功，连锁撤回 ${chain.length} 张工单`,
        lines,
        {
          closure: {
            root: ev.id,
            tree,
            order: chain.map((o) => o.id),
            blockers: [],
          },
        }
      );
    }

    /** 回退最后一条已处理事件（回放用）。 */
    stepBack() {
      if (this.position === 0) return;
      const e = this.journal.pop();
      const res = this.results.pop();
      this.position -= 1;
      switch (e.type) {
        case 'craft':
          this._invertCraft(e);
          this.stats.craftOk -= 1;
          break;
        case 'seal':
          this.orders.get(e.orderId).sealed = false;
          this.stats.sealOk -= 1;
          break;
        case 'undo':
          this._invertUndo(e);
          this.stats.undoOk -= 1;
          this.stats.reversedOrders -= e.reversed.length;
          break;
        case 'noop':
          if (res.status === 'rejected') this.stats.rejected -= 1;
          else this.stats.failed -= 1;
          break;
      }
    }

    _invertCraft(e) {
      for (const pk of e.products) {
        const lot = this.lots.get(pk);
        lot.qty = 0;
        lot.active = false;
      }
      for (const c of e.consumed) {
        const lot = this.lots.get(c.key);
        lot.qty += c.qty;
        this._reactivateLot(c.key);
        const arr = this.lotConsumers.get(c.key);
        if (arr) {
          const i = arr.indexOf(e.orderId);
          if (i >= 0) arr.splice(i, 1);
        }
      }
      this.orders.delete(e.orderId);
      this.usedIds.delete(e.orderId);
      // 注意：counters 不回退，产物批次序号永久保留
    }

    _invertUndo(e) {
      // 按签发顺序重新生效
      const forward = [...e.reversed].sort((a, b) => a.idx - b.idx);
      for (const rev of forward) {
        const o = this.orders.get(rev.id);
        for (const c of rev.consumed) {
          const lot = this.lots.get(c.key);
          lot.qty -= c.qty;
          if (lot.qty === 0) lot.active = false;
        }
        // 重新扣减后推进头指针，跳过重新耗尽的批次
        const touched = new Set(rev.consumed.map((c) => this.lots.get(c.key).item));
        for (const item of touched) {
          const keys = this.itemLots.get(item);
          let head = this.itemHead.get(item) || 0;
          while (head < keys.length) {
            const lot = this.lots.get(keys[head]);
            if (lot.active && lot.qty > 0) break;
            head += 1;
          }
          this.itemHead.set(item, head);
        }
        for (const p of rev.products) {
          const lot = this.lots.get(p.key);
          lot.qty = p.qty;
          lot.active = true;
        }
        o.undone = false;
      }
    }

    /** 跳到指定位置（0..events.length），events 由调用方持有。 */
    seek(events, target) {
      while (this.position > target) this.stepBack();
      while (this.position < target) this.handle(events[this.position], this.position);
    }

    /** 当前活跃批次视图。 */
    activeLots() {
      const out = [];
      for (const lot of this.lots.values()) {
        if (lot.active && lot.qty > 0) out.push(lot);
      }
      return out;
    }

    /** 按物品汇总当前余额。 */
    balancesByItem() {
      const map = new Map();
      for (const lot of this.lots.values()) {
        if (!lot.active || lot.qty <= 0) continue;
        const cur = map.get(lot.item) || { item: lot.item, qty: 0, lots: 0 };
        cur.qty += lot.qty;
        cur.lots += 1;
        map.set(lot.item, cur);
      }
      return [...map.values()].sort((a, b) => (a.item < b.item ? -1 : 1));
    }

    activeOrderCount() {
      let n = 0;
      for (const o of this.orders.values()) if (!o.undone) n += 1;
      return n;
    }

    /** 导出当前余额。 */
    exportBalances() {
      return {
        exportedAt: new Date().toISOString(),
        position: this.position,
        items: this.balancesByItem(),
        activeLots: this.activeLots().map((l) => ({
          lot: l.key,
          item: l.item,
          qty: l.qty,
          sourceEvent: l.sourceIdx >= 0 ? l.sourceIdx + 1 : 'initial',
        })),
        retainedLotCount: this.lots.size,
      };
    }

    /** 导出撤回/拒绝结果。 */
    exportUndoResults() {
      return {
        exportedAt: new Date().toISOString(),
        position: this.position,
        undoEvents: this.results
          .filter((r) => r.op === 'undo')
          .map((r) => ({
            event: r.idx + 1,
            target: r.id,
            status: r.status,
            ok: r.ok,
            title: r.title,
            chain: r.closure ? r.closure.order : [],
            blockers: r.closure ? r.closure.blockers : [],
          })),
      };
    }

    /** 导出全量状态。 */
    exportAll() {
      return {
        exportedAt: new Date().toISOString(),
        position: this.position,
        stats: Object.assign({}, this.stats),
        balances: this.exportBalances(),
        undoResults: this.exportUndoResults().undoEvents,
        activeOrders: [...this.orders.values()]
          .filter((o) => !o.undone)
          .map((o) => ({
            id: o.id,
            event: o.idx + 1,
            sealed: o.sealed,
            take: o.takeRows,
            make: o.makeRows,
            products: o.products,
          })),
      };
    }
  }

  /** 一次性顺序跑完整份事件（同步），供 Node 测试与压测使用。 */
  function runDataset(dataset) {
    const engine = new Engine();
    const errors = engine.loadInitialLots(dataset.lots || []);
    const events = Array.isArray(dataset.events) ? dataset.events : [];
    for (let i = 0; i < events.length; i++) engine.handle(events[i], i);
    return { engine, lotErrors: errors };
  }

  /** 确定性压力数据生成器：混合签发、封存、撤回、缺料失败与重复编号。 */
  function generateDataset(n) {
    const rng = mulberry32(20261205);
    const raw = ['ore', 'wood', 'fiber'];
    const crafted = ['bar', 'plank', 'cloth', 'gear', 'tool', 'part'];
    const lots = raw.map((id) => ({ id, qty: Math.max(1000, n * 4) }));
    const events = [];
    let seq = 0;
    const nextId = () => `c${++seq}`;
    // 仍可能有产物的工单池（撤回后可能残留失效 id，引擎会如实判失败）
    const pool = [];

    while (events.length < n) {
      const r = rng();
      if (pool.length > 6 && r < 0.05) {
        const pick = pool[Math.floor(rng() * pool.length)];
        events.push({ op: 'undo', id: pick.id });
      } else if (pool.length > 3 && r < 0.085) {
        const pick = pool[Math.floor(rng() * pool.length)];
        events.push({ op: 'seal', id: pick.id });
      } else if (r < 0.105) {
        // 故意缺料 / 重复编号的失败单
        if (rng() < 0.5 && seq > 0) {
          events.push({ op: 'craft', id: `c${1 + Math.floor(rng() * seq)}`, take: [['ore', 1]], make: [['bar', 1]] });
        } else {
          const id = nextId();
          events.push({ op: 'craft', id, take: [['ore', n * 100]], make: [['bar', 1]] });
          pool.push({ id });
        }
      } else {
        const id = nextId();
        const useProduct = pool.length > 0 && rng() < 0.35;
        const take = [];
        if (useProduct) {
          const pick = pool[Math.floor(rng() * pool.length)];
          const item = crafted[Math.floor(rng() * crafted.length)];
          take.push([item, 1 + Math.floor(rng() * 2)]);
          take.push([raw[Math.floor(rng() * raw.length)], 1 + Math.floor(rng() * 2)]);
        } else {
          const k = 1 + Math.floor(rng() * 2);
          for (let i = 0; i < k; i++) {
            take.push([raw[Math.floor(rng() * raw.length)], 1 + Math.floor(rng() * 3)]);
          }
        }
        const outItem = crafted[Math.floor(rng() * crafted.length)];
        events.push({
          op: 'craft',
          id,
          take,
          make: [[outItem, 1 + Math.floor(rng() * 3)]],
        });
        pool.push({ id });
      }
    }
    return { lots, events: events.slice(0, n) };
  }

  /** 手工编排的综合演示：半批共享、连锁撤回、封存阻挡、编号保留。 */
  function demoDataset() {
    return {
      lots: [{ id: 'ore', qty: 10 }],
      events: [
        { op: 'craft', id: 'c1', take: [['ore', 3]], make: [['bar', 2]] },
        { op: 'craft', id: 'c2', take: [['ore', 3]], make: [['bar', 2]] },
        { op: 'craft', id: 'c3', take: [['bar', 1]], make: [['gear', 1]] },
        { op: 'craft', id: 'c4', take: [['bar', 1]], make: [['gear', 1]] },
        { op: 'seal', id: 'c3' },
        { op: 'craft', id: 'c5', take: [['ore', 2]], make: [['bar', 1]] },
        { op: 'undo', id: 'c1' },
        { op: 'undo', id: 'c2' },
        { op: 'craft', id: 'c1', take: [['ore', 1]], make: [['bar', 1]] },
        { op: 'craft', id: 'c7', take: [['ore', 999]], make: [['bar', 1]] },
        { op: 'undo', id: 'c7' },
        { op: 'undo', id: 'c1' },
      ],
    };
  }

  const api = { Engine, runDataset, generateDataset, demoDataset, mulberry32 };
  global.CraftEngine = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
