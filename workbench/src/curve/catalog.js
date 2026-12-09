import { CORE_DEVICE_CATALOG } from './catalog-data.js';

export { CORE_DEVICE_CATALOG };

const catalogIndex = new Map();
for (const dev of CORE_DEVICE_CATALOG) {
  catalogIndex.set(dev.id, dev);
}

export function getCoreDeviceCatalog() {
  return CORE_DEVICE_CATALOG;
}

export function lookupCatalogDevice(deviceId, extraDevices = []) {
  if (catalogIndex.has(deviceId)) return catalogIndex.get(deviceId);
  return extraDevices.find((d) => d.id === deviceId) || CORE_DEVICE_CATALOG[0];
}
