// Lead list, filters and lead cards. Filtering and sorting happen on the server (GET /api/leads); the CSV export
// uses the same query, so what you see is what you export.
import { $, el, api, link, safeHref, toast } from './dom.js';
import { bandOf, buildLeadQuery, followUpLabel, fmtDate } from './format.js';
import { openHistory } from './history-view.js';

const ctx = { config: null, scope: 'search', jobLeadIds: [], leads: [], seq: 0 };
const val = (id) => $(id).value;
const filters = () => ({
  ids: ctx.scope === 'search' ? ctx.jobLeadIds : undefined, saved: ctx.scope === 'saved',
  niche: val('f-niche'), status: val('f-status'), minScore: val('f-score'), hasEmail: val('f-email'), followUp: val('f-follow'), text: val('f-text'), sort: val('f-sort'),
});

export async function loadLeads() {
  const seq = ++ctx.seq;
  const state = $('leads-state');
  if (ctx.scope === 'search' && ctx.jobLeadIds.length === 0) {
    ctx.leads = []; $('cards').replaceChildren();
    return showState('No search yet', 'Run a search to see its results here, or switch to Saved or All discovered.');
  }
  state.hidden = false; state.className = 'empty'; state.textContent = 'Loading leads…';
  try {
    const leads = await api(`/api/leads?${buildLeadQuery(filters())}`);
    if (seq !== ctx.seq) return;
    ctx.leads = leads;
    $('leads-sub').textContent = `${leads.length} lead${leads.length === 1 ? '' : 's'} shown`;
    if (!leads.length) {
      const anyFilter = ['f-niche', 'f-status', 'f-score', 'f-email', 'f-follow', 'f-text'].some((id) => val(id));
      showState(anyFilter ? 'No leads match these filters' : ctx.scope === 'saved' ? 'No saved leads yet' : 'No leads yet', anyFilter ? 'Clear a filter to see more.' : ctx.scope === 'saved' ? 'Use “Save lead” on a result to keep it here.' : 'Run a search to discover businesses.');
      $('cards').replaceChildren();
    } else { state.hidden = true; $('cards').replaceChildren(...leads.map(card)); }
  } catch (err) {
    if (seq !== ctx.seq) return;
    state.hidden = false; state.className = 'empty error'; state.textContent = `Could not load leads: ${err.message}`;
  }
}
function showState(title, text) { const s = $('leads-state'); s.hidden = false; s.className = 'empty'; s.replaceChildren(el('strong', {}, title), el('p', { class: 'muted' }, text)); $('leads-sub').textContent = ''; }

function scoreBar(label, part) {
  if (!part) return null;
  const p = part.max ? Math.round((part.points / part.max) * 100) : 0;
  return el('div', { class: 'part' }, el('div', { class: 'part-head' }, el('span', {}, label), el('b', {}, `${part.points}/${part.max}`)), el('div', { class: 'bar' }, el('div', { style: `width:${p}%` })));
}

function findingsBlock(l) {
  const f = l.findings;
  if (!l.website) return el('section', { class: 'block' }, el('h4', {}, 'Website problems'), el('p', { class: 'muted' }, l.listedProfileUrl ? 'No website of its own: Google lists a social or directory page instead.' : 'No website is listed on the Google Business Profile (one may exist elsewhere).'));
  if (!l.analysis?.checked) return el('section', { class: 'block' }, el('h4', {}, 'Website problems'), el('p', { class: 'muted' }, `The website could not be analysed: ${l.analysis?.reason || 'not analysed yet'}. Nothing was assumed.`));
  if (!f?.available) return el('section', { class: 'block' }, el('h4', {}, 'Website problems'), el('p', { class: 'muted' }, 'This lead was analysed by an older version. Search again to refresh its audit.'));
  return el('div', {},
    el('section', { class: 'block' }, el('h4', {}, `Website problems `, el('span', { class: 'count bad' }, String(f.issues.length))),
      f.issues.length ? el('ul', { class: 'findings' }, f.issues.map((i) => el('li', { class: 'issue' }, el('b', {}, i.label), el('span', {}, i.evidence), i.confidence ? el('em', {}, `Confidence: ${i.confidence}`) : null, i.note ? el('em', {}, i.note) : null))) : el('p', { class: 'muted' }, 'No problems detected by the automated checks.')),
    f.inconclusive.length ? el('section', { class: 'block' }, el('h4', {}, 'Could not verify ', el('span', { class: 'count warn' }, String(f.inconclusive.length))),
      el('p', { class: 'muted small' }, 'These are not counted as problems or scored. The check could not reach a reliable answer.'),
      el('ul', { class: 'findings' }, f.inconclusive.map((i) => el('li', { class: 'unsure' }, el('b', {}, i.label), el('span', {}, i.reason || 'Inconclusive'))))) : null,
    f.notScored.length ? el('details', { class: 'block' }, el('summary', {}, `Not scored (${f.notScored.length})`),
      el('ul', { class: 'findings' }, f.notScored.map((i) => el('li', { class: 'unsure' }, el('b', {}, i.label), el('span', {}, i.reason || 'No result stored'))))) : null);
}

