import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyzeSite } from '../app/analysis.mjs';
import { scoreLead } from '../app/scoring.mjs';
import { recommend } from '../app/recommend.mjs';
import { leadsToCsv } from '../app/export.mjs';
import { normalizePlace, discover, isChain } from '../app/discovery/google-places.mjs';
import { resolveSelection, buildQueries, listNiches } from '../app/niches.mjs';
import { createUsage } from '../app/usage.mjs';
import { getProvider } from '../app/discovery/index.mjs';
import { createStore } from '../app/store.mjs';
import { createServer } from '../app/server.mjs';

// ---- fixture website: one good page, one bare page, one blocked-by-robots page ----
const GOOD = `<!doctype html><html><head><meta name="viewport" content="width=device-width"></head><body>
<header><a href="tel:+15125550100">(512) 555-0100</a><a href="/quote">Get a free quote</a><button class="menu-toggle">Menu</button></header>
<h1>Acme Plumbing</h1><p>${'Family plumbers serving Austin. '.repeat(20)}</p>
<a href="/contact">Contact</a><a href="/missing">Old page</a>
<footer>&copy; 2026 Acme Plumbing — <a href="mailto:office@GOODHOST">office@GOODHOST</a></footer></body></html>`;
const BARE = `<!doctype html><html><body><h1>Bare Plumbing</h1><p>${'We fix pipes and drains across the county area. '.repeat(10)}</p><footer>Copyright 2014</footer></body></html>`;

function fixture(kind) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const send = (code, body, type = 'text/html') => { res.writeHead(code, { 'content-type': type }); res.end(body); };
      if (req.url === '/robots.txt') return send(200, kind === 'blocked' ? 'User-agent: *\nDisallow: /' : 'User-agent: *\nDisallow:', 'text/plain');
      if (req.url === '/') return send(200, kind === 'bare' ? BARE : GOOD.replaceAll('GOODHOST', '127.0.0.1'));
      if (req.url === '/quote') return send(200, '<form><input name="name"><input name="phone"><textarea name="msg"></textarea></form>');
      if (req.url === '/contact') return send(200, '<p>Contact us</p>');
      return send(404, 'nope');
    }).listen(0, '127.0.0.1', () => resolve(srv));
  });
}

test('website analysis records evidence from a real HTTP fetch', async (t) => {
  const [g, b, k] = await Promise.all([fixture('good'), fixture('bare'), fixture('blocked')]);
  t.after(() => { g.close(); b.close(); k.close(); });
  const url = (s) => `http://127.0.0.1:${s.address().port}/`;

  const good = await analyzeSite(url(g));
  assert.equal(good.checked, true);
  assert.equal(good.checks.viewport.status, 'pass');
  assert.equal(good.checks.telLink.status, 'pass');
  assert.equal(good.checks.cta.status, 'pass');
  assert.equal(good.checks.quoteForm.status, 'pass');
  assert.equal(good.checks.contactVisibility.status, 'pass');
  assert.equal(good.checks.brokenLinks.status, 'issue');
  assert.match(good.checks.brokenLinks.evidence, /\/missing \(404\)/);
  assert.equal(good.checks.speed.status, 'unavailable'); // no PSI key: never invented
  // (email extraction needs a real domain; it is covered by the live smoke check, not this IP-based fixture)

  const bare = await analyzeSite(url(b));
  assert.equal(bare.checks.viewport.status, 'issue');
  assert.equal(bare.checks.telLink.status, 'issue');
  assert.equal(bare.checks.cta.status, 'issue');
  assert.equal(bare.checks.quoteForm.status, 'issue');
  assert.equal(bare.checks.copyright.value, 2014);
  assert.equal(bare.emailStatus, 'unavailable');
  assert.deepEqual(bare.emails, []);

  const blocked = await analyzeSite(url(k));
  assert.equal(blocked.checked, false);
  assert.match(blocked.reason, /robots\.txt/);
});

test('unreachable site is reported, not scored', async () => {
  const a = await analyzeSite('http://127.0.0.1:1/');
  assert.equal(a.checked, false);
  const s = scoreLead({ website: 'x', analysis: a, rating: 4.8, reviewCount: 120, phone: '1' });
  assert.equal(s.universal.points + s.niche.points, 0);
  assert.ok(s.notScored.length > 0 && s.categories.universal.reasons.every((r) => /^Not scored/.test(r.text)));
  assert.match(s.universal.components[0].reason, /website not analysed/);
});

