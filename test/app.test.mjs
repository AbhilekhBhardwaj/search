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
import { normalizePlace, discover, isChain } from '../app/places.mjs';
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
  assert.equal(s.categories.mobile.points + s.categories.conversion.points + s.categories.technical.points, 0);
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
      viewport: { status: 'issue', evidence: 'no viewport' }, telLink: { status: 'issue', evidence: 'no tel' },
      quoteForm: { status: 'issue', evidence: 'no form' }, cta: { status: 'issue', evidence: 'no cta' }, contactVisibility: { status: 'issue', evidence: 'no phone' },
      speed: { status: 'issue', value: 30, evidence: 'PSI 30' }, https: { status: 'issue', evidence: 'http' }, brokenLinks: { status: 'issue', evidence: 'b' }, copyright: { status: 'issue', evidence: 'c' },
    } },
  };
  const s = scoreLead(lead);
  assert.equal(s.categories.mobile.points, 25);
  assert.equal(s.categories.conversion.points, 25);
  assert.equal(s.categories.technical.points, 15); // capped (10+8+4+3 = 25)
  assert.equal(s.categories.reputation.points, 20);
  assert.equal(s.categories.contactability.points, 15);
  assert.equal(s.total, 100);
  assert.ok(Object.values(s.categories).every((c) => c.reasons.length > 0));
  const recs = recommend(lead);
  assert.ok(recs.length >= 8 && recs.every((r) => r.evidence));
});

test('inconclusive and unavailable checks add no points', () => {
  const s = scoreLead({ website: 'http://x', rating: null, reviewCount: 0, analysis: { checked: true, emails: [], checks: {
    telLink: { status: 'inconclusive', evidence: 'js' }, cta: { status: 'inconclusive', evidence: 'js' }, quoteForm: { status: 'inconclusive', evidence: 'js' },
    contactVisibility: { status: 'inconclusive', evidence: 'js' }, speed: { status: 'unavailable', evidence: 'no key' }, viewport: { status: 'pass' },
  } } });
  assert.equal(s.categories.mobile.points + s.categories.conversion.points + s.categories.technical.points, 0);
});

test('no-website lead is flagged with honest wording', () => {
  const lead = { website: null, rating: 4.5, reviewCount: 50, phone: '1', analysis: null };
  assert.match(scoreLead(lead).categories.conversion.reasons[0].text, /No website listed on the Google Business Profile/);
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
  const { places, stats } = await discover({ apiKey: 'K', country: 'USA', city: 'Austin', trades: ['plumbing', 'hvac'], beforeRequest: () => billed++ });
  assert.deepEqual(places.map((p) => p.id), ['p1', 'h1']);
  assert.equal(stats.duplicates, 1); assert.equal(stats.chains, 1); assert.equal(stats.belowThreshold, 2);
  assert.equal(billed, 2);
  assert.match(queries[0], /Austin, United States/);
});

test('places API failure surfaces a clean error without the key', async (t) => {
  const origFetch = globalThis.fetch; t.after(() => { globalThis.fetch = origFetch; });
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: 'API key SECRETKEY invalid' } }), { status: 403 });
  await assert.rejects(discover({ apiKey: 'SECRETKEY', country: 'UK', city: 'Leeds', trades: ['hvac'] }), (e) => /Places API 403/.test(e.message) && !e.message.includes('SECRETKEY'));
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

test('monthly Places cap stops billed requests', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lf-'));
  const store = createStore(path.join(dir, 'store.json'));
  store.countPlacesRequest(); store.countPlacesRequest();
  const srv = createServer({ env: { GOOGLE_PLACES_API_KEY: 'K', PLACES_MONTHLY_CAP: '2' }, store, jobsOverrides: { discoverFn: (a) => discover({ ...a, trades: ['hvac'], city: 'Leeds', country: 'UK' }) } });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  const { jobId } = await (await fetch(base + '/api/search', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ country: 'UK', city: 'Leeds', category: 'hvac' }) })).json();
  let job; for (let i = 0; i < 50; i++) { job = await (await fetch(`${base}/api/jobs/${jobId}`)).json(); if (job.stage === 'error') break; await new Promise((r) => setTimeout(r, 50)); }
  assert.equal(job.stage, 'error'); assert.match(job.errors[0], /Monthly Google Places request cap/);
});
