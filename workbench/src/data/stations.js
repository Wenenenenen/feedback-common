import eastStation from './east-110kv.json';
import plantStation from './plant-35kv.json';
import metroStation from './metro-220kv.json';
import archiveHistory from './archive-history.json';

export const BUILTIN_STATIONS = {
  'east-110kv': eastStation,
  'plant-35kv': plantStation,
  'metro-220kv': metroStation,
};

export const ARCHIVE_HISTORY = archiveHistory;

export const STATION_LIST = [
  { id: 'east-110kv', name: eastStation.name, count: eastStation.feeders.length },
  { id: 'plant-35kv', name: plantStation.name, count: plantStation.feeders.length },
  { id: 'metro-220kv', name: metroStation.name, count: metroStation.feeders.length },
];

export function inferStationFromFeederId(feederId) {
  if (!feederId) return null;
  if (feederId.startsWith('E-')) return 'east-110kv';
  if (feederId.startsWith('P-')) return 'plant-35kv';
  if (feederId.startsWith('M-')) return 'metro-220kv';
  return null;
}

export function getStationDataset(stationId) {
  return BUILTIN_STATIONS[stationId] || BUILTIN_STATIONS['east-110kv'];
}

export function getStationArchive(stationId) {
  return ARCHIVE_HISTORY[stationId] || [];
}