function recsBlock(l) {
  const recs = l.recommendations || [];
  if (!recs.length) return el('section', { class: 'block' }, el('h4', {}, 'Recommendations'), el('p', { class: 'muted' }, 'None: recommendations only appear for problems with stored evidence.'));
  return el('section', { class: 'block' }, el('h4', {}, 'Recommendations ', el('span', { class: 'count' }, String(recs.length))),
    el('ol', { class: 'recs' }, recs.map((r) => el('li', {},
      el('div', { class: 'rec-head' }, el('b', {}, r.title), r.priority ? el('span', { class: `pill ${r.priority}` }, r.priority) : null),
      el('p', {}, r.improvement || r.action),
      r.why ? el('p', { class: 'muted small' }, r.why) : null,
      el('p', { class: 'evidence' }, el('span', {}, 'Evidence: '), r.evidence, r.confidence ? el('span', { class: 'muted small' }, `  (confidence: ${r.confidence}; does not change the score)`) : null),
      r.related?.length ? el('p', { class: 'muted small' }, 'Also related: ', r.related.map((x) => x.check).join(', ')) : null))));
}

function trackerBlock(l, patch) {
  return el('section', { class: 'block tracker' }, el('h4', {}, 'Your tracking'),
    el('div', { class: 'track-grid' },
      el('label', {}, 'Status', el('select', { onchange: (e) => patch({ status: e.target.value }) }, ctx.config.statuses.map((s) => el('option', { value: s, selected: s === l.status }, s)))),
      el('label', {}, 'Outreach date', el('input', { type: 'date', value: l.outreachDate || '', onchange: (e) => patch({ outreachDate: e.target.value }) })),
      el('label', {}, 'Next follow-up', el('input', { type: 'date', value: l.nextFollowUp || '', onchange: (e) => patch({ nextFollowUp: e.target.value }) })),
      el('label', { class: 'notes-field' }, 'Notes', el('textarea', { maxlength: '4000', rows: '3', placeholder: 'Your notes (saved when you click away)', onchange: (e) => patch({ notes: e.target.value }) }, l.notes || ''))));
}

