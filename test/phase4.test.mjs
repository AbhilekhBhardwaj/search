// Phase 4: lead management API, history, usage warnings and front-end modules. No network: leads are seeded straight
// into a temporary store and discovery is mocked, so no Google or website request is ever made.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createStore, STATUSES, migrateStatus } from '../app/store.mjs';
import { createServer } from '../app/server.mjs';
import { NICHES } from '../app/niches.mjs';
import { UNIVERSAL_CHECKS } from '../app/checks/universal.mjs';
import { scoreLead } from '../app/scoring.mjs';
import { recommend } from '../app/recommend.mjs';
import { localDate, followUpState, parseLeadQuery, selectLeads } from '../app/leads-query.mjs';
import { bandOf, buildLeadQuery, describeEstimate, followUpLabel, pct, deltaLabel, money } from '../public/js/format.js';

const tmp = () => mkdtempSync(path.join(tmpdir(), 'lf4-'));
const day = (offset) => { const d = new Date(); d.setDate(d.getDate() + offset); return localDate(d); };

// A lead for `niche`. `issues` / `unsure` list niche check ids; everything else passes. Scores and recommendations are
// produced by the real scoring code, so the API is tested against realistic stored data.
function mkLead(id, niche, { issues = [], unsure = [], universalIssues = [], email = true, rating = 4.6, reviews = 80, at = '2026-12-01T10:00:00.000Z', ...rest } = {}) {
  const checks = Object.fromEntries(UNIVERSAL_CHECKS.map((c) => [c.id, universalIssues.includes(c.id)
    ? { status: 'issue', evidence: `universal evidence ${c.id}`, ...(c.id === 'speed' ? { value: 30 } : {}) } : { status: 'pass', evidence: `ok ${c.id}`, ...(c.id === 'speed' ? { value: 90 } : {}) }]));
  const nicheChecks = { [niche]: Object.fromEntries(NICHES[niche].checks.map((c) => [c.id, issues.includes(c.id) ? { status: 'issue', evidence: `evidence ${c.id}` }
    : unsure.includes(c.id) ? { status: 'inconclusive', evidence: `could not tell ${c.id}` } : { status: 'pass', evidence: `ok ${c.id}` }])) };
  const lead = { id, name: `Biz ${id}`, address: 'Somewhere', website: `http://${id}.example`, phone: '555', rating, reviewCount: reviews, associations: [{ niche, category: Object.keys(NICHES[niche].categories)[0] }],
    analysis: { checked: true, checkedAt: at, emails: email ? [{ email: `${id}@x.com`, sourceUrl: `http://${id}.example/contact`, type: 'generic' }] : [], checks, nicheChecks }, updatedAt: at, ...rest };
  lead.score = scoreLead(lead); lead.recommendations = recommend(lead, lead.score);
  return lead;
}

async function boot(t, { env = {}, seed = [], discoverFn } = {}) {
  const dir = tmp();
  const store = createStore(path.join(dir, 'store.json'));
  for (const l of seed) store.upsert(l);
  const srv = createServer({ env: { GOOGLE_PLACES_API_KEY: 'K', ...env }, store, jobsOverrides: discoverFn ? { discoverFn } : {} });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  const J = (method, p, body) => fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  return { base, store, dir, J, get: async (p) => (await fetch(base + p)).json() };
}
const seedAll = () => [
  mkLead('plumb', 'plumbing_hvac', { issues: ['telLink', 'quoteForm'], universalIssues: ['viewport'] }),
  mkLead('dent', 'dental', { issues: ['booking'], unsure: ['insurance'], email: false }),
  mkLead('house', 'real_estate', { issues: [], rating: 4.4 }),
];

