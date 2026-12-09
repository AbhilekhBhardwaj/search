// Explainable opportunity score, 0-100. It ranks how much a business could improve its website and online enquiries,
// plus how established and reachable the business is. It is NOT a prediction that the business will buy.
//
//   Universal website quality   35   viewport 10, mobile speed 10, HTTPS 7, broken links 4, copyright year 4
//   Niche conversion            35   the niche's own checks plus shared checks (call-to-action, phone visibility);
//                                    weights live on each check definition and in app/niches.mjs
//   Reputation                  15   Google rating (4-7) + review count (4-8)
//   Contactability              15   public email 10, phone 3, website 2
//
// Rules that keep it honest:
//   * Points are only ever awarded for a stored check whose status is "issue" AND that carries evidence text, or for a
//     stored profile fact (rating, review count, phone, email). There are no deductions, only opportunity points.
//   * "inconclusive" and "unavailable" checks, missing results, unanalysed and unreachable sites score 0 and are
//     labelled "Not scored" with the reason. Nothing is assumed missing.
//   * Checks that describe one underlying problem share an overlap group; the group counts once (its largest member).
//   * The business is scored under its FIRST niche (the search that found it first). Other niches' results are shown
//     for reference but not scored.
import { NICHES, DEFAULT_NICHE } from './niches.mjs';
import { UNIVERSAL_CHECKS, WEBSITE_PRESENCE } from './checks/universal.mjs';

export const SCORE_VERSION = 3;
export const FORMULA = { universal: 35, niche: 35, reputation: 15, contactability: 15 }; // sums to 100
export const HIGH_THRESHOLD = 60;
export const MEDIUM_THRESHOLD = 35;
export const CATEGORY_LABELS = {
  universal: 'Universal website quality', niche: 'Niche conversion', reputation: 'Business reputation', contactability: 'Contactability',
};

const NOT_SCORED = 'Not scored';

// One row of the breakdown. `max` is what the check can earn; `points` what it did earn.
function row({ scope, id, label, max, status, points = 0, evidence = null, outcome, reason = null, ref, overlap }) {
  return { scope, id, label, max, status, points, outcome, evidence, reason, ref, overlap: overlap || null, overlapWith: null };
}

// Turns one stored check result into a scored (or explicitly unscored) row.
// `confidence` is carried along for display only; it never changes points.
function evaluate(args) {
  return { ...evaluateRow(args), confidence: args.result?.confidence ?? null };
}

function evaluateRow({ scope, def, max, overlap, result, ref, unscoredReason }) {
  const base = { scope, id: def.id, label: def.label, max, ref, overlap };
  if (unscoredReason) return row({ ...base, status: 'not-run', outcome: NOT_SCORED, reason: unscoredReason });
  if (!result) return row({ ...base, status: 'missing', outcome: NOT_SCORED, reason: 'no stored result for this check (the analysis predates it or it did not run)' });
  const st = result.status;
  if (st === 'issue') {
    if (!result.evidence) return row({ ...base, status: st, outcome: NOT_SCORED, reason: 'the check reported an issue but stored no evidence' });
    const raw = def.score?.points ? def.score.points(result) : max;
    const points = Math.max(0, Math.min(max, Math.round(Number(raw) || 0)));
    return row({ ...base, status: st, points, evidence: result.evidence, outcome: points > 0 ? 'Issue' : 'Issue (no points)' });
  }
  if (st === 'pass') return row({ ...base, status: st, evidence: result.evidence || null, outcome: 'Passed' });
  if (st === 'info') return row({ ...base, status: st, evidence: result.evidence || null, outcome: 'Info (no points)' });
  if (st === 'inconclusive' || st === 'unavailable') return row({ ...base, status: st, evidence: result.evidence || null, outcome: NOT_SCORED, reason: result.evidence || `the check was ${st}` });
  return row({ ...base, status: String(st), outcome: NOT_SCORED, reason: `unrecognised result status "${st}"` });
}

