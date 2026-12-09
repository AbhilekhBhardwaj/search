// Recommendations come from the same check definitions as the score (app/checks/*.mjs, app/niches.mjs). A
// recommendation exists only for a check that reported an issue WITH evidence and earned points. Inconclusive and
// unavailable checks never produce one, and findings that overlap with a counted issue are attached to it, not repeated.
import { NICHES } from './niches.mjs';
import { findCheck } from './checks/index.mjs';
import { scoreLead } from './scoring.mjs';

const priority = (points) => (points >= 10 ? 'high' : points >= 5 ? 'medium' : 'low');

export function recommend(lead, score = scoreLead(lead)) {
  const rows = [...score.universal.components, ...score.niche.components];
  const out = [];
  for (const r of rows) {
    if (r.points <= 0 || !r.evidence) continue;
    const def = findCheck(r.shared ? 'universal' : r.scope, r.id);
    const advice = def?.advice;
    if (!advice) continue;
    const improve = (r.shared && NICHES[r.scope]?.scoring.shared[r.id]?.improve) || advice.improve;
    const related = rows.filter((x) => x.overlapWith === r.id && x.evidence).map((x) => ({ check: x.label, evidence: x.evidence }));
    out.push({
      id: `${r.scope}/${r.id}`, checkId: r.id, scope: r.shared ? 'universal' : r.scope, ref: r.ref,
      title: advice.title, observed: advice.issue, evidence: r.evidence, why: advice.why, improvement: improve,
      points: r.points, priority: priority(r.points), confidence: r.confidence ?? null, related, analysisAt: score.analysisAt,
      action: improve, // legacy field name used by the current UI
    });
  }
  return out.sort((a, b) => b.points - a.points);
}
