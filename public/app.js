// Lead Finder UI. All dynamic text goes through textContent (lead data comes from external sites).
const $ = (id) => document.getElementById(id);
const state = { config: null, leads: [], view: 'results', jobLeadIds: [], filters: new Set(), sort: 'score' };

const FILTERS = [
  ['high', 'High opportunity', (l, cfg) => (l.score?.total ?? 0) >= cfg.highThreshold],
  ['email', 'Email found', (l) => l.analysis?.emails?.length > 0],
  ['nosite', 'No website', (l) => !l.website],
  ['poormobile', 'Poor mobile performance', (l) => { const c = l.analysis?.checks; return c && ((c.speed?.value != null && c.speed.value < 50) || c.viewport?.status === 'issue'); }],
  ['notcontacted', 'Not contacted', (l) => l.status === 'Not Contacted'],
  ['plumbing', 'Plumbing', (l) => l.trades?.includes('plumbing')],
  ['hvac', 'HVAC', (l) => l.trades?.includes('hvac')],
];

function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined && v !== false) e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return e;
}
const safeHref = (u) => { try { return /^https?:$/.test(new URL(u).protocol) ? u : null; } catch { return null; } };
const link = (u, text) => { const h = safeHref(u); return h ? el('a', { href: h, target: '_blank', rel: 'noopener noreferrer' }, text || u) : el('span', {}, text || u); };

