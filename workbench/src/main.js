import './styles.css';
import { store } from './state/store.js';

const workspace = document.getElementById('workspace');
const stationSelect = document.getElementById('station-select');
const stationImportInput = document.getElementById('station-import-input');
const navLedger = document.getElementById('nav-ledger');
const navCurve = document.getElementById('nav-curve');
const navDossier = document.getElementById('nav-dossier');

let currentCleanup = null;
let renderToken = 0;

const VIEW_LOADERS = {
  ledger: () => import('./views/ledger.js'),
  curve: () => import('./views/curve-view.js'),
  dossier: () => import('./views/dossier-view.js'),
};

function parseRoute() {
  const url = new URL(window.location.href);
  const path = url.pathname;
  const stationParam = url.searchParams.get('station');

  const curveMatch = path.match(/^\/feeder\/([^/]+)\/curve\/?$/);
  if (curveMatch) {
    return { view: 'curve', feederId: decodeURIComponent(curveMatch[1]), stationParam };
  }
  const feederMatch = path.match(/^\/feeder\/([^/]+)\/?$/);
  if (feederMatch) {
    return { view: 'ledger', feederId: decodeURIComponent(feederMatch[1]), stationParam };
  }
  if (path === '/dossier' || path === '/dossier/') {
    return { view: 'dossier', feederId: null, stationParam };
  }
  return { view: 'ledger', feederId: null, stationParam };
}

function updateTopNav(route) {
  if (store.stationId) {
    stationSelect.value = store.stationId;
    if (![...stationSelect.options].some((o) => o.value === store.stationId)) {
      const opt = document.createElement('option');
      opt.value = store.stationId;
      opt.textContent = `${store.station.name} (${store.station.feeders.length}条馈线)`;
      stationSelect.appendChild(opt);
      stationSelect.value = store.stationId;
    }
  }

  navLedger.href = `/?station=${encodeURIComponent(store.stationId || 'east-110kv')}`;
  navCurve.href = `/feeder/${encodeURIComponent(store.activeFeederId || 'E-01')}/curve?station=${encodeURIComponent(store.stationId || 'east-110kv')}`;
  navDossier.href = `/dossier?station=${encodeURIComponent(store.stationId || 'east-110kv')}`;

  navLedger.classList.toggle('active', route.view === 'ledger');
  navCurve.classList.toggle('active', route.view === 'curve');
  navDossier.classList.toggle('active', route.view === 'dossier');
}

async function renderCurrentRoute() {
  if (currentCleanup) {
    currentCleanup();
    currentCleanup = null;
  }

  const route = parseRoute();
  const token = ++renderToken;

  if (route.view !== 'curve' && route.view !== 'dossier') {
    workspace.innerHTML = '<div class="boot-hint">正在载入站场定值数据...</div>';
  }

  await store.ensureStationForFeeder(route.feederId, route.stationParam);
  if (token !== renderToken) return;

  updateTopNav(route);

  const mod = await VIEW_LOADERS[route.view]();
  if (token !== renderToken) return;

  if (route.view === 'curve') {
    currentCleanup = mod.renderCurveView(workspace, store, route.feederId, navigate);
  } else if (route.view === 'dossier') {
    currentCleanup = mod.renderDossierView(workspace, store, navigate);
  } else {
    currentCleanup = mod.renderLedgerView(workspace, store, navigate);
  }
}

function navigate(urlPath) {
  window.history.pushState(null, '', urlPath);
  renderCurrentRoute();
}

navLedger.addEventListener('click', (e) => {
  e.preventDefault();
  navigate(navLedger.getAttribute('href'));
});

navCurve.addEventListener('click', (e) => {
  e.preventDefault();
  navigate(`/feeder/${encodeURIComponent(store.activeFeederId)}/curve?station=${encodeURIComponent(store.stationId)}`);
});

navDossier.addEventListener('click', (e) => {
  e.preventDefault();
  navigate(`/dossier?station=${encodeURIComponent(store.stationId || 'east-110kv')}`);
});

stationSelect.addEventListener('change', () => {
  const nextStation = stationSelect.value;
  navigate(`/?station=${encodeURIComponent(nextStation)}`);
});

stationImportInput.addEventListener('change', async () => {
  const file = stationImportInput.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    await store.importCustomStation(parsed);
    navigate(`/?station=${encodeURIComponent(parsed.id)}`);
  } catch (err) {
    alert(`导入失败: ${err.message}`);
  } finally {
    stationImportInput.value = '';
  }
});

window.addEventListener('popstate', renderCurrentRoute);
renderCurrentRoute();