test('PageSpeed result is cached per domain (no repeat API call)', async (t) => {
  const srv = await fixture('good'); t.after(() => srv.close());
  const cache = new Map([['127.0.0.1', { score: 41, at: new Date().toISOString() }]]);
  const a = await analyzeSite(`http://127.0.0.1:${srv.address().port}/`, { psiKey: 'unused', psiCache: cache });
  assert.equal(a.checks.speed.value, 41);
  assert.equal(a.checks.speed.cached, true);
});

test('scoring is explainable, bounded and cites evidence', () => {
  const lead = {
    website: 'http://x', rating: 5, reviewCount: 300, phone: '555',
    analysis: { checked: true, emails: [{ email: 'a@x.com', sourceUrl: 'http://x/contact' }], checks: {
      viewport: { status: 'issue', evidence: 'no viewport' },
      cta: { status: 'issue', evidence: 'no cta' }, contactVisibility: { status: 'issue', evidence: 'no phone' },
      speed: { status: 'issue', value: 30, evidence: 'PSI 30' }, https: { status: 'issue', evidence: 'http' }, brokenLinks: { status: 'issue', evidence: 'b' }, copyright: { status: 'issue', evidence: 'c' },
    }, nicheChecks: { plumbing_hvac: {
      telLink: { status: 'issue', evidence: 'no tel' }, quoteForm: { status: 'issue', evidence: 'no form' },
      emergency: { status: 'issue', evidence: 'no 24/7' }, serviceArea: { status: 'issue', evidence: 'no area page' },
    } } },
  };
  const s = scoreLead(lead);
  assert.equal(s.universal.points, 35); // viewport 10 + speed 10 + https 7 + brokenLinks 4 + copyright 4
  assert.equal(s.niche.points, 35); // telLink 12 + quoteForm 12 + emergency 5 + serviceArea 6; shared cta/contactVisibility overlap and count once
  assert.equal(s.reputation.points, 15);
  assert.equal(s.contactability.points, 15);
  assert.equal(s.total, 100);
  assert.ok(Object.values(s.categories).every((c) => c.reasons.length > 0));
  const recs = recommend(lead);
  assert.ok(recs.length >= 6 && recs.every((r) => r.evidence));
});

test('inconclusive and unavailable checks add no points', () => {
  const s = scoreLead({ website: 'http://x', rating: null, reviewCount: 0, analysis: { checked: true, emails: [], checks: {
    cta: { status: 'inconclusive', evidence: 'js' }, contactVisibility: { status: 'inconclusive', evidence: 'js' },
    speed: { status: 'unavailable', evidence: 'no key' }, viewport: { status: 'pass' },
  }, nicheChecks: { plumbing_hvac: { telLink: { status: 'inconclusive', evidence: 'js' }, quoteForm: { status: 'inconclusive', evidence: 'js' } } } } });
  assert.equal(s.universal.points + s.niche.points, 0);
  assert.ok(s.notScored.includes('universal/speed') && s.notScored.includes('plumbing_hvac/telLink'));
});

test('no-website lead is flagged with honest wording', () => {
  const lead = { website: null, rating: 4.5, reviewCount: 50, phone: '1', analysis: null };
  assert.match(scoreLead(lead).categories.universal.reasons[0].text, /No website listed on the Google Business Profile/);
  assert.equal(recommend(lead).length, 1);
});

