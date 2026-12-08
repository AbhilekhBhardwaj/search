// Lead Finder UI entry point: navigation, config and usage refresh. Business logic lives on the server.
import { $, el, api } from './dom.js';
import { initSearch, refreshEstimate } from './search-view.js';
import { initLeads, loadLeads, showSearchResults } from './leads-view.js';
import { initHistory } from './history-view.js';
import { renderUsagePanel, renderUsageStrip } from './usage-view.js';

function show(view) {
  for (const b of document.querySelectorAll('.nav-btn')) b.classList.toggle('active', b.dataset.view === view);
  for (const v of document.querySelectorAll('.view')) v.hidden = v.id !== `view-${view}`;
  if (view === 'leads') loadLeads();
  if (view === 'usage') refreshUsage();
}

async function refreshUsage() {
  const snap = await api('/api/usage');
  renderUsagePanel(snap); renderUsageStrip(snap);
}

async function init() {
  const config = await api('/api/config');
  const notes = [];
  if (!config.hasPlacesKey) notes.push('GOOGLE_PLACES_API_KEY is not set on the server, so searching is disabled. You can still review saved leads.');
  if (!config.hasPsiKey) notes.push('PSI_API_KEY is not set, so mobile speed shows as unavailable.');
  if (notes.length) { $('banner').hidden = false; $('banner').textContent = notes.join(' '); }
  for (const b of document.querySelectorAll('.nav-btn')) b.addEventListener('click', () => show(b.dataset.view));
  initHistory(); initLeads(config);
  initSearch(config, { finished: async (job) => { await refreshUsage(); refreshEstimate(); await showSearchResults(job.leadIds); show('leads'); } });
  renderUsageStrip(config.usage); renderUsagePanel(config.usage);
}
init().catch((e) => { $('banner').hidden = false; $('banner').replaceChildren(el('span', {}, `Could not start: ${e.message}`)); });
