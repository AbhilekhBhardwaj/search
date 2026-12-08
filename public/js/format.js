// Pure helpers (no DOM), shared by the views and covered by tests.
export const bandOf = (total, high = 60, medium = 35) => (total == null ? 'none' : total >= high ? 'high' : total >= medium ? 'medium' : 'low');
export const pct = (used, cap) => (cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : 100);
export const money = (n) => `$${Number(n || 0).toFixed(Number(n) > 0 && Number(n) < 1 ? 3 : 2)}`;

export function fmtDate(iso) {
  if (!iso) return 'Unknown date';
  const d = new Date(iso.length === 10 ? `${iso}T12:00:00` : iso);
  return Number.isNaN(d.getTime()) ? 'Unknown date' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

export const followUpLabel = (lead) => (lead.followUp === 'overdue' ? `Follow-up overdue (${fmtDate(lead.nextFollowUp)})` : lead.followUp === 'due' ? 'Follow-up due today' : lead.nextFollowUp ? `Follow-up ${fmtDate(lead.nextFollowUp)}` : null);

// Query string for /api/leads and /api/export.csv. Empty values are left out; the server validates and applies them.
export function buildLeadQuery(f = {}) {
  const p = new URLSearchParams();
  const values = { ids: f.ids?.join(','), saved: f.saved ? '1' : '', niche: f.niche, status: f.status, minScore: f.minScore, hasEmail: f.hasEmail, followUp: f.followUp, q: f.text, sort: f.sort };
  for (const [k, v] of Object.entries(values)) {
    if (v !== undefined && v !== null && String(v).trim() !== '') p.set(k, String(v).trim());
  }
  return p.toString();
}

export const deltaLabel = (d) => (d == null ? 'n/a' : d > 0 ? `+${d}` : d < 0 ? `−${Math.abs(d)}` : 'no change');

// An estimate response -> one sentence for the search form.
export function describeEstimate(e) {
  if (!e) return '';
  const base = `Up to ${e.maxRequests} Google Places request${e.maxRequests === 1 ? '' : 's'} for ${e.queries} search${e.queries === 1 ? '' : 'es'}.`;
  if (!e.allowed) return `${base} Blocked: ${e.reason}`;
  return e.coveredByFreeTier ? `${base} Covered by the free allowance, so $0.00 charged (list price ${money(e.listPriceUsd)}).` : `${base} About ${money(e.chargedUsd)} would be charged beyond the free allowance.`;
}