test('places parsing, chain filter, thresholds, dedupe and interleave (mocked HTTP)', async (t) => {
  assert.equal(isChain('Roto-Rooter Plumbing'), true);
  assert.equal(normalizePlace({ id: 'a', displayName: { text: 'A' }, websiteUri: 'https://facebook.com/a' }, 'plumbing').website, null);
  const mk = (id, name, rating, n, site) => ({ id, displayName: { text: name }, rating, userRatingCount: n, websiteUri: site, nationalPhoneNumber: '(512) 555-0101', businessStatus: 'OPERATIONAL', formattedAddress: 'Austin, TX', googleMapsUri: 'https://maps.google.com/?cid=' + id });
  const origFetch = globalThis.fetch; t.after(() => { globalThis.fetch = origFetch; });
  const queries = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    queries.push(body.textQuery);
    assert.equal(init.headers['x-goog-api-key'], 'K');
    const places = body.textQuery.startsWith('plumber')
      ? [mk('p1', 'Good Plumbing', 4.9, 200, 'https://goodplumbing.com'), mk('p1', 'Good Plumbing', 4.9, 200, 'https://goodplumbing.com'), mk('p2', 'Low Rated', 3.9, 500, 'https://low.com'), mk('p3', 'Few Reviews', 4.8, 5, null), mk('p4', 'Roto-Rooter Austin', 4.9, 900, 'https://rr.com')]
      : [mk('h1', 'Cool Air HVAC', 4.6, 80, 'https://coolair.com')];
    return new Response(JSON.stringify({ places }), { status: 200 });
  };
  let billed = 0;
  const queries2 = buildQueries(resolveSelection('plumbing_hvac', 'all'), 'Austin', 'United States');
  const { places, stats } = await discover({ apiKey: 'K', country: 'USA', queries: queries2, beforeRequest: () => billed++ });
  assert.deepEqual(places.map((p) => p.id), ['p1', 'h1']);
  assert.deepEqual(places[0].associations, [{ niche: 'plumbing_hvac', category: 'plumbing' }]);
  assert.equal(stats.duplicates, 1); assert.equal(stats.chains, 1); assert.equal(stats.belowThreshold, 2);
  assert.equal(billed, 2);
  assert.match(queries[0], /Austin, United States/);
});

test('places API failure surfaces a clean error without the key', async (t) => {
  const origFetch = globalThis.fetch; t.after(() => { globalThis.fetch = origFetch; });
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: 'API key SECRETKEY invalid' } }), { status: 403 });
  await assert.rejects(discover({ apiKey: 'SECRETKEY', country: 'UK', queries: buildQueries(resolveSelection('plumbing_hvac', 'hvac'), 'Leeds', 'United Kingdom') }), (e) => /Places API 403/.test(e.message) && !e.message.includes('SECRETKEY'));
});

