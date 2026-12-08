// CSV export of leads. Uses the existing toCsv; adds protection against spreadsheet formula injection,
// since business names and site text are untrusted.
import { toCsv } from '../lead-screener.mjs';
import { NICHES } from './niches.mjs';
import { findingsOf } from './leads-query.mjs';

export const EXPORT_COLUMNS = [
  'business_name', 'niche', 'category', 'address', 'website', 'phone', 'google_rating', 'review_count', 'google_maps_url',
  'email', 'email_source_url', 'email_status', 'mobile_speed', 'website_issues', 'inconclusive_checks', 'recommendations',
  'opportunity_score', 'universal_score', 'niche_score', 'score_band', 'score_reasons', 'status', 'saved', 'discovered', 'outreach_date', 'next_follow_up', 'notes',
];

const safe = (v) => {
  if (v == null) return '';
  const s = String(v);
  if (/^[=@\t\r]/.test(s)) return `'${s}`;
  if (/^[+-]/.test(s) && !/^[+-][\d\s().-]+$/.test(s)) return `'${s}`;
  return s;
};

export function leadsToCsv(leads) {
  const rows = leads.map((l) => {
    const c = l.analysis?.checks || {};
    const email = l.analysis?.emails?.[0];
    const f = findingsOf(l.score);
    // Scores before v3 have no per-check breakdown; fall back to the stored universal check results for those.
    const issues = f.available ? f.issues.map((i) => i.evidence) : Object.values(c).filter((v) => v.status === 'issue').map((v) => v.evidence);
    const unverified = f.inconclusive.map((i) => `${i.label}: ${i.reason}`);
    const niches = [...new Set((l.associations || []).map((a) => a.niche))].map((n) => NICHES[n]?.label || n);
    const cats = (l.associations || []).map((a) => NICHES[a.niche]?.categories[a.category]?.label || a.category);
    const reasons = Object.values(l.score?.categories || {}).flatMap((cat) => cat.reasons.filter((r) => r.points > 0).map((r) => `+${r.points} ${r.text}`));
    return [
      l.name, niches.join(' | '), [...new Set(cats)].join(' | '), l.address, l.website || '', l.phone || '', l.rating ?? '', l.reviewCount ?? '', l.mapsUrl || '',
      email?.email || '', email?.sourceUrl || '', email ? 'found' : 'unavailable',
      c.speed?.value ?? 'unavailable', issues.join(' | '), unverified.join(' | '),
      (l.recommendations || []).map((r) => (r.improvement ? `${r.title}: ${r.improvement}` : r.title)).join(' | '),
      l.score?.total ?? '', l.score?.universal?.points ?? '', l.score?.niche?.points ?? '', l.score?.band ?? '', reasons.join(' | '), l.status, l.saved ? 'yes' : 'no',
      l.discoveredAt?.slice(0, 10) || '', l.outreachDate || '', l.nextFollowUp || '', l.notes || '',
    ].map(safe);
  });
  return '﻿' + toCsv([EXPORT_COLUMNS, ...rows]);
}