// Within each overlap group only the largest awarded row counts; the others are shown with 0 and a pointer to it.
function resolveOverlaps(rows) {
  const groups = new Map();
  for (const r of rows) if (r.overlap && r.points > 0) groups.set(r.overlap, [...(groups.get(r.overlap) || []), r]);
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const keep = members.reduce((a, b) => (b.points > a.points ? b : a)); // ties keep the earlier row (niche checks come first)
    for (const m of members) if (m !== keep) { m.overlapWith = keep.id; m.skipped = m.points; m.points = 0; m.outcome = 'Overlap (counted once)'; m.reason = `describes the same problem as "${keep.label}", which is already counted`; }
  }
  return rows;
}

const sum = (rows) => rows.reduce((t, r) => t + r.points, 0);

// The most the rows of one group can earn, counting each overlap group once.
export function effectiveMax(rows) {
  const pools = new Map(); let fixed = 0;
  for (const r of rows) { if (r.overlap) pools.set(r.overlap, Math.max(pools.get(r.overlap) || 0, r.max)); else fixed += r.max; }
  return fixed + [...pools.values()].reduce((a, b) => a + b, 0);
}

function profileRows(lead, analysis) {
  const rep = [], con = [];
  const add = (list, o) => list.push(row({ scope: 'profile', status: o.points > 0 ? 'issue' : 'info', ...o }));
  if (lead.rating != null && lead.rating >= 4.3) {
    add(rep, { id: 'rating', label: 'Google rating', max: 7, ref: 'lead.rating', points: Math.min(7, Math.round(4 + ((Math.min(lead.rating, 5) - 4.3) / 0.7) * 3)), evidence: `Google rating ${lead.rating} (4.3+ counts as established)`, outcome: 'Counted' });
  } else add(rep, { id: 'rating', label: 'Google rating', max: 7, ref: 'lead.rating', points: 0, evidence: lead.rating != null ? `Google rating ${lead.rating} (below 4.3)` : 'No Google rating stored', outcome: NOT_SCORED, reason: 'no qualifying rating stored' });
  if (lead.reviewCount >= 30) {
    add(rep, { id: 'reviews', label: 'Google review count', max: 8, ref: 'lead.reviewCount', points: Math.min(8, 4 + Math.round((Math.log10(lead.reviewCount / 30) / Math.log10(100 / 30)) * 4)), evidence: `${lead.reviewCount} Google reviews (30+ counts as established)`, outcome: 'Counted' });
  } else add(rep, { id: 'reviews', label: 'Google review count', max: 8, ref: 'lead.reviewCount', points: 0, evidence: `${lead.reviewCount ?? 0} Google reviews stored`, outcome: NOT_SCORED, reason: 'fewer than 30 reviews' });

  const email = analysis?.emails?.[0];
  if (email) add(con, { id: 'email', label: 'Public email', max: 10, ref: 'analysis.emails[0]', points: 10, evidence: `Public email found: ${email.email} (source: ${email.sourceUrl})`, outcome: 'Counted' });
  else add(con, { id: 'email', label: 'Public email', max: 10, ref: 'analysis.emails', points: 0, evidence: null, outcome: NOT_SCORED, reason: 'no public email found on the homepage, /contact or /about' });
  if (lead.phone) add(con, { id: 'phone', label: 'Phone listed', max: 3, ref: 'lead.phone', points: 3, evidence: `Phone number listed: ${lead.phone}`, outcome: 'Counted' });
  else add(con, { id: 'phone', label: 'Phone listed', max: 3, ref: 'lead.phone', points: 0, evidence: null, outcome: NOT_SCORED, reason: 'no phone number stored' });
  if (lead.website) add(con, { id: 'website', label: 'Website listed', max: 2, ref: 'lead.website', points: 2, evidence: `Website listed: ${lead.website}`, outcome: 'Counted' });
  else add(con, { id: 'website', label: 'Website listed', max: 2, ref: 'lead.website', points: 0, evidence: null, outcome: NOT_SCORED, reason: 'no website stored' });
  return { rep, con };
}