test('CSV export: columns, evidence, formula-injection protection', () => {
  const csv = leadsToCsv([{ name: '=HYPERLINK("x")', trades: ['plumbing'], address: 'A, B', website: 'http://x', phone: '+44 113 496 0000', rating: 4.5, reviewCount: 40, status: 'Not Contacted', saved: true, discoveredAt: '2026-12-06T00:00:00Z',
    score: { total: 50, band: 'medium', categories: { mobile: { reasons: [{ points: 10, text: 'no tel' }] } } },
    analysis: { emails: [{ email: 'a@x.com', sourceUrl: 'http://x/contact' }], checks: { viewport: { status: 'issue', evidence: 'no viewport' } } }, recommendations: [{ title: 'Fix it' }] }]);
  assert.match(csv, /^﻿business_name,trade/);
  assert.match(csv, /'=HYPERLINK/);
  assert.match(csv, /\+44 113 496 0000/);
  assert.doesNotMatch(csv, /'\+44/);
  assert.match(csv, /a@x\.com,http:\/\/x\/contact,found/);
  assert.match(csv, /\+10 no tel/);
});

test('server: validation, rate limit, job flow, tracking, export, security checks', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lf-'));
  const store = createStore(path.join(dir, 'store.json'));
  const place = { id: 'pX', name: 'Test Plumbing', address: 'Austin, TX', mapsUrl: 'https://maps.google.com/?cid=1', website: null, phone: '(512) 555-0101', rating: 4.8, reviewCount: 99, trade: 'plumbing' };
  const srv = createServer({ env: { GOOGLE_PLACES_API_KEY: 'K', PLACES_MONTHLY_CAP: '5' }, store, jobsOverrides: { discoverFn: async ({ beforeRequest }) => { beforeRequest(); return { places: [place], stats: { requests: 1, raw: 1, chains: 0, duplicates: 0, notOperating: 0, belowThreshold: 0 } }; } } });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  const J = (method, p, body) => fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });

  assert.equal((await J('POST', '/api/search', { country: 'FR', city: 'Paris', category: 'both' })).status, 400);
  assert.equal((await J('POST', '/api/search', { country: 'USA', city: '<script>', category: 'both' })).status, 400);
  assert.equal((await fetch(base + '/api/search', { method: 'POST', body: '{}' })).status, 415);
  const hostStatus = await new Promise((resolve) => http.get({ host: '127.0.0.1', port: srv.address().port, path: '/api/config', headers: { host: 'evil.example' } }, (r) => { r.resume(); resolve(r.statusCode); }));
  assert.equal(hostStatus, 403);
  assert.equal((await fetch(base + '/api/search', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://evil.example' }, body: '{}' })).status, 403);

  const { jobId } = await (await J('POST', '/api/search', { country: 'USA', city: 'Austin', category: 'plumbing' })).json();
  let job; for (let i = 0; i < 50; i++) { job = await (await fetch(`${base}/api/jobs/${jobId}`)).json(); if (job.stage === 'done') break; await new Promise((r) => setTimeout(r, 50)); }
  assert.equal(job.stage, 'done'); assert.deepEqual(job.leadIds, ['pX']);

  const leads = await (await fetch(base + '/api/leads')).json();
  assert.equal(leads[0].score.total > 0, true);
  assert.equal(leads[0].status, 'Not Contacted');

  const upd = await (await J('PATCH', '/api/leads/pX', { status: 'Emailed', nextFollowUp: '2026-12-20', notes: 'called office' })).json();
  assert.equal(upd.saved, true); assert.equal(upd.status, 'Emailed'); assert.ok(upd.outreachDate);
  assert.equal((await J('PATCH', '/api/leads/pX', { status: 'Bogus' })).status, 400);
  assert.equal((await J('PATCH', '/api/leads/pX', { nextFollowUp: 'tomorrow' })).status, 400);

  const csv = await (await fetch(base + '/api/export.csv?saved=1')).text();
  assert.match(csv, /Test Plumbing/); assert.match(csv, /Emailed/);
  assert.equal((await J('POST', '/api/leads/pX/crm', {})).status, 400); // CRM not configured

  // re-discovery keeps user tracking fields (dedupe by place id)
  const j2 = await (await J('POST', '/api/search', { country: 'USA', city: 'Austin', category: 'plumbing' })).json();
  for (let i = 0; i < 50; i++) { job = await (await fetch(`${base}/api/jobs/${j2.jobId}`)).json(); if (job.stage === 'done') break; await new Promise((r) => setTimeout(r, 50)); }
  const again = await (await fetch(base + '/api/leads')).json();
  assert.equal(again.length, 1); assert.equal(again[0].status, 'Emailed'); assert.equal(again[0].notes, 'called office');
});

test('monthly cap blocks a search before it starts, and nothing is billed', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lf-'));
  const store = createStore(path.join(dir, 'store.json'));
  store.countPlacesRequest(); store.countPlacesRequest();
  let called = 0;
  const srv = createServer({ env: { GOOGLE_PLACES_API_KEY: 'K', PLACES_MONTHLY_CAP: '2' }, store, jobsOverrides: { discoverFn: async () => { called++; return { places: [], stats: {} }; } } });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  const r = await fetch(base + '/api/search', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ country: 'UK', city: 'Leeds', niche: 'plumbing_hvac', category: 'hvac' }) });
  assert.equal(r.status, 429);
  const body = await r.json();
  assert.match(body.error, /Monthly Google Places request cap/); assert.equal(body.estimate.allowed, false);
  assert.equal(called, 0);
});

test('a running search stops mid-way when a limit would be exceeded', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lf-'));
  const store = createStore(path.join(dir, 'store.json'));
  // Preflight (worst case 2 requests) passes under a cap of 3, but this fake provider tries to make 5.
  const srv = createServer({ env: { GOOGLE_PLACES_API_KEY: 'K', PLACES_MONTHLY_CAP: '3' }, store, jobsOverrides: { discoverFn: async ({ beforeRequest }) => { for (let i = 0; i < 5; i++) beforeRequest(); return { places: [], stats: {} }; } } });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  const { jobId } = await (await fetch(base + '/api/search', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ country: 'UK', city: 'Leeds', niche: 'plumbing_hvac', category: 'hvac' }) })).json();
  let job; for (let i = 0; i < 50; i++) { job = await (await fetch(`${base}/api/jobs/${jobId}`)).json(); if (job.stage === 'error') break; await new Promise((r) => setTimeout(r, 50)); }
  assert.equal(job.stage, 'error'); assert.match(job.errors[0], /Monthly Google Places request cap/);
  assert.equal(store.placesUsage(), 3); // stopped exactly at the cap
});

