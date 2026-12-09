import {
  loadStationDataset,
  inferStationFromFeederId,
} from '../data/stations.js';
import { evaluateSingleFeeder, computeStationMatrix } from '../curve/math.js';

function cloneData(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function statusKey(status) {
  if (status === 'PASS') return 'pass';
  if (status === 'WARN') return 'warn';
  return 'fail';
}

function isModified(cur, base) {
  if (!base) return false;
  return (
    Number(cur.pickupA) !== Number(base.pickupA) ||
    Number(cur.tms) !== Number(base.tms) ||
    cur.curveFamily !== base.curveFamily ||
    Number(cur.instMultiple) !== Number(base.instMultiple)
  );
}

class WorkbenchStore {
  constructor() {
    this.stationId = null;
    this.station = null;
    this.baselineFeeders = [];
    this.evalMap = new Map();
    this.summary = { total: 0, pass: 0, warn: 0, fail: 0, modified: 0 };
    this.activeFeederId = '';
    this.revision = 0;
    this.customStations = new Map();
    this.listeners = new Set();
    this._loadPromise = null;
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  notify(detail = {}) {
    for (const fn of this.listeners) {
      fn(this, detail);
    }
  }

  async loadStation(stationId, preferredFeederId = null) {
    const raw = this.customStations.get(stationId) || (await loadStationDataset(stationId));
    this.stationId = raw.id;
    this.station = cloneData(raw);
    this.baselineFeeders = cloneData(raw.feeders);
    this.revision++;
    this.recomputeAll();
    this.activeFeederId =
      preferredFeederId && this.getFeeder(preferredFeederId)
        ? preferredFeederId
        : this.station.feeders[0]?.id || '';
    this.notify({ type: 'station-loaded' });
  }

  importCustomStation(jsonObj) {
    if (!jsonObj || !jsonObj.id || !Array.isArray(jsonObj.feeders) || !Array.isArray(jsonObj.incomers)) {
      throw new Error('站场 JSON 缺少必需字段 (id, incomers, feeders)');
    }
    this.customStations.set(jsonObj.id, cloneData(jsonObj));
    return this.loadStation(jsonObj.id);
  }

  async ensureStationForFeeder(feederId, explicitStationId = null) {
    let targetId = null;
    if (explicitStationId && explicitStationId !== this.stationId) {
      targetId = explicitStationId;
    } else if (feederId && !this.getFeeder(feederId)) {
      const inferred = inferStationFromFeederId(feederId);
      if (inferred && inferred !== this.stationId) targetId = inferred;
    }
    if (this.station === null) {
      targetId = targetId || explicitStationId || 'east-110kv';
    }

    if (targetId) {
      await this.loadStation(targetId, feederId);
      return;
    }
    if (feederId && this.getFeeder(feederId)) {
      this.activeFeederId = feederId;
    }
  }

  getFeeder(feederId) {
    return this.station ? this.station.feeders.find((f) => f.id === feederId) || null : null;
  }

  getBaselineFeeder(feederId) {
    return this.baselineFeeders.find((f) => f.id === feederId) || null;
  }

  getIncomer(incomerId) {
    return this.station ? this.station.incomers.find((i) => i.id === incomerId) || null : null;
  }

  isFeederModified(feederId) {
    return isModified(this.getFeeder(feederId), this.getBaselineFeeder(feederId));
  }

  countModifiedFeeders() {
    let n = 0;
    for (const f of this.station.feeders) {
      if (this.isFeederModified(f.id)) n++;
    }
    return n;
  }

  recomputeAll() {
    const { evalMap } = computeStationMatrix(this.station);
    this.evalMap = evalMap;
    let pass = 0;
    let warn = 0;
    let fail = 0;
    for (const ev of evalMap.values()) {
      if (ev.status === 'PASS') pass++;
      else if (ev.status === 'WARN') warn++;
      else fail++;
    }
    this.summary = {
      total: evalMap.size,
      pass,
      warn,
      fail,
      modified: this.countModifiedFeeders(),
    };
  }

  updateFeeder(feederId, patch) {
    const f = this.getFeeder(feederId);
    if (!f) return;
    const before = { pickupA: f.pickupA, tms: f.tms, curveFamily: f.curveFamily, instMultiple: f.instMultiple };
    const wasModified = this.isFeederModified(feederId);

    if (patch.pickupA !== undefined && Number.isFinite(Number(patch.pickupA)) && Number(patch.pickupA) > 0) {
      f.pickupA = Number(patch.pickupA);
    }
    if (patch.tms !== undefined && Number.isFinite(Number(patch.tms)) && Number(patch.tms) > 0) {
      f.tms = Number(patch.tms);
    }
    if (patch.curveFamily !== undefined) {
      f.curveFamily = String(patch.curveFamily);
    }
    if (patch.instMultiple !== undefined && Number.isFinite(Number(patch.instMultiple)) && Number(patch.instMultiple) > 1) {
      f.instMultiple = Number(patch.instMultiple);
    }

    if (
      before.pickupA === f.pickupA &&
      before.tms === f.tms &&
      before.curveFamily === f.curveFamily &&
      before.instMultiple === f.instMultiple
    ) {
      return;
    }

    // Only the edited feeder's evaluation can change; re-evaluate just it.
    const oldEv = this.evalMap.get(f.id);
    const newEv = evaluateSingleFeeder(f, this.getIncomer(f.upstreamId));
    this.evalMap.set(f.id, newEv);
    if (oldEv) {
      this.summary[statusKey(oldEv.status)]--;
      this.summary[statusKey(newEv.status)]++;
    }
    const nowModified = this.isFeederModified(feederId);
    if (wasModified !== nowModified) {
      this.summary.modified += nowModified ? 1 : -1;
    }

    this.revision++;
    this.notify({ type: 'feeder-updated', feederId, evaluation: newEv });
  }

  resetFeeder(feederId) {
    const base = this.getBaselineFeeder(feederId);
    if (!base) return;
    this.updateFeeder(feederId, {
      pickupA: base.pickupA,
      tms: base.tms,
      curveFamily: base.curveFamily,
      instMultiple: base.instMultiple,
    });
  }
}

export const store = new WorkbenchStore();
