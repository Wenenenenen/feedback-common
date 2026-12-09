import {
  getStationDataset,
  getStationArchive,
  inferStationFromFeederId,
} from '../data/stations.js';
import {
  computeStationMatrix,
  summarizeComplianceCounts,
  auditAllClausesForLedger,
} from '../domain/index.js';

function cloneData(obj) {
  return JSON.parse(JSON.stringify(obj));
}

class WorkbenchStore {
  constructor() {
    this.stationId = 'east-110kv';
    this.station = null;
    this.baselineFeeders = [];
    this.evalMap = new Map();
    this.summary = { total: 0, pass: 0, warn: 0, fail: 0, clauseCount: 0, modified: 0 };
    this.activeFeederId = 'E-01';
    this.revision = 0;
    this.customStations = new Map();
    this.listeners = new Set();
    this.loadStation('east-110kv');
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

  loadStation(stationId, preferredFeederId = null) {
    const raw = this.customStations.get(stationId) || getStationDataset(stationId);
    this.stationId = raw.id;
    this.station = cloneData(raw);
    this.baselineFeeders = cloneData(raw.feeders);
    this.revision++;
    this.recomputeAll();
    if (preferredFeederId && this.getFeeder(preferredFeederId)) {
      this.activeFeederId = preferredFeederId;
    } else {
      this.activeFeederId = this.station.feeders[0]?.id || '';
    }
    this.notify({ type: 'station-loaded' });
  }

  importCustomStation(jsonObj) {
    if (!jsonObj || !jsonObj.id || !Array.isArray(jsonObj.feeders) || !Array.isArray(jsonObj.incomers)) {
      throw new Error('站场 JSON 缺少必需字段 (id, incomers, feeders)');
    }
    this.customStations.set(jsonObj.id, cloneData(jsonObj));
    this.loadStation(jsonObj.id);
    return jsonObj;
  }

  ensureStationForFeeder(feederId, explicitStationId = null) {
    if (explicitStationId && explicitStationId !== this.stationId) {
      this.loadStation(explicitStationId, feederId);
      return;
    }
    if (feederId && !this.getFeeder(feederId)) {
      const inferred = inferStationFromFeederId(feederId);
      if (inferred && inferred !== this.stationId) {
        this.loadStation(inferred, feederId);
        return;
      }
    }
    if (feederId && this.getFeeder(feederId)) {
      this.activeFeederId = feederId;
    }
  }

  getFeeder(feederId) {
    return this.station.feeders.find((f) => f.id === feederId) || null;
  }

  getBaselineFeeder(feederId) {
    return this.baselineFeeders.find((f) => f.id === feederId) || null;
  }

  getIncomer(incomerId) {
    return this.station.incomers.find((i) => i.id === incomerId) || null;
  }

  getArchiveEntries() {
    return getStationArchive(this.stationId);
  }

  isFeederModified(feederId) {
    const cur = this.getFeeder(feederId);
    const base = this.getBaselineFeeder(feederId);
    if (!cur || !base) return false;
    return (
      Number(cur.pickupA) !== Number(base.pickupA) ||
      Number(cur.tms) !== Number(base.tms) ||
      cur.curveFamily !== base.curveFamily ||
      Number(cur.instMultiple) !== Number(base.instMultiple)
    );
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
    const counts = summarizeComplianceCounts(evalMap);
    const clauseHits = auditAllClausesForLedger(this.station, evalMap);
    this.summary = {
      ...counts,
      clauseHits,
      modified: this.countModifiedFeeders(),
    };
  }

  updateFeeder(feederId, patch) {
    const f = this.getFeeder(feederId);
    if (!f) return;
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
    this.revision++;
    this.recomputeAll();
    this.notify({ type: 'feeder-updated', feederId });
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