test('front end: pages and modules are served, with no inline script and no path tricks', async (t) => {
  const { base } = await boot(t);
  const html = await (await fetch(`${base}/`)).text();
  assert.match(html, /<script src="\/js\/main\.js" type="module">/);
  assert.doesNotMatch(html, /<script(?![^>]*src=)/); assert.doesNotMatch(html, /\son\w+\s*=/);
  for (const id of ['search-form', 'country', 'city', 'niche', 'category', 'limit', 'estimate', 'usage-panel', 'cards', 'history-dialog', 'f-niche', 'f-status', 'f-score', 'f-email', 'f-follow', 'f-sort', 'export']) assert.match(html, new RegExp(`id="${id}"`), id);
  for (const m of ['main', 'dom', 'format', 'search-view', 'leads-view', 'history-view', 'usage-view']) {
    const r = await fetch(`${base}/js/${m}.js`);
    assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /javascript/);
  }
  assert.equal((await fetch(`${base}/js/nope.js`)).status, 404);
  assert.equal((await fetch(`${base}/js/..%2Fapp%2Fstore.mjs`)).status, 404);
  assert.equal((await fetch(`${base}/js/../app/store.mjs`)).status, 404);
  assert.equal((await fetch(`${base}/app.js`)).status, 404);
  assert.match((await fetch(`${base}/style.css`)).headers.get('content-type'), /css/);
});

test('the separate CRM integration is gone', async (t) => {
  const { J, get, store } = await boot(t, { seed: seedAll() });
  assert.equal((await J('POST', '/api/leads/plumb/crm', {})).status, 404);
  assert.equal('crmConfigured' in await get('/api/config'), false);
  assert.equal(existsSync(new URL('../app/crm.mjs', import.meta.url)), false);
  assert.equal(store.get('plumb').crmId, undefined);
});

test('statuses: five values, legacy values map and are kept, and the old file is backed up', () => {
  assert.deepEqual(STATUSES, ['New', 'Contacted', 'Interested', 'Won', 'Lost']);
  const map = { 'Not Contacted': 'New', Emailed: 'Contacted', Replied: 'Contacted', 'Call Booked': 'Interested', Quoted: 'Interested', Won: 'Won', Lost: 'Lost', Mystery: 'New' };
  for (const [from, to] of Object.entries(map)) assert.equal(migrateStatus(from), to);
  const dir = tmp(); const file = path.join(dir, 'store.json');
  const leads = Object.fromEntries(Object.keys(map).map((s, i) => [`l${i}`, { id: `l${i}`, name: `L${i}`, status: s, notes: 'mine', saved: true, history: [{ analysisAt: 'x' }], associations: [{ niche: 'dental', category: 'dentist' }] }]));
  leads.l8 = { id: 'l8', name: 'Current', status: 'New', associations: [], history: [] };
  const original = JSON.stringify({ schemaVersion: 2, leads, psi: {} });
  writeFileSync(file, original);
  const s = createStore(file);
  Object.keys(map).forEach((from, i) => {
    const l = s.get(`l${i}`);
    assert.equal(l.status, map[from]);
    if (from !== map[from]) assert.equal(l.legacyStatus, from); else assert.equal(l.legacyStatus, undefined);
    assert.equal(l.notes, 'mine'); assert.equal(l.saved, true); assert.equal(l.history.length, 1);
  });
  assert.equal(s.get('l8').legacyStatus, undefined);
  assert.equal(readFileSync(`${file}.v2.bak`, 'utf8'), original);
  s.flush();
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).schemaVersion, 3);
});

test('tracking: saved, status, notes and dates persist; tracking implies saved; unsave works', async (t) => {
  const { J, get } = await boot(t, { seed: seedAll() });
  let l = await (await J('PATCH', '/api/leads/plumb', { status: 'Interested', notes: 'spoke to owner', outreachDate: '2026-12-02', nextFollowUp: day(-1) })).json();
  assert.equal(l.status, 'Interested'); assert.equal(l.saved, true); assert.equal(l.notes, 'spoke to owner'); assert.equal(l.followUp, 'overdue');
  l = await (await J('PATCH', '/api/leads/plumb', { saved: false })).json();
  assert.equal(l.saved, false);
  assert.equal((await J('PATCH', '/api/leads/plumb', { status: 'Emailed' })).status, 400); // legacy values are no longer accepted
  assert.equal((await J('PATCH', '/api/leads/plumb', { nextFollowUp: '12/12/2026' })).status, 400);
  assert.equal((await J('PATCH', '/api/leads/missing', { saved: true })).status, 404);
  assert.equal((await get('/api/leads?ids=plumb'))[0].notes, 'spoke to owner');
});

