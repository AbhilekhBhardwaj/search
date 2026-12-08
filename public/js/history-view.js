// Analysis history dialog. Read-only: it only ever issues GET requests.
import { $, el, api } from './dom.js';
import { bandOf, deltaLabel, fmtDate } from './format.js';

const KIND = { resolved: ['Fixed', 'good'], 'new-issue': ['New problem', 'bad'], 'no-longer-verifiable': ['Could not verify now', 'warn'], 'check-removed': ['Check no longer run', 'warn'], changed: ['Changed', 'soft'] };

function diffBlock(d) {
  if (!d) return el('p', { class: 'muted' }, 'This is the first analysis, so there is nothing to compare yet.');
  const rows = [];
  rows.push(el('div', { class: 'delta' }, el('span', { class: 'muted' }, 'Score'), el('b', {}, d.score.from != null ? `${d.score.from} → ${d.score.to}` : `${d.score.to ?? '–'}`), el('span', { class: `pill ${d.score.delta > 0 ? 'bad' : d.score.delta < 0 ? 'good' : 'soft'}` }, deltaLabel(d.score.delta))));
  if (d.note) rows.push(el('p', { class: 'muted small' }, d.note));
  if (!d.comparable) rows.push(el('p', { class: 'muted' }, 'One of these analyses could not reach the website, so website checks are not compared.'));
  rows.push(el('p', { class: 'muted small' }, 'A higher score means more room for improvement.'));
  if (d.changes.length) rows.push(el('ul', { class: 'findings' }, d.changes.map((c) => {
    const [label, tone] = KIND[c.kind] || KIND.changed;
    return el('li', { class: 'issue' }, el('span', { class: `pill ${tone}` }, label), el('b', {}, c.label), c.after || c.before ? el('span', {}, c.after || c.before) : null);
  })));
  else if (d.comparable) rows.push(el('p', { class: 'muted' }, 'No website check changed result.'));
  if (d.recommendations.added.length) rows.push(el('p', {}, el('b', {}, 'New recommendations: '), d.recommendations.added.join(', ')));
  if (d.recommendations.removed.length) rows.push(el('p', {}, el('b', {}, 'No longer recommended: '), d.recommendations.removed.join(', ')));
  if (d.inputs.length) rows.push(el('p', { class: 'muted small' }, 'Profile changes: ', d.inputs.map((i) => `${i.field} ${i.from ?? '–'} → ${i.to ?? '–'}`).join('; ')));
  return el('div', {}, rows);
}

function snapshotBlock(s) {
  const f = s.findings;
  const parts = [el('p', { class: 'muted' }, `Analysed ${fmtDate(s.analysisAt)} · score ${s.score?.total ?? 'not scored'}${s.current ? ' (current)' : ' (archived, read-only)'}`)];
  if (!s.checked) parts.push(el('p', {}, `The website could not be analysed: ${s.reason || 'unknown reason'}.`));
  else if (!f.available) parts.push(el('p', { class: 'muted' }, 'This archived result predates the current scoring breakdown.'));
  else {
    parts.push(el('h4', {}, `Problems (${f.issues.length})`), f.issues.length ? el('ul', { class: 'findings' }, f.issues.map((i) => el('li', { class: 'issue' }, el('b', {}, i.label), el('span', {}, i.evidence)))) : el('p', { class: 'muted' }, 'None detected.'));
    if (f.inconclusive.length) parts.push(el('h4', {}, `Could not verify (${f.inconclusive.length})`), el('ul', { class: 'findings' }, f.inconclusive.map((i) => el('li', { class: 'unsure' }, el('b', {}, i.label), el('span', {}, i.reason || '')))));
  }
  if (s.recommendations?.length) parts.push(el('h4', {}, `Recommendations (${s.recommendations.length})`), el('ul', {}, s.recommendations.map((r) => el('li', {}, el('b', {}, r.title), ' · ', r.evidence))));
  return el('div', { class: 'snapshot' }, parts);
}

export async function openHistory(lead) {
  const dialog = $('history-dialog'), body = $('history-body');
  $('history-title').textContent = `Analysis history · ${lead.name}`;
  body.replaceChildren(el('p', { class: 'muted' }, 'Loading…'));
  if (!dialog.open) dialog.showModal();
  try {
    const h = await api(`/api/leads/${encodeURIComponent(lead.id)}/history`);
    const detail = el('div', { class: 'history-detail' });
    const show = async (index) => {
      detail.replaceChildren(el('p', { class: 'muted' }, 'Loading…'));
      try { detail.replaceChildren(snapshotBlock(await api(`/api/leads/${encodeURIComponent(lead.id)}/history/${index}`))); } catch (e) { detail.replaceChildren(el('p', { class: 'error' }, e.message)); }
    };
    body.replaceChildren(
      el('h3', {}, 'Latest vs previous'), diffBlock(h.diff),
      el('h3', {}, 'All analyses'),
      el('ul', { class: 'timeline' }, h.entries.map((e) => el('li', {}, el('button', { class: 'timeline-btn', type: 'button', onclick: () => show(e.index) },
        el('span', { class: 'when' }, fmtDate(e.analysisAt || e.recordedAt), e.current ? el('span', { class: 'pill soft' }, 'Latest') : null),
        el('span', { class: `score-chip ${bandOf(e.score)}` }, e.score != null ? String(e.score) : '–'))))),
      detail);
    show(h.entries[0].index);
  } catch (e) { body.replaceChildren(el('p', { class: 'error' }, `Could not load history: ${e.message}`)); }
}
export const initHistory = () => $('history-close').addEventListener('click', () => $('history-dialog').close());
