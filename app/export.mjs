// CSV export of leads. Uses the existing toCsv; adds protection against spreadsheet formula injection,
// since business names and site text are untrusted.
import { toCsv } from '../lead-screener.mjs';

export const EXPORT_COLUMNS = [
  'business_name', 'trade', 'address', 'website', 'phone', 'google_rating', 'review_count', 'google_maps_url',
  'email', 'email_source_url', 'email_status', 'mobile_speed', 'website_issues', 'recommendations',
  'opportunity_score', 'score_band', 'score_reasons', 'status', 'saved', 'discovered', 'outreach_date', 'next_follow_up', 'notes',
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
    const issues = Object.entries(c).filter(([, v]) => v.status === 'issue').map(([, v]) => v.evidence);
    const reasons = Object.values(l.score?.categories || {}).flatMap((cat) => cat.reasons.filter((r) => r.points > 0).map((r) => `+${r.points} ${r.text}`));
    return [
      l.name, (l.trades || []).join('/'), l.address, l.website || '', l.phone || '', l.rating ?? '', l.reviewCount ?? '', l.mapsUrl || '',
      email?.email || '', email?.sourceUrl || '', email ? 'found' : 'unavailable',
      c.speed?.value ?? 'unavailable', issues.join(' | '), (l.recommendations || []).map((r) => r.title).join(' | '),
      l.score?.total ?? '', l.score?.band ?? '', reasons.join(' | '), l.status, l.saved ? 'yes' : 'no',
      l.discoveredAt?.slice(0, 10) || '', l.outreachDate || '', l.nextFollowUp || '', l.notes || '',
    ].map(safe);
  });
  return '﻿' + toCsv([EXPORT_COLUMNS, ...rows]);
}
