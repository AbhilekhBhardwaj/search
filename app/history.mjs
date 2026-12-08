// Read-only views over a lead's analysis history. Nothing here writes: snapshots are appended by the store when a
// newer analysis replaces an older one, and are never edited or deleted.
import { findCheck } from './checks/index.mjs';
import { findingsOf } from './leads-query.mjs';

// Check results of one analysis keyed "universal/<id>" or "<niche>/<id>". Mirrored legacy copies are skipped.
function checkMap(analysis) {
  const out = new Map();
  if (!analysis?.checked) return out;
  const nicheIds = new Set(Object.values(analysis.nicheChecks || {}).flatMap((c) => Object.keys(c)));
  for (const [id, r] of Object.entries(analysis.checks || {})) if (!nicheIds.has(id)) out.set(`universal/${id}`, r);
  for (const [niche, checks] of Object.entries(analysis.nicheChecks || {})) for (const [id, r] of Object.entries(checks)) out.set(`${niche}/${id}`, r);
  return out;
}
const labelOf = (key) => { const [scope, id] = key.split('/'); return findCheck(scope, id)?.label || id; };
const kindOf = (from, to) => {
  if (from === 'issue' && to !== 'issue') return to === 'pass' ? 'resolved' : to === null ? 'check-removed' : 'no-longer-verifiable';
  if (to === 'issue') return 'new-issue';
  if (to === 'inconclusive' || to === 'unavailable') return 'no-longer-verifiable';
  return 'changed';
};

// Compares an older result with a newer one. Both are { analysis, score, recommendations, inputs }.
export function diffAnalyses(prev, next) {
  const a = checkMap(prev.analysis), b = checkMap(next.analysis);
  const changes = [];
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const from = a.get(key)?.status ?? null, to = b.get(key)?.status ?? null;
    if (from === to) continue;
    if (from === null && to !== 'issue') continue; // a check that did not exist before is only news if it found an issue
    if (to === null && from !== 'issue') continue;
    changes.push({ check: key, label: labelOf(key), from, to, kind: kindOf(from, to), before: a.get(key)?.evidence ?? null, after: b.get(key)?.evidence ?? null });
  }
  const recIds = (x) => new Map((x.recommendations || []).map((r) => [r.id || r.title, r]));
  const ra = recIds(prev), rb = recIds(next);
  const pa = prev.score?.total ?? null, pb = next.score?.total ?? null;
  return {
    comparable: !!(prev.analysis?.checked && next.analysis?.checked),
    score: { from: pa, to: pb, delta: pa != null && pb != null ? pb - pa : null, fromVersion: prev.score?.version ?? 1, toVersion: next.score?.version ?? 1 },
    changes,
    recommendations: {
      added: [...rb].filter(([k]) => !ra.has(k)).map(([, r]) => r.title),
      removed: [...ra].filter(([k]) => !rb.has(k)).map(([, r]) => r.title),
    },
    inputs: ['rating', 'reviewCount', 'website', 'phone'].filter((k) => (prev.inputs?.[k] ?? null) !== (next.inputs?.[k] ?? null)).map((k) => ({ field: k, from: prev.inputs?.[k] ?? null, to: next.inputs?.[k] ?? null })),
    note: pa != null && pb != null && (prev.score?.version ?? 1) !== (next.score?.version ?? 1) ? 'The scoring formula changed between these analyses, so the score difference is partly due to the formula.' : null,
  };
}

const current = (lead) => ({
  analysisAt: lead.analysis?.checkedAt ?? null, recordedAt: lead.updatedAt ?? lead.analysis?.checkedAt ?? null,
  analysis: lead.analysis ?? null, score: lead.score ?? null, recommendations: lead.recommendations ?? null,
  inputs: { rating: lead.rating ?? null, reviewCount: lead.reviewCount ?? null, website: lead.website ?? null, phone: lead.phone ?? null },
});

const brief = (snap, index, isCurrent) => ({
  index, current: isCurrent, analysisAt: snap.analysisAt, recordedAt: snap.recordedAt, supersededAt: snap.supersededAt ?? null,
  score: snap.score?.total ?? null, band: snap.score?.band ?? null, scoreVersion: snap.score?.version ?? 1,
  checked: !!snap.analysis?.checked, reason: snap.analysis?.checked === false ? snap.analysis.reason ?? null : null,
});

// index 0..n-1 are archived snapshots (oldest first); index n is the current result.
export function historyOf(lead, archived) {
  const all = [...archived.map((s) => ({ ...s })), current(lead)];
  const entries = all.map((s, i) => brief(s, i, i === all.length - 1)).reverse(); // newest first
  const diff = all.length > 1 ? { ...diffAnalyses(all[all.length - 2], all[all.length - 1]), fromIndex: all.length - 2, toIndex: all.length - 1 } : null;
  return { leadId: lead.id, name: lead.name, entries, diff };
}

export function snapshotAt(lead, archived, index) {
  const all = [...archived, current(lead)];
  const snap = all[index];
  if (!snap) return null;
  return { ...brief(snap, index, index === all.length - 1), analysis: snap.analysis, score: snap.score, recommendations: snap.recommendations, inputs: snap.inputs, findings: findingsOf(snap.score) };
}
