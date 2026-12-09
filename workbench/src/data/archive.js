import ARCHIVE_HISTORY from './archive-history.json';

// Only the dossier route needs the historical archive; keeping it in its own
// module keeps the ledger and curve cold starts free of its ~33 KiB.
export function getStationArchive(stationId) {
  return ARCHIVE_HISTORY[stationId] || [];
}
