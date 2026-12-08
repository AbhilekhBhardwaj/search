// Search dashboard: form, cost estimate before searching, and progress while a search runs.
import { $, el, api } from './dom.js';
import { describeEstimate } from './format.js';

const ALL = 'all';
let config, onFinished, estimateSeq = 0, estimateOk = true;

function fillCategories() {
  const nicheId = $('niche').value;
  const cat = $('category');
  cat.replaceChildren(el('option', { value: ALL }, 'All categories'));
  const niche = config.niches.find((n) => n.id === nicheId);
  if (niche) cat.append(...niche.categories.map((c) => el('option', { value: c.id }, c.label)));
  cat.disabled = nicheId === config.allNichesId;
}

function formBody() {
  return { country: $('country').value, city: $('city').value.trim(), niche: $('niche').value, category: $('category').value, limit: Number($('limit').value) };
}

// Asks the server what the search would use. This makes no Google request. The server repeats the check when you search.
async function refreshEstimate() {
  const seq = ++estimateSeq;
  const box = $('estimate');
  const b = formBody();
  try {
    // The estimate depends only on the niche/category choice, so a placeholder city is used until one is typed.
    const e = await api('/api/search/estimate', { method: 'POST', body: JSON.stringify({ ...b, city: b.city.length >= 2 ? b.city : 'Austin' }) });
    if (seq !== estimateSeq) return;
    estimateOk = e.allowed;
    box.className = `estimate span3 ${e.allowed ? '' : 'blocked'}`;
    box.textContent = describeEstimate(e);
  } catch (err) {
    if (seq !== estimateSeq) return;
    estimateOk = false; box.className = 'estimate span3 blocked'; box.textContent = err.message;
  }
  syncButton();
}

const syncButton = () => { $('find').disabled = !config.hasPlacesKey || !estimateOk || running; };
let running = false;

function setProgress(title, count, fraction, text) {
  $('progress').hidden = false;
  $('progress-title').textContent = title; $('progress-count').textContent = count; $('progress-text').textContent = text || '';
  const bar = $('progress').querySelector('.bar');
  bar.classList.toggle('indeterminate', fraction == null);
  $('bar-fill').style.width = fraction == null ? '40%' : `${Math.round(fraction * 100)}%`;
  if (fraction != null) bar.setAttribute('aria-valuenow', String(Math.round(fraction * 100)));
}

async function runSearch(e) {
  e.preventDefault();
  const b = formBody();
  if (b.city.length < 2) { $('city').focus(); return setProgress('Enter a city', '', 0, 'Type a city name to search.'); }
  running = true; syncButton();
  $('job-errors').replaceChildren();
  setProgress('Discovering businesses…', '', null, 'Searching Google Places. This uses your request allowance.');
  try {
    const { jobId } = await api('/api/search', { method: 'POST', body: JSON.stringify(b) });
    let job;
    do {
      await new Promise((r) => setTimeout(r, 1500));
      job = await api(`/api/jobs/${jobId}`);
      if (job.stage === 'discovering') setProgress('Discovering businesses…', '', null, 'Searching Google Places.');
      else if (job.stage === 'analysing') setProgress('Auditing websites', `${job.done} of ${job.total}`, job.total ? job.done / job.total : 0, 'Fetching each homepage and running the checks.');
      $('job-errors').replaceChildren(...job.errors.map((m) => el('li', {}, m)));
    } while (job.stage === 'discovering' || job.stage === 'analysing');
    if (job.stage === 'error') { setProgress('Search failed', '', 0, 'See the messages below. Any results already found were kept.'); return; }
    const s = job.summary;
    setProgress(s.partial ? 'Finished with partial results' : 'Search complete', `${s.found} lead${s.found === 1 ? '' : 's'}`, 1,
      s.found ? `${s.requestsUsed} Google request${s.requestsUsed === 1 ? '' : 's'} used.` : 'No business met the criteria (4.3★+, 30+ reviews, independent).');
    onFinished(job);
  } catch (err) {
    setProgress('Search could not start', '', 0, err.message); // includes the server's usage-limit explanations
  } finally {
    running = false; syncButton(); refreshEstimate();
  }
}

export function initSearch(cfg, { finished }) {
  config = cfg; onFinished = finished;
  $('country').replaceChildren(...config.countries.map((c) => el('option', { value: c }, c)));
  $('niche').replaceChildren(...config.niches.map((n) => el('option', { value: n.id }, n.label)), el('option', { value: config.allNichesId }, 'All niches'));
  $('limit').max = String(config.maxProspects); $('limit').value = String(config.maxProspects);
  fillCategories();
  $('niche').addEventListener('change', () => { fillCategories(); refreshEstimate(); });
  $('category').addEventListener('change', refreshEstimate);
  $('limit').addEventListener('input', () => { const n = Number($('limit').value); if (n > config.maxProspects) $('limit').value = String(config.maxProspects); });
  $('search-form').addEventListener('submit', runSearch);
  refreshEstimate();
}
export { refreshEstimate };