function card(l) {
  const band = bandOf(l.score?.total, ctx.config.highThreshold);
  const email = l.analysis?.emails?.[0];
  const fu = followUpLabel(l);
  const patch = async (body, msg) => {
    try { await api(`/api/leads/${encodeURIComponent(l.id)}`, { method: 'PATCH', body: JSON.stringify(body) }); if (msg) toast(msg); await loadLeads(); }
    catch (e) { toast(e.message); }
  };
  const speed = l.analysis?.checks?.speed;
  const parts = l.scoreParts;
  return el('article', { class: `lead ${l.followUp || ''}` },
    el('header', { class: 'lead-head' },
      el('div', { class: 'lead-title' },
        el('h3', {}, l.name),
        el('p', { class: 'muted' }, l.address || 'Address not listed'),
        el('div', { class: 'tags' },
          ...(l.niches || []).map((n) => el('span', { class: 'tag' }, n.label)),
          ...(l.categories || []).map((c) => el('span', { class: 'tag soft' }, c.label)),
          el('span', { class: `tag status s-${l.status.toLowerCase()}` }, l.status),
          l.saved ? el('span', { class: 'tag soft' }, 'Saved') : null,
          fu ? el('span', { class: `tag ${l.followUp ? 'alert' : 'soft'}` }, fu) : null)),
      el('div', { class: `score ${band}`, 'aria-label': `Opportunity score ${l.score?.total ?? 'none'} out of 100` }, el('b', {}, l.score?.total != null ? String(l.score.total) : '–'), el('span', {}, band === 'none' ? 'not scored' : `${band} opportunity`))),

    el('div', { class: 'lead-body' },
      el('div', { class: 'col' },
        el('dl', { class: 'facts' },
          fact('Website', l.website ? link(l.website) : (l.listedProfileUrl ? ['None of its own · ', link(l.listedProfileUrl, 'Google lists this page')] : 'None listed')),
          fact('Phone', l.phone || 'Not listed'),
          fact('Email', email ? [email.email, el('br'), el('span', { class: 'muted small' }, 'Published at '), link(email.sourceUrl)] : (l.website && l.analysis?.checked ? 'None published on the homepage, /contact or /about' : 'Unavailable')),
          fact('Google', l.rating != null ? `${l.rating} ★ · ${l.reviewCount} reviews` : 'No rating'),
          fact('Mobile speed', speed?.value != null ? `${speed.value}/100 (PageSpeed)` : !l.website ? 'No website' : 'Unavailable'),
          fact('Analysed', l.analysis?.checkedAt ? fmtDate(l.analysis.checkedAt) : 'Not analysed')),
        parts ? el('div', { class: 'parts' }, scoreBar('Universal website quality', parts.universal), scoreBar(`Niche conversion${parts.niche.label ? ` · ${parts.niche.label}` : ''}`, parts.niche), scoreBar('Reputation', parts.reputation), scoreBar('Contactability', parts.contactability)) : null,
        el('p', { class: 'muted small' }, 'The score ranks how much a site could improve, plus how established and reachable the business is. It does not predict whether they will buy.')),
      el('div', { class: 'col' }, findingsBlock(l), recsBlock(l))),

    trackerBlock(l, patch),
    el('footer', { class: 'lead-actions' },
      el('button', { class: `btn ${l.saved ? '' : 'primary'}`, type: 'button', onclick: () => patch({ saved: !l.saved }, l.saved ? 'Removed from saved' : 'Lead saved') }, l.saved ? 'Unsave' : 'Save lead'),
      el('button', { class: 'btn', type: 'button', onclick: () => openHistory(l) }, 'Analysis history'),
      l.website && safeHref(l.website) ? el('a', { class: 'btn', href: safeHref(l.website), target: '_blank', rel: 'noopener noreferrer' }, 'Open website') : null,
      l.mapsUrl && safeHref(l.mapsUrl) ? el('a', { class: 'btn', href: safeHref(l.mapsUrl), target: '_blank', rel: 'noopener noreferrer' }, 'Google Maps') : null,
      email ? el('button', { class: 'btn', type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(email.email); toast('Email copied'); } catch { toast('Copy failed: select the text manually'); } } }, 'Copy email') : null));
}
const fact = (label, value) => el('div', {}, el('dt', {}, label), el('dd', {}, value));

export function initLeads(config) {
  ctx.config = config;
  $('f-niche').replaceChildren(el('option', { value: '' }, 'All niches'), ...config.niches.map((n) => el('option', { value: n.id }, n.label)));
  $('f-status').replaceChildren(el('option', { value: '' }, 'Any status'), ...config.statuses.map((s) => el('option', { value: s }, s)));
  const labels = { score: 'Opportunity score', rating: 'Google rating', reviews: 'Review count', discovered: 'Date discovered', name: 'Name' };
  $('f-sort').replaceChildren(...config.sorts.map((s) => el('option', { value: s }, labels[s] || s)));
  let t;
  $('filters').addEventListener('change', loadLeads);
  $('f-text').addEventListener('input', () => { clearTimeout(t); t = setTimeout(loadLeads, 250); });
  $('filters').addEventListener('submit', (e) => e.preventDefault());
  for (const b of document.querySelectorAll('.scope')) b.addEventListener('click', () => setScope(b.dataset.scope));
  $('export').addEventListener('click', () => {
    if (!ctx.leads.length) return toast('Nothing to export');
    location.href = `/api/export.csv?${buildLeadQuery(filters())}`; // same filters the list just used
  });
}

export function setScope(scope) {
  ctx.scope = scope;
  for (const b of document.querySelectorAll('.scope')) b.classList.toggle('active', b.dataset.scope === scope);
  return loadLeads();
}
export function showSearchResults(ids) { ctx.jobLeadIds = ids; return setScope('search'); }
