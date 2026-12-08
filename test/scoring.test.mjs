// Phase 3: evidence-based scoring and recommendations. Pure functions on stored data; no network of any kind.
import test from 'node:test';
import assert from 'node:assert/strict';
import { NICHES } from '../app/niches.mjs';
import { UNIVERSAL_CHECKS } from '../app/checks/universal.mjs';
import { scoreLead, effectiveMax, FORMULA } from '../app/scoring.mjs';
import { recommend } from '../app/recommend.mjs';

const EMAIL = [{ email: 'owner@example.com', sourceUrl: 'http://x/contact' }];
const issue = (id) => ({ status: 'issue', evidence: `stored evidence for ${id}` });

// A lead whose every scored check reports an issue, for the given niche.
function worstLead(niche, overrides = {}) {
  const checks = {};
  for (const c of UNIVERSAL_CHECKS) checks[c.id] = c.id === 'speed' ? { ...issue(c.id), value: 20 } : issue(c.id);
  const nicheChecks = { [niche]: Object.fromEntries(NICHES[niche].checks.map((c) => [c.id, issue(c.id)])) };
  return { website: 'http://x', rating: 5, reviewCount: 500, phone: '555', associations: [{ niche, category: 'x' }],
    analysis: { checked: true, emails: EMAIL, checks, nicheChecks }, ...overrides };
}
const ids = Object.keys(NICHES);

test('formula: groups sum to 100 and every niche can earn exactly its 35 conversion points', () => {
  assert.equal(Object.values(FORMULA).reduce((a, b) => a + b, 0), 100);
  for (const niche of ids) {
    const s = scoreLead(worstLead(niche));
    assert.equal(effectiveMax(s.niche.components), FORMULA.niche, `${niche}: overlap-adjusted maximum`);
    assert.equal(effectiveMax(s.universal.components), FORMULA.universal);
    assert.equal(s.universal.points, 35); assert.equal(s.niche.points, 35);
    assert.equal(s.reputation.points, 15); assert.equal(s.contactability.points, 15);
    assert.equal(s.total, 100, niche);
  }
});

test('overlap: checks describing one problem are counted once, the largest wins', () => {
  // Plumbing: tap-to-call (12) and contact visibility (4) are the same "phone" problem; quote form (12) and CTA (5) the same "primary action".
  const lead = worstLead('plumbing_hvac');
  const s = scoreLead(lead);
  const byId = Object.fromEntries(s.niche.components.map((r) => [r.id, r]));
  assert.equal(byId.telLink.points, 12); assert.equal(byId.contactVisibility.points, 0);
  assert.equal(byId.contactVisibility.overlapWith, 'telLink'); assert.equal(byId.contactVisibility.outcome, 'Overlap (counted once)');
  assert.equal(byId.quoteForm.points, 12); assert.equal(byId.cta.points, 0); assert.equal(byId.cta.overlapWith, 'quoteForm');
  // if the larger member is not an issue, the smaller one still counts (nothing is lost)
  lead.analysis.nicheChecks.plumbing_hvac.telLink = { status: 'pass', evidence: 'tel link found' };
  const s2 = scoreLead(lead);
  assert.equal(s2.niche.components.find((r) => r.id === 'contactVisibility').points, 4);
  // dental / real estate: booking or contact form against the shared CTA
  for (const [niche, big, max] of [['dental', 'booking', 12], ['real_estate', 'contactForm', 6]]) {
    const rows = scoreLead(worstLead(niche)).niche.components;
    assert.equal(rows.find((r) => r.id === big).points, max);
    assert.equal(rows.find((r) => r.id === 'cta').points, 0);
    assert.equal(rows.find((r) => r.id === 'cta').overlapWith, big);
  }
  // the overlapped finding is attached to the counted recommendation, not repeated
  const recs = recommend(worstLead('plumbing_hvac'));
  assert.ok(!recs.some((r) => r.checkId === 'cta' || r.checkId === 'contactVisibility'));
  assert.deepEqual(recs.find((r) => r.checkId === 'quoteForm').related.map((x) => x.check), ['Call-to-action above the fold']);
});

test('inconclusive, unavailable and missing results score 0 and are marked Not scored with a reason', () => {
  for (const niche of ids) {
    const lead = worstLead(niche);
    for (const def of NICHES[niche].checks) lead.analysis.nicheChecks[niche][def.id] = { status: 'inconclusive', evidence: 'page is rendered by JavaScript' };
    lead.analysis.checks.speed = { status: 'unavailable', evidence: 'no PageSpeed key configured' };
    delete lead.analysis.checks.viewport; // missing entirely
    const s = scoreLead(lead);
    const rows = Object.fromEntries([...s.universal.components, ...s.niche.components].map((r) => [`${r.scope}/${r.id}`, r]));
    for (const def of NICHES[niche].checks) {
      const r = rows[`${niche}/${def.id}`];
      assert.equal(r.points, 0); assert.equal(r.outcome, 'Not scored'); assert.match(r.reason, /JavaScript/);
      assert.ok(s.notScored.includes(`${niche}/${def.id}`));
    }
    assert.equal(rows['universal/speed'].outcome, 'Not scored'); assert.match(rows['universal/speed'].reason, /PageSpeed/);
    assert.equal(rows['universal/viewport'].outcome, 'Not scored'); assert.match(rows['universal/viewport'].reason, /no stored result/);
    assert.equal(rows['universal/speed'].points + rows['universal/viewport'].points, 0);
    // none of them produce a recommendation
    const rec = recommend(lead, s).map((r) => r.checkId);
    for (const def of NICHES[niche].checks) assert.ok(!rec.includes(def.id));
    assert.ok(!rec.includes('speed') && !rec.includes('viewport'));
    assert.match(JSON.stringify(s.categories.universal.reasons), /Not scored: Mobile PageSpeed/);
  }
});