export function scoreLead(lead) {
  const an = lead.analysis;
  const hasSite = !!lead.website;
  const analysed = hasSite && !!an?.checked;
  const why = !hasSite ? 'no website to check' : !an ? 'website not analysed yet' : `website not analysed (${an.reason || 'unknown reason'})`;
  const unscored = analysed ? null : why;

  const assoc = lead.associations?.length ? lead.associations : (lead.trades || []).map((category) => ({ niche: DEFAULT_NICHE, category }));
  const nicheIds = [...new Set(assoc.map((a) => a.niche).filter((n) => NICHES[n]))];
  if (!nicheIds.length) nicheIds.push(DEFAULT_NICHE);
  const primary = nicheIds[0];

  // ---- universal website quality ----
  const universal = [];
  if (!hasSite) {
    universal.push(row({ scope: 'universal', id: WEBSITE_PRESENCE.id, label: WEBSITE_PRESENCE.label, max: WEBSITE_PRESENCE.score.max, ref: 'lead.website', status: 'issue', points: WEBSITE_PRESENCE.score.max, outcome: 'Issue',
      evidence: lead.listedProfileUrl ? `Google lists a social/directory page (${lead.listedProfileUrl}) instead of its own website` : 'No website listed on the Google Business Profile (a site may exist elsewhere)' }));
  }
  for (const def of UNIVERSAL_CHECKS.filter((c) => c.score)) {
    universal.push(evaluate({ scope: 'universal', def, max: def.score.max, result: an?.checks?.[def.id], ref: `analysis.checks.${def.id}`, unscoredReason: unscored }));
  }

  // ---- niche conversion (primary niche only counts) ----
  const nicheRows = (id) => {
    const n = NICHES[id];
    const rows = n.checks.map((def) => evaluate({ scope: id, def, max: def.score.max, overlap: def.score.overlap, result: an?.nicheChecks?.[id]?.[def.id], ref: `analysis.nicheChecks.${id}.${def.id}`, unscoredReason: unscored }));
    for (const [checkId, w] of Object.entries(n.scoring.shared)) {
      const def = UNIVERSAL_CHECKS.find((c) => c.id === checkId);
      rows.push({ ...evaluate({ scope: id, def, max: w.max, overlap: w.overlap, result: an?.checks?.[checkId], ref: `analysis.checks.${checkId}`, unscoredReason: unscored }), shared: true });
    }
    return rows;
  };
  const niche = nicheRows(primary);
  resolveOverlaps(niche);

  const otherNiches = nicheIds.slice(1).map((id) => ({
    id, label: NICHES[id].label, scored: false,
    note: `Shown for reference only: this business is scored under ${NICHES[primary].label}, the niche that found it first.`,
    components: nicheRows(id).map((r) => ({ ...r, skipped: r.points, points: 0, outcome: r.points > 0 ? 'Issue (not scored: other niche)' : r.outcome })),
  }));

  const { rep, con } = profileRows(lead, an);

  const group = (label, max, rows) => ({ label, max, points: Math.min(max, sum(rows)), components: rows });
  const groups = {
    universal: group(CATEGORY_LABELS.universal, FORMULA.universal, universal),
    niche: { ...group(`${CATEGORY_LABELS.niche} (${NICHES[primary].label})`, FORMULA.niche, niche), id: primary, nicheLabel: NICHES[primary].label },
    reputation: group(CATEGORY_LABELS.reputation, FORMULA.reputation, rep),
    contactability: group(CATEGORY_LABELS.contactability, FORMULA.contactability, con),
  };
  const total = Math.max(0, Math.min(100, Object.values(groups).reduce((t, g) => t + g.points, 0)));
  const band = total >= HIGH_THRESHOLD ? 'high' : total >= MEDIUM_THRESHOLD ? 'medium' : 'low';

  // Compact view used by the current UI and CSV: awarded points, overlaps and "Not scored" reasons.
  const categories = Object.fromEntries(Object.entries(groups).map(([k, g]) => [k, {
    label: g.label, max: g.max, points: g.points,
    reasons: g.components.filter((r) => r.points > 0 || r.outcome === NOT_SCORED || r.overlapWith).map((r) => ({
      points: r.points,
      text: r.points > 0 ? r.evidence : r.outcome === NOT_SCORED ? `Not scored: ${r.label}: ${r.reason}` : `${r.label}: ${r.outcome}: ${r.reason}`,
    })),
  }]));

  return {
    version: SCORE_VERSION, total, band, formula: FORMULA, analysisAt: an?.checkedAt || null,
    primaryNiche: primary, ...groups, otherNiches,
    notScored: [...universal, ...niche, ...rep, ...con].filter((r) => r.outcome === NOT_SCORED).map((r) => `${r.scope}/${r.id}`),
    categories,
  };
}