test('follow-up indicators: due today, overdue, later; finished leads are never flagged', () => {
  const today = localDate();
  assert.equal(followUpState({ status: 'Contacted', nextFollowUp: day(-3) }), 'overdue');
  assert.equal(followUpState({ status: 'Contacted', nextFollowUp: today }), 'due');
  assert.equal(followUpState({ status: 'Contacted', nextFollowUp: day(2) }), null);
  assert.equal(followUpState({ status: 'Contacted', nextFollowUp: null }), null);
  assert.equal(followUpState({ status: 'Won', nextFollowUp: day(-3) }), null);
  assert.equal(followUpState({ status: 'Lost', nextFollowUp: day(-3) }), null);
  assert.equal(followUpLabel({ followUp: 'due' }), 'Follow-up due today');
  assert.match(followUpLabel({ followUp: 'overdue', nextFollowUp: '2026-12-01' }), /overdue/);
});

test('lead list filters: niche, score, status, email, follow-up, saved, text, ids; and sorting', async (t) => {
  const seed = seedAll();
  const { J, get } = await boot(t, { seed });
  await J('PATCH', '/api/leads/plumb', { status: 'Contacted', nextFollowUp: day(-2) });
  await J('PATCH', '/api/leads/dent', { status: 'Interested', nextFollowUp: localDate() });
  await J('PATCH', '/api/leads/house', { saved: true });
  const names = async (q) => (await get(`/api/leads?${q}`)).map((l) => l.id).sort();
  assert.deepEqual(await names(''), ['dent', 'house', 'plumb']);
  assert.deepEqual(await names('niche=dental'), ['dent']);
  assert.deepEqual(await names('niche=real_estate'), ['house']);
  assert.deepEqual(await names('niche=plumbing_hvac'), ['plumb']);
  assert.deepEqual(await names('niche=all'), ['dent', 'house', 'plumb']);
  assert.deepEqual(await names('status=Contacted,Interested'), ['dent', 'plumb']);
  assert.deepEqual(await names('hasEmail=1'), ['house', 'plumb']);
  assert.deepEqual(await names('hasEmail=0'), ['dent']);
  assert.deepEqual(await names('followUp=overdue'), ['plumb']);
  assert.deepEqual(await names('followUp=due'), ['dent', 'plumb']); // "due" includes overdue
  assert.deepEqual(await names('saved=1'), ['dent', 'house', 'plumb']); // tracking implies saved; house was saved explicitly
  assert.deepEqual(await names('q=biz%20dent'), ['dent']);
  assert.deepEqual(await names('ids=house,dent'), ['dent', 'house']);
  const high = Math.max(...seed.map((l) => l.score.total));
  assert.deepEqual(await names(`minScore=${high}`), seed.filter((l) => l.score.total === high).map((l) => l.id).sort());
  const byScore = (await get('/api/leads?sort=score')).map((l) => l.score.total);
  assert.deepEqual(byScore, [...byScore].sort((a, b) => b - a));
  const byRating = (await get('/api/leads?sort=rating')).map((l) => l.rating);
  assert.deepEqual(byRating, [...byRating].sort((a, b) => b - a));
  assert.equal((await get('/api/leads?sort=name'))[0].name, 'Biz dent');
  for (const bad of ['niche=cars', 'status=Emailed', 'minScore=abc', 'minScore=101', 'hasEmail=maybe', 'followUp=soon', 'sort=magic']) assert.equal((await fetch(`${(await boot(t)).base}/api/leads?${bad}`)).status, 400, bad);
});

test('discovery date sort uses the stored discovery time', () => {
  const leads = [{ id: 'a', name: 'A', discoveredAt: '2026-12-01T00:00:00Z' }, { id: 'b', name: 'B', discoveredAt: '2026-12-05T00:00:00Z' }, { id: 'c', name: 'C', discoveredAt: '2026-12-03T00:00:00Z' }];
  assert.deepEqual(selectLeads(leads, parseLeadQuery(new URLSearchParams('sort=discovered'))).map((l) => l.id), ['b', 'c', 'a']);
});