test('niche registry: selection, validation and "all"', () => {
  assert.deepEqual(listNiches().map((n) => n.id), ['plumbing_hvac', 'dental', 'real_estate']);
  assert.equal(resolveSelection('plumbing_hvac', 'both').length, 2); // legacy alias
  assert.deepEqual(resolveSelection('dental'), [{ niche: 'dental', category: 'dentist' }]);
  assert.equal(resolveSelection('all').length, 4);
  assert.throws(() => resolveSelection('florist'), /Unknown niche/);
  assert.throws(() => resolveSelection('dental', 'hvac'), /Unknown category/);
  assert.match(buildQueries(resolveSelection('dental'), 'Leeds', 'United Kingdom')[0].text, /^dentist in Leeds, United Kingdom$/);
  assert.equal(isChain('Aspen Dental', 'dental'), true);
  assert.equal(isChain('Aspen Dental', 'plumbing_hvac'), false);
  assert.equal(normalizePlace({ id: 'z', displayName: { text: 'Z' }, websiteUri: 'https://www.zillow.com/profile/z' }, 'real_estate').website, null);
  assert.equal(normalizePlace({ id: 'z', displayName: { text: 'Z' }, websiteUri: 'https://www.zillow.com/profile/z' }, 'dental').website, 'https://www.zillow.com/profile/z');
});

test('same business found by several searches keeps every niche/category association', async (t) => {
  const mk = (id, name) => ({ id, displayName: { text: name }, rating: 4.8, userRatingCount: 90, websiteUri: `https://${id}.example.com`, nationalPhoneNumber: '555', businessStatus: 'OPERATIONAL' });
  const origFetch = globalThis.fetch; t.after(() => { globalThis.fetch = origFetch; });
  globalThis.fetch = async () => new Response(JSON.stringify({ places: [mk('shared', 'Shared Co'), mk('only', 'Only Co')] }), { status: 200 });
  const { places } = await discover({ apiKey: 'K', country: 'USA', queries: buildQueries(resolveSelection('all'), 'Austin', 'United States') });
  const shared = places.find((p) => p.id === 'shared');
  assert.equal(shared.associations.length, 4); // plumbing, hvac, dentist, real estate: none lost
  assert.ok(places.length <= 15);
});

test('usage: free tier, spend limit and per-search limit are enforced before searching', () => {
  const provider = getProvider();
  const mkStore = (month, day = 0) => ({ placesUsage: () => month, placesUsageDay: () => day });
  const u = (env, month, day) => createUsage({ store: mkStore(month, day), env, provider });
  // defaults: cap 900 (under the 1,000 free), spend limit $0
  const e1 = u({}, 0).estimate(4);
  assert.equal(e1.maxRequests, 8); assert.equal(e1.allowed, true); assert.equal(e1.chargedUsd, 0); assert.equal(e1.listPriceUsd, 0.28);
  assert.equal(u({}, 899).estimate(1).allowed, false);
  // raising the request cap alone never allows paid usage
  const e2 = u({ PLACES_MONTHLY_CAP: '5000' }, 999).estimate(1);
  assert.equal(e2.allowed, false); assert.match(e2.reason, /spend limit/);
  // explicit spend limit allows it, and the estimate shows the USD charge
  const e3 = u({ PLACES_MONTHLY_CAP: '5000', PLACES_MONTHLY_SPEND_LIMIT_USD: '1' }, 999).estimate(1);
  assert.equal(e3.allowed, true); assert.equal(e3.chargedUsd, 0.035);
  assert.equal(u({}, 0).check(1, { searchUsed: 10 }).allowed, false); // per-search limit
  assert.equal(u({}, 0, 60).check(1).allowed, false); // daily cap
  assert.equal(u({ PLACES_MONTHLY_CAP: '0' }, 0).check(1).allowed, false); // 0 is respected, not treated as unset
});

test('usage and estimate endpoints', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lf-'));
  const srv = createServer({ env: { GOOGLE_PLACES_API_KEY: 'K' }, store: createStore(path.join(dir, 'store.json')) });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  const usage = await (await fetch(base + '/api/usage')).json();
  assert.equal(usage.limits.monthlyRequestCap, 900); assert.equal(usage.usage.month, 0);
  const post = (b) => fetch(base + '/api/search/estimate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  const est = await (await post({ country: 'USA', city: 'Austin', niche: 'all' })).json();
  assert.equal(est.maxRequests, 8); assert.equal(est.searches.length, 4); assert.equal(est.chargedUsd, 0);
  assert.equal((await post({ country: 'USA', city: 'Austin', niche: 'nope' })).status, 400);
  assert.equal((await (await fetch(base + '/api/usage')).json()).usage.month, 0); // estimating bills nothing
});
