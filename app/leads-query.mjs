// One place that decides which leads match a request and how they are presented. The lead list API and the CSV
// export both call selectLeads(), so a filtered view and its export can never disagree.
import { NICHES, ALL_NICHES } from './niches.mjs';
import { STATUSES } from './store.mjs';

export const SORTS = ['score', 'rating', 'reviews', 'discovered', 'name'];
export const FOLLOW_UPS = ['due', 'overdue'];
const bad = (m) => Object.assign(new Error(m), { status: 400 });

// Local calendar date as YYYY-MM-DD (follow-up dates are calendar dates typed by the user).
export function localDate(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// 'overdue' = before today, 'due' = today, null = later or not set. Finished leads (Won/Lost) are never flagged.
export function followUpState(lead, today = localDate()) {
  if (!lead.nextFollowUp || lead.status === 'Won' || lead.status === 'Lost') return null;
  if (lead.nextFollowUp < today) return 'overdue';
  if (lead.nextFollowUp === today) return 'due';
  return null;
}

export const leadNiches = (lead) => [...new Set((lead.associations || []).map((a) => a.niche))];

export function parseLeadQuery(params) {
  const get = (k) => (params.get(k) ?? '').trim();
  const q = {};
  if (get('ids')) q.ids = new Set(get('ids').split(',').filter(Boolean));
  if (get('saved') === '1') q.saved = true;
  if (get('niche') && get('niche') !== ALL_NICHES) {
    if (!NICHES[get('niche')]) throw bad('Unknown niche filter');
    q.niche = get('niche');
  }
  if (get('status')) {
    q.status = get('status').split(',');
    if (q.status.some((s) => !STATUSES.includes(s))) throw bad('Unknown status filter');
  }
  for (const k of ['minScore', 'maxScore']) if (get(k)) {
    const n = Number(get(k));
    if (!Number.isFinite(n) || n < 0 || n > 100) throw bad(`${k} must be 0-100`);
    q[k] = n;
  }
  if (get('hasEmail')) {
    if (!['1', '0'].includes(get('hasEmail'))) throw bad('hasEmail must be 1 or 0');
    q.hasEmail = get('hasEmail') === '1';
  }
  if (get('followUp')) {
    if (!FOLLOW_UPS.includes(get('followUp'))) throw bad('followUp must be due or overdue');
    q.followUp = get('followUp');
  }
  if (get('q')) q.text = get('q').toLowerCase().slice(0, 80);
  q.sort = get('sort') || 'score';
  if (!SORTS.includes(q.sort)) throw bad(`sort must be one of ${SORTS.join(', ')}`);
  return q;
}

const SORT_FN = {
  score: (a, b) => (b.score?.total ?? -1) - (a.score?.total ?? -1),
  rating: (a, b) => (b.rating ?? -1) - (a.rating ?? -1),
  reviews: (a, b) => (b.reviewCount ?? -1) - (a.reviewCount ?? -1),
  discovered: (a, b) => String(b.discoveredAt || '').localeCompare(String(a.discoveredAt || '')),
  name: (a, b) => String(a.name).localeCompare(String(b.name)),
};

// "due" includes overdue leads: anything that needs attention today or earlier.
export function selectLeads(leads, q, today = localDate()) {
  const out = leads.filter((l) => {
    if (q.ids && !q.ids.has(l.id)) return false;
    if (q.saved && !l.saved) return false;
    if (q.niche && !leadNiches(l).includes(q.niche)) return false;
    if (q.status && !q.status.includes(l.status)) return false;
    const score = l.score?.total;
    if (q.minScore !== undefined && !(score >= q.minScore)) return false;
    if (q.maxScore !== undefined && !(score <= q.maxScore)) return false;
    if (q.hasEmail !== undefined && (l.analysis?.emails?.length > 0) !== q.hasEmail) return false;
    if (q.followUp) {
      const fu = followUpState(l, today);
      if (q.followUp === 'overdue' ? fu !== 'overdue' : !fu) return false; // 'due' = due today or overdue
    }
    if (q.text && !`${l.name} ${l.address || ''}`.toLowerCase().includes(q.text)) return false;
    return true;
  });
  return out.sort((a, b) => SORT_FN[q.sort](a, b) || String(a.name).localeCompare(String(b.name)));
}

// ---- presentation (reshapes what scoring already stored; it does not re-score anything) ----

// Splits a stored score into: real issues (with evidence), checks that could not be verified, and checks not scored.
export function findingsOf(score) {
  if (!score?.universal) return { issues: [], inconclusive: [], notScored: [], available: false };
  const rows = [...score.universal.components, ...score.niche.components];
  const label = (r) => ({ scope: r.scope, id: r.id, label: r.label, shared: !!r.shared });
  const issues = [], inconclusive = [], notScored = [];
  for (const r of rows) {
    if (r.status === 'issue' && r.evidence) issues.push({ ...label(r), evidence: r.evidence, points: r.points, confidence: r.confidence ?? null, counted: r.points > 0, note: r.overlapWith ? `Same problem as "${rows.find((x) => x.id === r.overlapWith)?.label}", counted once` : r.outcome === 'Issue (no points)' ? 'No points awarded' : null });
    else if (r.status === 'inconclusive' || r.status === 'unavailable') inconclusive.push({ ...label(r), status: r.status, reason: r.reason || r.evidence });
    else if (r.outcome === 'Not scored') notScored.push({ ...label(r), reason: r.reason });
  }
  return { issues, inconclusive, notScored, available: true };
}

// Fields the UI needs, computed once on the server.
export function leadView(l, today = localDate()) {
  const f = findingsOf(l.score);
  return {
    ...l,
    followUp: followUpState(l, today),
    niches: leadNiches(l).map((id) => ({ id, label: NICHES[id]?.label || id })),
    categories: (l.associations || []).map((a) => ({ niche: a.niche, id: a.category, label: NICHES[a.niche]?.categories[a.category]?.label || a.category })),
    findings: f,
    scoreParts: l.score?.universal ? {
      universal: { points: l.score.universal.points, max: l.score.universal.max },
      niche: { points: l.score.niche.points, max: l.score.niche.max, label: l.score.niche.nicheLabel },
      reputation: { points: l.score.reputation.points, max: l.score.reputation.max },
      contactability: { points: l.score.contactability.points, max: l.score.contactability.max },
    } : null,
  };
}