test('lead view separates real problems from inconclusive and not-scored checks', async (t) => {
  const { get } = await boot(t, { seed: seedAll() });
  const [dent] = await get('/api/leads?niche=dental');
  const f = dent.findings;
  assert.ok(f.available);
  assert.deepEqual(f.issues.filter((i) => i.scope === 'dental').map((i) => i.id), ['booking']);
  assert.ok(f.issues.every((i) => i.evidence));
  assert.deepEqual(f.inconclusive.map((i) => i.id), ['insurance']);
  assert.match(f.inconclusive[0].reason, /could not tell insurance/);
  assert.ok(!f.issues.some((i) => i.id === 'insurance'), 'inconclusive is never listed as a problem');
  assert.deepEqual(dent.niches, [{ id: 'dental', label: 'Dental' }]);
  assert.ok(dent.scoreParts.universal.max === 35 && dent.scoreParts.niche.max === 35 && dent.scoreParts.niche.label === 'Dental');
  assert.equal(dent.recommendations.length > 0 && dent.recommendations.every((r) => r.evidence), true);
});

test('CSV export uses the same filters as the list, with every required column and safe escaping', async (t) => {
  const evil = mkLead('evil', 'real_estate', { issues: ['valuation'], name: '=cmd|"x"', notes: '@SUM(1)' });
  const { base, J } = await boot(t, { seed: [...seedAll(), evil] });
  await J('PATCH', '/api/leads/dent', { status: 'Contacted' });
  const csv = (q) => fetch(`${base}/api/export.csv?${q}`).then((r) => r.text());
  const list = async (q) => (await (await fetch(`${base}/api/leads?${q}`)).json()).map((l) => l.name);
  for (const q of ['niche=dental', 'status=Contacted', 'hasEmail=1', 'minScore=40', 'niche=real_estate&hasEmail=1', 'saved=1', 'sort=name']) {
    const text = await csv(q);
    for (const n of await list(q)) assert.ok(text.includes(n.startsWith('=') ? `'${n.replace(/"/g, '""')}` : n), `${q}: ${n}`);
  }
  const dental = await csv('niche=dental');
  assert.ok(dental.includes('Biz dent') && !dental.includes('Biz plumb') && !dental.includes('Biz house'));
  const header = dental.replace(/^﻿/, '').split(/\r?\n/)[0].split(',');
  for (const col of ['business_name', 'niche', 'category', 'address', 'website', 'phone', 'email', 'email_source_url', 'google_rating', 'review_count', 'opportunity_score', 'universal_score', 'niche_score', 'website_issues', 'inconclusive_checks', 'recommendations', 'status', 'outreach_date', 'next_follow_up', 'notes']) assert.ok(header.includes(col), col);
  assert.match(dental, /Dental/); assert.match(dental, /evidence booking/); assert.match(dental, /Insurance information: could not tell insurance/);
  assert.match(dental, /Add online appointment booking: /);
  const bad = await csv('niche=real_estate');
  assert.match(bad, /'=cmd\|""x""/); assert.match(bad, /'@SUM\(1\)/);
  assert.equal((await fetch(`${base}/api/export.csv?niche=cars`)).status, 400);
  assert.ok(!(await csv('niche=dental&status=Won')).includes('Biz dent'));
});