test('an issue without stored evidence earns nothing and produces no recommendation', () => {
  const lead = worstLead('dental');
  lead.analysis.nicheChecks.dental.booking = { status: 'issue' };
  lead.analysis.checks.https = { status: 'issue', evidence: '' };
  const s = scoreLead(lead);
  const booking = s.niche.components.find((r) => r.id === 'booking');
  assert.equal(booking.points, 0); assert.equal(booking.outcome, 'Not scored'); assert.match(booking.reason, /no evidence/);
  assert.equal(s.universal.components.find((r) => r.id === 'https').points, 0);
  const recs = recommend(lead, s);
  assert.ok(!recs.some((r) => r.checkId === 'booking' || r.checkId === 'https'));
  // with booking unscored, the CTA no longer overlaps with it and counts on its own
  assert.equal(s.niche.components.find((r) => r.id === 'cta').points, 4);
});

test('unanalysed and unreachable sites score 0 for website checks; profile facts still count', () => {
  const lead = { website: 'http://x', rating: 4.8, reviewCount: 120, phone: '1', associations: [{ niche: 'dental', category: 'dentist' }], analysis: { checked: false, reason: 'unreachable: ECONNREFUSED' } };
  const s = scoreLead(lead);
  assert.equal(s.universal.points + s.niche.points, 0);
  assert.ok(s.universal.components.every((r) => r.outcome === 'Not scored' && /unreachable/.test(r.reason)));
  assert.ok(s.reputation.points > 0 && s.contactability.points === 5); // phone 3 + website 2, no email found
  assert.equal(recommend(lead, s).length, 0);
});

test('every recommendation points at stored evidence and is niche-specific', () => {
  const wording = { plumbing_hvac: /tel:|quote|emergency/i, dental: /Book an appointment|booking/i, real_estate: /valuation|listings|enquiry/i };
  for (const niche of ids) {
    const lead = worstLead(niche);
    const recs = recommend(lead);
    assert.ok(recs.length >= NICHES[niche].checks.length - 1);
    for (const r of recs) {
      assert.ok(r.evidence && r.title && r.observed && r.why && r.improvement, `${r.id} is complete`);
      assert.ok(r.points > 0 && ['high', 'medium', 'low'].includes(r.priority));
      const stored = r.scope === 'universal' ? lead.analysis.checks[r.checkId] : lead.analysis.nicheChecks[niche][r.checkId];
      assert.equal(r.evidence, stored.evidence, `${r.id} cites the stored text`);
    }
    for (const def of NICHES[niche].checks) assert.ok(recs.some((r) => r.checkId === def.id && r.scope === niche) || def.score.overlap, `${niche}/${def.id} has a recommendation`);
    assert.ok(recs.some((r) => wording[niche].test(r.improvement)), `${niche} advice uses its own wording`);
    assert.deepEqual(recs.map((r) => r.points), recs.map((r) => r.points).sort((a, b) => b - a));
  }
  // niche vocabulary does not leak across niches
  const dental = recommend(worstLead('dental')).map((r) => r.improvement).join(' ');
  assert.doesNotMatch(dental, /quote|emergency|valuation/i);
  const re = recommend(worstLead('real_estate')).map((r) => r.improvement).join(' ');
  assert.doesNotMatch(re, /quote|emergency|appointment/i);
});

test('a business found by several niches is scored under its first niche only', () => {
  const lead = worstLead('dental');
  lead.associations = [{ niche: 'dental', category: 'dentist' }, { niche: 'real_estate', category: 'agent' }];
  lead.analysis.nicheChecks.real_estate = Object.fromEntries(NICHES.real_estate.checks.map((c) => [c.id, issue(c.id)]));
  const s = scoreLead(lead);
  assert.equal(s.primaryNiche, 'dental'); assert.equal(s.niche.id, 'dental');
  assert.equal(s.otherNiches[0].id, 'real_estate'); assert.equal(s.otherNiches[0].scored, false);
  assert.ok(s.otherNiches[0].components.every((r) => r.points === 0));
  assert.equal(s.total, 100);
  assert.ok(recommend(lead, s).every((r) => r.scope !== 'real_estate'));
});

test('score is bounded 0-100 and no stored check results give no website or conversion points', () => {
  const s = scoreLead({ website: 'http://x', rating: null, reviewCount: 0, associations: [{ niche: 'real_estate', category: 'agent' }], analysis: { checked: true, emails: [], checks: {}, nicheChecks: {} } });
  assert.equal(s.universal.points + s.niche.points, 0); assert.equal(s.total, 2); assert.equal(s.band, 'low'); // only the listed website (2)
  assert.ok(s.total >= 0 && s.total <= 100);
});