let toastTimer;
function toast(msg) { const t = $('toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2500); }

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'content-type': 'application/json', ...(opts.headers || {}) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

async function copy(text, what) {
  try { await navigator.clipboard.writeText(text); toast(`${what} copied`); }
  catch { toast('Copy failed — select the text manually'); }
}

// ---------- rendering ----------

function visibleLeads() {
  const base = state.view === 'saved' ? state.leads.filter((l) => l.saved) : state.leads.filter((l) => state.jobLeadIds.includes(l.id));
  const active = FILTERS.filter(([k]) => state.filters.has(k));
  const list = base.filter((l) => active.every(([, , fn]) => fn(l, state.config)));
  const by = {
    score: (a, b) => (b.score?.total ?? 0) - (a.score?.total ?? 0),
    rating: (a, b) => (b.rating ?? 0) - (a.rating ?? 0),
    reviews: (a, b) => b.reviewCount - a.reviewCount,
    name: (a, b) => a.name.localeCompare(b.name),
  }[state.sort];
  return { base, list: list.sort(by) };
}

function render() {
  const { base, list } = visibleLeads();
  $('controls').hidden = base.length === 0;
  $('empty').hidden = list.length > 0;
  $('empty').textContent = base.length === 0
    ? (state.view === 'saved' ? 'No saved leads yet.' : 'Run a search to see results.')
    : 'No leads match the active filters.';

  const fb = $('filters'); fb.replaceChildren();
  for (const [k, label] of FILTERS) {
    fb.append(el('button', { type: 'button', class: 'chip', 'aria-pressed': String(state.filters.has(k)), onclick: () => { state.filters.has(k) ? state.filters.delete(k) : state.filters.add(k); render(); } }, label));
  }

  $('cards').replaceChildren(...list.map(card));
}

function card(l) {
  const c = l.analysis?.checks || {};
  const email = l.analysis?.emails?.[0];
  const band = l.score?.band || 'low';
  const speed = !l.website ? 'No website' : !l.analysis?.checked ? 'Not checked' : c.speed?.value != null ? `${c.speed.value}/100 (PageSpeed mobile)${c.speed.cached ? ', cached' : ''}` : 'Unavailable';
  const issues = Object.entries(c).filter(([, v]) => v.status === 'issue');
  const infos = ['mobileNav', 'builder'].map((k) => c[k]).filter(Boolean);

  const patch = async (body, msg) => {
    try { const u = await api(`/api/leads/${encodeURIComponent(l.id)}`, { method: 'PATCH', body: JSON.stringify(body) }); Object.assign(l, u); render(); if (msg) toast(msg); }
    catch (e) { toast(e.message); }
  };

  const facts = el('dl', { class: 'facts' },
    fact('Category', [...(l.trades || []).map((t) => (t === 'hvac' ? 'HVAC' : 'Plumbing')), l.googleCategory].filter(Boolean).join(' · ')),
    fact('Website', l.website ? link(l.website) : (l.listedProfileUrl ? ['None of its own. Google lists ', link(l.listedProfileUrl)] : 'None listed on Google')),
    fact('Email', email ? [email.email, ' ', el('span', { class: 'pill' }, email.type), el('br'), el('span', { class: 'ev' }, 'Source: '), link(email.sourceUrl)] : (l.website && l.analysis?.checked ? 'Unavailable (none published on homepage, /contact, /about)' : 'Unavailable')),
    fact('Phone', l.phone || 'Not listed'),
    fact('Google', l.rating != null ? `${l.rating} ★ · ${l.reviewCount} reviews` : 'No rating'),
    fact('Mobile performance', speed),
  );

  const analysisNote = l.website && !l.analysis?.checked ? el('p', { class: 'ev' }, `Website not analysed: ${l.analysis?.reason || 'unknown reason'}`) : null;

  const issuesBlock = el('details', {},
    el('summary', {}, `Website issues (${issues.length})`),
    issues.length ? el('ul', {}, issues.map(([, v]) => el('li', {}, v.evidence))) : el('p', { class: 'ev' }, l.website && l.analysis?.checked ? 'No issues detected by the automated checks.' : 'Nothing to report.'),
    infos.length ? el('p', { class: 'ev' }, 'Notes: ', infos.map((i) => i.evidence).join(' ')) : null,
    el('p', { class: 'ev' }, 'Checks read the homepage HTML as served. Layout and visual problems need a manual look.'));

  const recsBlock = el('details', {},
    el('summary', {}, `Recommendations (${l.recommendations?.length || 0})`),
    el('ul', {}, (l.recommendations || []).map((r) => el('li', {}, el('b', {}, r.title), ' — ', r.action, el('div', { class: 'ev' }, 'Evidence: ', r.evidence)))));

  const scoreBlock = el('details', {},
    el('summary', {}, 'Why this score'),
    ...Object.entries(l.score?.categories || {}).map(([k, cat]) => el('div', {},
      el('div', { class: 'cat' }, el('b', {}, state.labels?.[k] || k), el('span', {}, `${cat.points}/${cat.max}`)),
      el('ul', {}, cat.reasons.map((r) => el('li', { class: r.points ? '' : 'ev' }, r.points ? `+${r.points} ` : '', r.text))))),
    el('p', { class: 'ev' }, 'A ranking of measured issues plus reputation and contactability. It is not a prediction of whether the business will buy.'));

  const track = el('div', { class: 'track' },
    el('label', {}, 'Status', el('select', { onchange: (e) => patch({ status: e.target.value }) },
      state.config.statuses.map((s) => el('option', { value: s, selected: s === l.status }, s)))),
    el('label', {}, 'Outreach date', el('input', { type: 'date', value: l.outreachDate || '', onchange: (e) => patch({ outreachDate: e.target.value }) })),
    el('label', {}, 'Next follow-up', el('input', { type: 'date', value: l.nextFollowUp || '', onchange: (e) => patch({ nextFollowUp: e.target.value }) })),
    el('label', {}, 'Notes', el('textarea', { maxlength: 4000, placeholder: 'Your notes', onchange: (e) => patch({ notes: e.target.value }) }, l.notes || '')));

  const actions = el('div', { class: 'actions' },
    l.website ? el('a', { class: 'btn', href: safeHref(l.website) || '#', target: '_blank', rel: 'noopener noreferrer' }, 'Open website') : null,
    l.mapsUrl ? el('a', { class: 'btn', href: safeHref(l.mapsUrl) || '#', target: '_blank', rel: 'noopener noreferrer' }, 'Open Google Maps') : null,
    email ? el('button', { type: 'button', onclick: () => copy(email.email, 'Email') }, 'Copy email') : null,
    el('button', { type: 'button', onclick: () => patch({ saved: !l.saved }, l.saved ? 'Removed from saved' : 'Lead saved') }, l.saved ? 'Unsave' : 'Save lead'),
    el('button', { type: 'button', disabled: l.status !== 'Not Contacted', onclick: () => patch({ status: 'Emailed' }, 'Marked contacted') }, l.status === 'Not Contacted' ? 'Mark contacted' : `Status: ${l.status}`),
    state.config.crmConfigured ? el('button', { type: 'button', disabled: !!l.crmId, onclick: async () => {
      try { const r = await api(`/api/leads/${encodeURIComponent(l.id)}/crm`, { method: 'POST', body: '{}' }); l.crmId = r.id; l.saved = true; render(); toast(r.duplicate ? 'Already in CRM' : 'Saved to CRM'); }
      catch (e) { toast(e.message); } } }, l.crmId ? 'In CRM' : 'Save to CRM') : null);

  return el('article', { class: 'card' },
    el('div', { class: 'card-head' },
      el('div', {}, el('h3', {}, l.name), el('div', { class: 'loc' }, l.address)),
      el('div', { class: `score ${band}` }, el('b', {}, String(l.score?.total ?? '–')), el('span', {}, `${band} opportunity`))),
    facts, analysisNote, issuesBlock, recsBlock, scoreBlock, track, actions);
}
function fact(label, value) { return el('div', {}, el('dt', {}, label), el('dd', {}, value)); }

function renderSummary(job) {
  const s = $('summary'); s.replaceChildren();
  if (!job?.summary) { s.hidden = true; return; }
  const leads = state.leads.filter((l) => job.leadIds.includes(l.id));
  const stat = (n, label) => el('div', { class: 'stat' }, el('b', {}, String(n)), el('span', {}, label));
  s.append(
    stat(leads.length, 'qualified businesses'),
    stat(leads.filter((l) => (l.score?.total ?? 0) >= state.config.highThreshold).length, 'high opportunity'),
    stat(leads.filter((l) => l.analysis?.emails?.length).length, 'with public email'),
    stat(leads.filter((l) => !l.website).length, 'without website'),
    stat(job.summary.belowThreshold, 'skipped (under 4.3★ / 30 reviews)'),
    stat(job.summary.chains, 'skipped (chains)'),
    stat(job.summary.requestsUsed, 'Places requests used'));
  s.hidden = false;
}

// ---------- actions ----------

async function loadLeads() { state.leads = await api('/api/leads'); }

async function runSearch(e) {
  e.preventDefault();
  $('find').disabled = true;
  $('job-errors').replaceChildren();
  $('progress').hidden = false; $('bar-fill').style.width = '5%'; $('progress-text').textContent = 'Discovering businesses…';
  state.view = 'results'; setTabs(); $('summary').hidden = true;
  try {
    const { jobId } = await api('/api/search', { method: 'POST', body: JSON.stringify({ country: $('country').value, city: $('city').value, category: $('category').value }) });
    let job;
    do {
      await new Promise((r) => setTimeout(r, 1500));
      job = await api(`/api/jobs/${jobId}`);
      $('bar-fill').style.width = job.stage === 'discovering' ? '10%' : `${10 + (job.total ? (job.done / job.total) * 90 : 0)}%`;
      $('progress-text').textContent = job.stage === 'discovering' ? 'Discovering businesses…' : job.stage === 'analysing' ? `Analysing websites: ${job.done} of ${job.total}` : '';
      $('job-errors').replaceChildren(...job.errors.map((m) => el('li', {}, m)));
    } while (job.stage === 'discovering' || job.stage === 'analysing');
    if (job.stage === 'error') { $('progress-text').textContent = 'Search failed.'; return; }
    $('bar-fill').style.width = '100%';
    $('progress-text').textContent = job.summary.found ? 'Done.' : 'Done. No businesses met the criteria (4.3★+, 30+ reviews, independent).';
    state.jobLeadIds = job.leadIds;
    await loadLeads();
    renderSummary(job); render();
  } catch (err) {
    $('progress-text').textContent = err.message;
  } finally {
    $('find').disabled = false;
    refreshConfig();
  }
}

function setTabs() {
  $('tab-results').classList.toggle('active', state.view === 'results');
  $('tab-saved').classList.toggle('active', state.view === 'saved');
}

async function refreshConfig() {
  state.config = await api('/api/config');
  $('usage').textContent = `Google Places requests this month: ${state.config.placesUsedThisMonth} of ${state.config.placesMonthlyCap} (free tier covers 1,000 for the fields used).`;
}

async function init() {
  await refreshConfig();
  state.labels = { mobile: 'Mobile experience', conversion: 'Conversion issues', technical: 'Technical performance', reputation: 'Business reputation', contactability: 'Contactability' };
  $('country').append(...state.config.countries.map((c) => el('option', { value: c }, c)));
  const warn = [];
  if (!state.config.hasPlacesKey) warn.push('GOOGLE_PLACES_API_KEY is not set on the server, so searching is disabled.');
  if (!state.config.hasPsiKey) warn.push('PSI_API_KEY is not set, so mobile speed will show as unavailable.');
  if (warn.length) { $('config-warning').hidden = false; $('config-warning').textContent = warn.join(' '); }
  await loadLeads();
  $('search-form').addEventListener('submit', runSearch);
  $('sort').addEventListener('change', (e) => { state.sort = e.target.value; render(); });
  $('tab-results').addEventListener('click', () => { state.view = 'results'; setTabs(); render(); });
  $('tab-saved').addEventListener('click', async () => { state.view = 'saved'; setTabs(); await loadLeads(); render(); });
  $('export').addEventListener('click', () => {
    const { list } = visibleLeads();
    if (!list.length) return toast('Nothing to export');
    location.href = `/api/export.csv?ids=${encodeURIComponent(list.map((l) => l.id).join(','))}`;
  });
  render();
}
init().catch((e) => { $('config-warning').hidden = false; $('config-warning').textContent = e.message; });