test('analysis history is append-only, read-only and shows what changed', async (t) => {
  const first = mkLead('h1', 'dental', { issues: ['booking', 'newPatient'], universalIssues: ['https'], at: '2026-12-01T10:00:00.000Z' });
  const { store, J, get, base } = await boot(t, { seed: [first] });
  assert.deepEqual((await get('/api/leads/h1/history')).entries.map((e) => e.current), [true]);
  assert.equal((await get('/api/leads/h1/history')).diff, null);

  const second = mkLead('h1', 'dental', { issues: ['booking', 'insurance'], unsure: ['newPatient'], at: '2026-12-08T10:00:00.000Z' });
  store.upsert(second);
  const h = await get('/api/leads/h1/history');
  assert.equal(h.entries.length, 2);
  assert.deepEqual(h.entries.map((e) => e.current), [true, false]); // newest first
  assert.equal(h.entries[0].score, second.score.total); assert.equal(h.entries[1].score, first.score.total);
  const kinds = Object.fromEntries(h.diff.changes.map((c) => [c.check, c.kind]));
  assert.equal(kinds['universal/https'], 'resolved');
  assert.equal(kinds['dental/insurance'], 'new-issue');
  assert.equal(kinds['dental/newPatient'], 'no-longer-verifiable'); // issue -> inconclusive is not "fixed"
  assert.equal(kinds['dental/booking'], undefined);
  assert.equal(h.diff.score.delta, second.score.total - first.score.total);
  assert.ok(h.diff.recommendations.added.length + h.diff.recommendations.removed.length > 0);

  const old = await get('/api/leads/h1/history/0');
  assert.equal(old.score.total, first.score.total); assert.equal(old.current, false);
  assert.ok(old.findings.issues.some((i) => i.id === 'booking'));
  assert.equal((await fetch(`${base}/api/leads/h1/history/9`)).status, 404);
  assert.equal((await fetch(`${base}/api/leads/nope/history`)).status, 404);

  // read-only: no write method works on history, and PATCH cannot touch it
  for (const method of ['PATCH', 'PUT', 'POST', 'DELETE']) assert.equal((await J(method, '/api/leads/h1/history/0', { score: 1 })).status, 404, method);
  await J('PATCH', '/api/leads/h1', { history: [], score: { total: 0 }, notes: 'n' });
  assert.equal(store.get('h1').history.length, 1); assert.equal(store.get('h1').score.total, second.score.total);
  // the store hands out copies, so callers cannot edit archived results
  const copy = store.history('h1'); copy[0].score.total = -5; copy.pop();
  assert.equal(store.history('h1')[0].score.total, first.score.total);

  // appending again keeps every older snapshot untouched
  store.upsert(mkLead('h1', 'dental', { issues: [], at: '2026-12-15T10:00:00.000Z' }));
  const all = store.history('h1');
  assert.equal(all.length, 2); assert.equal(all[0].score.total, first.score.total); assert.equal(all[1].score.total, second.score.total);
});

test('usage: warnings at 80% and 100%, remaining figures, and the server still blocks searches', async (t) => {
  const { store, get, J } = await boot(t, { env: { PLACES_MONTHLY_CAP: '10', PLACES_DAILY_CAP: '10', PLACES_MAX_REQUESTS_PER_SEARCH: '10' } });
  let u = await get('/api/usage');
  assert.deepEqual(u.warnings, []); assert.equal(u.usage.monthlyRemaining, 10); assert.equal(u.usage.dailyRemaining, 10);
  for (let i = 0; i < 8; i++) store.countPlacesRequest();
  u = await get('/api/usage');
  assert.ok(u.warnings.some((w) => w.level === 'warning' && w.scope === 'monthly')); assert.ok(u.warnings.some((w) => w.level === 'warning' && w.scope === 'daily'));
  assert.equal(u.usage.monthlyRemaining, 2); assert.equal(u.usage.spendToDateUsd, 0);
  for (let i = 0; i < 2; i++) store.countPlacesRequest();
  u = await get('/api/usage');
  assert.ok(u.warnings.every((w) => w.level === 'limit'));
  // a client cannot bypass this: the server refuses, explains why, and starts no job
  const r = await J('POST', '/api/search', { country: 'USA', city: 'Austin', niche: 'dental', category: 'dentist', limit: 15 });
  assert.equal(r.status, 429); const body = await r.json(); assert.match(body.error, /cap reached|per-search limit/); assert.equal(body.estimate.allowed, false);
  assert.equal((await J('POST', '/api/search/estimate', { country: 'USA', city: 'Austin', niche: 'dental' })).status, 200);
  assert.equal(store.placesUsage(), 10); // nothing was billed
});

