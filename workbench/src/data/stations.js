const BUNDLED_LOADERS = {
  'east-110kv': () => import('./east-110kv.json').then((m) => m.default),
  'plant-35kv': () => import('./plant-35kv.json').then((m) => m.default),
  'metro-220kv': () => import('./metro-220kv.json').then((m) => m.default),
};

export const BUILTIN_STATION_META = [
  { id: 'east-110kv', name: '东郊 110kV 变电站', count: 16 },
  { id: 'plant-35kv', name: '化纤厂 35kV 配电站', count: 48 },
  { id: 'metro-220kv', name: '城北 220kV 枢纽站', count: 240 },
];

export function inferStationFromFeederId(feederId) {
  if (!feederId) return null;
  if (feederId.startsWith('E-')) return 'east-110kv';
  if (feederId.startsWith('P-')) return 'plant-35kv';
  if (feederId.startsWith('M-')) return 'metro-220kv';
  return null;
}

export function isBuiltinStation(stationId) {
  return Object.prototype.hasOwnProperty.call(BUNDLED_LOADERS, stationId);
}

// Each built-in station is its own chunk, so a direct link into one station
// never downloads the other two station datasets.
export async function loadStationDataset(stationId) {
  const loader = BUNDLED_LOADERS[stationId] || BUNDLED_LOADERS['east-110kv'];
  return loader();
}