test('search: all three niches and All Niches work, with the prospect limit enforced by the server', async (t) => {
  const seen = [];
  const discoverFn = async ({ queries, max, beforeRequest }) => { beforeRequest(); seen.push({ queries: queries.map((q) => `${q.niche}/${q.category}`), max }); return { places: [], stats: { requests: 1, raw: 0, chains: 0, duplicates: 0, notOperating: 0, belowThreshold: 0 } }; };
  const { J, get } = await boot(t, { env: { PLACES_MONTHLY_CAP: '900', PLACES_MAX_REQUESTS_PER_SEARCH: '60' }, discoverFn });
  const run = async (body) => {
    const r = await J('POST', '/api/search', { country: 'UK', city: 'Leeds', ...body });
    if (r.status !== 202) return r;
    const { jobId } = await r.json();
    for (let i = 0; i < 60; i++) { const j = await get(`/api/jobs/${jobId}`); if (j.stage === 'done' || j.stage === 'error') return j; await new Promise((x) => setTimeout(x, 30)); }
  };
  await run({ niche: 'plumbing_hvac', category: 'all', limit: 5 });
  await run({ niche: 'dental', category: 'all', limit: 15 });
  await run({ niche: 'real_estate', category: 'all', limit: 1 });
  await run({ niche: 'all', category: 'all', limit: 15 });
  assert.deepEqual(seen.map((s) => s.max), [5, 15, 1, 15]);
  assert.deepEqual(seen[0].queries, ['plumbing_hvac/plumbing', 'plumbing_hvac/hvac']);
  assert.ok(seen[1].queries.every((q) => q.startsWith('dental/'))); assert.ok(seen[2].queries.every((q) => q.startsWith('real_estate/')));
  const all = new Set(seen[3].queries.map((q) => q.split('/')[0]));
  assert.deepEqual([...all].sort(), ['dental', 'plumbing_hvac', 'real_estate']);
  for (const limit of [0, 16, 2.5, 'ten']) assert.equal((await J('POST', '/api/search', { country: 'UK', city: 'Leeds', niche: 'dental', limit })).status, 400, String(limit));
  const cfg = await get('/api/config');
  assert.deepEqual(cfg.niches.map((n) => n.id).sort(), ['dental', 'plumbing_hvac', 'real_estate']); assert.equal(cfg.maxProspects, 15); assert.deepEqual(cfg.statuses, STATUSES);
  assert.ok(cfg.niches.every((n) => n.categories.length >= 1));
});

test('format helpers used by the UI', () => {
  assert.equal(bandOf(70), 'high'); assert.equal(bandOf(40), 'medium'); assert.equal(bandOf(10), 'low'); assert.equal(bandOf(null), 'none');
  assert.equal(pct(8, 10), 80); assert.equal(pct(20, 10), 100); assert.equal(pct(0, 0), 100);
  assert.equal(money(0), '$0.00'); assert.equal(money(0.035), '$0.035'); assert.equal(money(3), '$3.00');
  assert.equal(deltaLabel(5), '+5'); assert.equal(deltaLabel(-3), '−3'); assert.equal(deltaLabel(0), 'no change'); assert.equal(deltaLabel(null), 'n/a');
  assert.equal(buildLeadQuery({ niche: 'dental', status: '', minScore: '60', hasEmail: '1', text: ' x ', sort: 'rating', ids: ['a', 'b'], saved: true }), 'ids=a%2Cb&saved=1&niche=dental&minScore=60&hasEmail=1&q=x&sort=rating');
  assert.equal(buildLeadQuery({}), '');
  assert.match(describeEstimate({ maxRequests: 6, queries: 3, allowed: true, coveredByFreeTier: true, listPriceUsd: 0.102 }), /Up to 6 Google Places requests for 3 searches\. Covered by the free allowance/);
  assert.match(describeEstimate({ maxRequests: 1, queries: 1, allowed: true, coveredByFreeTier: false, chargedUsd: 0.017 }), /About \$0\.017 would be charged/);
  assert.match(describeEstimate({ maxRequests: 6, queries: 3, allowed: false, reason: 'cap reached' }), /Blocked: cap reached/);
});
