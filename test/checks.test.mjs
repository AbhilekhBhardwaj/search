// Phase 2: website checks. All sites are local fixture servers; no test contacts the internet, Google or PageSpeed.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyzeSite, CHECKS_VERSION } from '../app/analysis.mjs';
import { NICHES } from '../app/niches.mjs';
import { UNIVERSAL_CHECKS } from '../app/checks/universal.mjs';
import { scoreLead } from '../app/scoring.mjs';
import { createStore, renameWithRetry } from '../app/store.mjs';
import { createServer } from '../app/server.mjs';

const para = (s) => `<p>${s.repeat(Math.ceil(450 / s.length))}</p>`; // >300 characters so a page is not mistaken for a JS-rendered shell
const page = (body, head = '<meta name="viewport" content="width=device-width">') => `<!doctype html><html><head><title>Fixture</title>${head}</head><body>${body}<footer>&copy; 2026 Fixture Co</footer></body></html>`;

// Serves `routes` ({ '/path': html | { status, body, type } }) and counts requests per path.
async function withSite(t, routes, { robots = 'User-agent: *\nDisallow:' } = {}) {
  const hits = {};
  const srv = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    hits[p] = (hits[p] || 0) + 1;
    if (p === '/robots.txt') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end(robots); }
    const r = routes[p];
    if (r === undefined) { res.writeHead(404, { 'content-type': 'text/html' }); return res.end('nope'); }
    const { status = 200, body, type = 'text/html' } = typeof r === 'string' ? { body: r } : r;
    res.writeHead(status, { 'content-type': type }); res.end(body);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  return { url: `http://127.0.0.1:${srv.address().port}/`, hits };
}
const run = (url, niches, extra = {}) => analyzeSite(url, { niches, crawlDelayMs: 0, ...extra });
const status = (a, niche) => Object.fromEntries(Object.entries(a.nicheChecks[niche]).map(([k, v]) => [k, v.status]));
const FORM = '<form><input name="name"><input name="email"><textarea name="msg"></textarea></form>';

// ---------------- registry ----------------

test('the registry drives the checks: every niche lists its checks, each with a label, description and runner', () => {
  assert.deepEqual(Object.keys(NICHES.plumbing_hvac.checks.map((c) => c.id).reduce((o, k) => ({ ...o, [k]: 1 }), {})), ['telLink', 'quoteForm', 'emergency', 'serviceArea']);
  assert.deepEqual(NICHES.dental.checks.map((c) => c.id), ['booking', 'treatmentPages', 'newPatient', 'insurance']);
  assert.deepEqual(NICHES.real_estate.checks.map((c) => c.id), ['listings', 'valuation', 'agents', 'contactForm']);
  for (const n of Object.values(NICHES)) for (const c of n.checks) { assert.ok(c.label && c.describe && typeof c.run === 'function', `${n.id}/${c.id}`); }
  for (const id of ['https', 'viewport', 'speed', 'brokenLinks', 'copyright', 'contactVisibility']) assert.ok(UNIVERSAL_CHECKS.some((c) => c.id === id), id);
});

// ---------------- plumbing & HVAC ----------------

test('plumbing/HVAC: all four niche checks pass on a site that has the features, with evidence', async (t) => {
  const site = await withSite(t, {
    '/': page(`<header><a href="tel:+15125550100">(512) 555-0100</a></header><h1>24/7 Emergency Plumbing in Austin</h1>${para('Licensed local plumbers. ')}
      <a href="/quote-request">Get a free quote</a> <a href="/areas">Service Areas</a>`),
    '/quote-request': page(`<h1>Quote</h1>${FORM}`),
    '/areas': page(`<h1>Where we work</h1>${para('We serve Austin, Round Rock, Cedar Park and Pflugerville. ')}`),
  });
  const a = await run(site.url, ['plumbing_hvac']);
  assert.deepEqual(status(a, 'plumbing_hvac'), { telLink: 'pass', quoteForm: 'pass', emergency: 'pass', serviceArea: 'pass' });
  assert.match(a.nicheChecks.plumbing_hvac.emergency.evidence, /24\/7 Emergency Plumbing/); // quotes what it read
  assert.match(a.nicheChecks.plumbing_hvac.quoteForm.evidence, /3 input fields on .*\/quote-request/);
  assert.match(a.nicheChecks.plumbing_hvac.serviceArea.evidence, /Service Areas.*\/areas/);
  assert.equal(a.checks.telLink.status, 'pass'); assert.equal(a.checks.quoteForm.status, 'pass'); // legacy mirror for scoring
  assert.equal(a.niches[0], 'plumbing_hvac'); assert.equal(a.checksVersion, CHECKS_VERSION);
});

test('plumbing/HVAC: features are reported missing only on a readable site, and a mention without a page is "info"', async (t) => {
  const bare = await withSite(t, { '/': page(para('We repair pipes and boilers across the county. ')) });
  const a = await run(bare.url, ['plumbing_hvac']);
  assert.deepEqual(status(a, 'plumbing_hvac'), { telLink: 'issue', quoteForm: 'issue', emergency: 'issue', serviceArea: 'issue' });
  const mention = await withSite(t, { '/': page(para('Serving Austin and nearby towns with plumbing repairs. ')) });
  assert.equal((await run(mention.url, ['plumbing_hvac'])).nicheChecks.plumbing_hvac.serviceArea.status, 'info');
});

// ---------------- dental ----------------

const DENTAL_GOOD = {
  '/': page(`<h1>Smile Dental</h1>${para('Family dentistry in Leeds. ')}<iframe src="https://app.nexhealth.com/appt/smile"></iframe>
    <a href="/services">Services</a> <a href="/implants">Dental Implants</a> <a href="/whitening">Teeth Whitening</a>
    <a href="/new-patients">New Patients</a> <a href="/insurance">Insurance</a>`),
  '/services': page(`<h1>Services</h1>${para('We offer a full range of treatments for the whole family. ')}`),
  '/implants': page(`<h1>Implants</h1>${para('Dental implants replace missing teeth permanently. ')}`),
  '/whitening': page(`<h1>Whitening</h1>${para('Professional teeth whitening in one visit. ')}`),
  '/new-patients': page(`<h1>New patients</h1>${para('New patients are welcome; bring your forms to your first visit. ')}`),
  '/insurance': page(`<h1>Insurance</h1>${para('We accept Delta Dental and MetLife plans, and offer financing. ')}`),
};

test('dental: booking widget, treatment pages, new-patient and insurance information are detected', async (t) => {
  const site = await withSite(t, DENTAL_GOOD);
  const a = await run(site.url, ['dental']);
  assert.deepEqual(status(a, 'dental'), { booking: 'pass', treatmentPages: 'pass', newPatient: 'pass', insurance: 'pass' });
  assert.match(a.nicheChecks.dental.booking.evidence, /nexhealth/);
  assert.match(a.nicheChecks.dental.treatmentPages.evidence, /treatment\/service link/);
  assert.match(a.nicheChecks.dental.insurance.evidence, /Delta Dental/);
});

test('dental: a booking form on a booking page counts, and a static site with none is reported missing', async (t) => {
  const withForm = await withSite(t, { '/': page(`${para('Dentist in Leeds. ')}<a href="/book-appointment">Book an appointment</a>`), '/book-appointment': page(`<h1>Book</h1>${FORM}`) });
  assert.equal((await run(withForm.url, ['dental'])).nicheChecks.dental.booking.status, 'pass');
  const bare = await withSite(t, { '/': page(para('We are a friendly dental practice in Leeds. ')) });
  assert.deepEqual(status(await run(bare.url, ['dental']), 'dental'), { booking: 'issue', treatmentPages: 'issue', newPatient: 'issue', insurance: 'issue' });
});

test('dental: pages that cannot be read give inconclusive, never "missing"', async (t) => {
  const site = await withSite(t, {
    '/': page(`${para('Dentist in Leeds. ')}<a href="https://book.example-booking.com/smile">Book online</a><a href="/implants">Implants</a><a href="/whitening">Whitening</a>
      <a href="/new-patients">New patients</a><a href="/insurance-info">Insurance</a>`),
    '/implants': { status: 500, body: 'error' },
    '/whitening': { status: 500, body: 'error' },
    '/new-patients': page('<div id="root"></div>'), // thin: rendered by JavaScript
    '/insurance-info': { status: 404, body: 'gone' },
  }, { robots: 'User-agent: *\nDisallow: /blocked' });
  const a = await run(site.url, ['dental']);
  assert.equal(a.nicheChecks.dental.booking.status, 'inconclusive'); assert.match(a.nicheChecks.dental.booking.evidence, /external site/);
  assert.equal(a.nicheChecks.dental.treatmentPages.status, 'inconclusive'); assert.match(a.nicheChecks.dental.treatmentPages.evidence, /HTTP 500/);
  assert.equal(a.nicheChecks.dental.newPatient.status, 'inconclusive'); assert.match(a.nicheChecks.dental.newPatient.evidence, /JavaScript/);
  // a link that returns 404 is a conclusive "not there", and the evidence says what was found
  assert.equal(a.nicheChecks.dental.insurance.status, 'issue'); assert.match(a.nicheChecks.dental.insurance.evidence, /HTTP 404/);
});

test('robots.txt-disallowed pages are never fetched and make the result inconclusive', async (t) => {
  const site = await withSite(t, { '/': page(`${para('Dentist in Leeds. ')}<a href="/blocked/insurance">Insurance</a>`), '/blocked/insurance': page('<p>We accept Delta Dental</p>') },
    { robots: 'User-agent: *\nDisallow: /blocked' });
  const a = await run(site.url, ['dental']);
  assert.equal(a.nicheChecks.dental.insurance.status, 'inconclusive'); assert.match(a.nicheChecks.dental.insurance.evidence, /robots\.txt/);
  assert.equal(site.hits['/blocked/insurance'], undefined);
  assert.ok(a.pagesInspected.some((p) => p.kind === 'blocked'));
});

// ---------------- real estate ----------------

test('real estate: listings, valuation, agent profiles and contact forms are detected', async (t) => {
  const site = await withSite(t, {
    '/': page(`<h1>Harbor Realty</h1>${para('Homes in Austin. ')}<script src="https://idxbroker.com/x.js"></script>
      <a href="/home-valuation">Free Home Valuation</a> <a href="/our-team">Our Team</a> <a href="/contact-us">Contact</a>`),
    '/home-valuation': page(`<h1>What's my home worth?</h1>${para('Request a free home valuation from a local expert. ')}${FORM}`),
    '/our-team': page(`<h1>Our team</h1><h2>Jane Smith</h2><p>Licensed real estate agent with ${'ten years of experience selling homes. '.repeat(6)}</p><h2>Bo Lee</h2><p>Broker and associate helping buyers.</p>`),
    '/contact-us': page(`<h1>Contact</h1>${FORM}`),
  });
  const a = await run(site.url, ['real_estate']);
  assert.deepEqual(status(a, 'real_estate'), { listings: 'pass', valuation: 'pass', agents: 'pass', contactForm: 'pass' });
  assert.match(a.nicheChecks.real_estate.listings.evidence, /idxbroker/);
  assert.match(a.nicheChecks.real_estate.agents.evidence, /role mention/);
});

test('real estate: listing prices in the text and a search form both count; empty listing pages are inconclusive; static sites are missing', async (t) => {
  const cards = '<div>$450,000 3 bed 2 bath</div><div>$520,000 4 bed 3 bath</div><div>$610,000 5 bed 4 bath</div>';
  const priced = await withSite(t, { '/': page(`${para('Realty. ')}<a href="/listings">Listings</a>`), '/listings': page(`<h1>Listings</h1>${cards}${para('Browse our homes. ')}`) });
  assert.match((await run(priced.url, ['real_estate'])).nicheChecks.real_estate.listings.evidence, /3 listing prices/);
  const search = await withSite(t, { '/': page(`${para('Realty. ')}<form><input name="min_price"><input name="bedrooms"><input name="city"></form>`) });
  assert.match((await run(search.url, ['real_estate'])).nicheChecks.real_estate.listings.evidence, /property search form/);
  const empty = await withSite(t, { '/': page(`${para('Realty. ')}<a href="/properties">Properties</a>`), '/properties': page(`<h1>Properties</h1>${para('Loading listings. ')}`) });
  assert.equal((await run(empty.url, ['real_estate'])).nicheChecks.real_estate.listings.status, 'inconclusive');
  const bare = await withSite(t, { '/': page(para('We are a small agency with a long history in the area. ')) });
  assert.deepEqual(status(await run(bare.url, ['real_estate']), 'real_estate'), { listings: 'issue', valuation: 'issue', agents: 'issue', contactForm: 'issue' });
});

// ---------------- uncertainty rules ----------------

test('JavaScript-rendered sites: every niche check is inconclusive, none is flagged as missing', async (t) => {
  const site = await withSite(t, { '/': page('<div id="root"></div><script src="/a.js"></script><script src="/b.js"></script><script src="/c.js"></script>') });
  const a = await run(site.url, ['plumbing_hvac', 'dental', 'real_estate']);
  for (const [niche, checks] of Object.entries(a.nicheChecks)) for (const [id, c] of Object.entries(checks)) assert.equal(c.status, 'inconclusive', `${niche}/${id}`);
  assert.equal(a.checks.contactVisibility.status, 'inconclusive');
  assert.equal(a.checks.https.status, 'issue'); // facts about the served page are still reported
});

test('script-driven navigation we cannot read: link-dependent checks are inconclusive, not missing', async (t) => {
  const site = await withSite(t, { '/': page(`<div id="root">${para('Welcome to our dental practice in Leeds. ')}</div><script src="/a.js"></script><script src="/b.js"></script><script src="/c.js"></script>`) });
  const a = await run(site.url, ['dental']);
  assert.deepEqual(status(a, 'dental'), { booking: 'inconclusive', treatmentPages: 'inconclusive', newPatient: 'inconclusive', insurance: 'inconclusive' });
  assert.match(a.nicheChecks.dental.booking.evidence, /navigation could not be read/);
});

test('the shared page budget stops further fetches and the affected checks become inconclusive', async (t) => {
  const site = await withSite(t, { ...DENTAL_GOOD, '/': page(`${para('Dentist in Leeds. ')}<a href="/new-patients">New Patients</a><a href="/insurance">Insurance</a>`) });
  const a = await run(site.url, ['dental'], { maxExtraPages: 1 });
  assert.equal(a.nicheChecks.dental.newPatient.status, 'pass'); // used the one allowed page
  assert.equal(a.nicheChecks.dental.insurance.status, 'inconclusive'); assert.match(a.nicheChecks.dental.insurance.evidence, /page budget/);
  assert.equal(a.pagesInspected.length, 1);
  assert.equal(site.hits['/insurance'], undefined); // nothing was requested past the budget
});

test('pages are fetched once and shared between checks and the broken-link sample', async (t) => {
  const site = await withSite(t, { '/': page(`${para('Plumbing in Austin. ')}<a href="/quote-request">Get a quote</a>`), '/quote-request': page(`<h1>Quote</h1>${FORM}`) });
  const a = await run(site.url, ['plumbing_hvac']);
  assert.equal(a.nicheChecks.plumbing_hvac.quoteForm.status, 'pass');
  assert.equal(site.hits['/quote-request'], 1);
  assert.equal(a.checks.brokenLinks.status, 'pass');
});

test('multi-niche leads get every niche\'s checks, and the plumbing mirror only appears with that niche', async (t) => {
  const site = await withSite(t, DENTAL_GOOD);
  const both = await run(site.url, ['dental', 'real_estate', 'nonsense']);
  assert.deepEqual(both.niches, ['dental', 'real_estate']);
  assert.deepEqual(Object.keys(both.nicheChecks.dental), ['booking', 'treatmentPages', 'newPatient', 'insurance']);
  assert.deepEqual(Object.keys(both.nicheChecks.real_estate), ['listings', 'valuation', 'agents', 'contactForm']);
  assert.equal(both.checks.telLink, undefined);
  for (const id of ['https', 'viewport', 'speed', 'brokenLinks', 'copyright', 'contactVisibility']) assert.ok(both.checks[id], id);
  assert.equal(both.checks.speed.status, 'unavailable'); // no PSI key: never invented
});

test('a check that throws is reported as inconclusive and does not lose the others', async (t) => {
  const site = await withSite(t, { '/': page(para('Dentist. ')) });
  const orig = NICHES.dental.checks[0].run; NICHES.dental.checks[0].run = () => { throw new Error('boom'); };
  t.after(() => { NICHES.dental.checks[0].run = orig; });
  const a = await run(site.url, ['dental']);
  assert.equal(a.nicheChecks.dental.booking.status, 'inconclusive'); assert.match(a.nicheChecks.dental.booking.evidence, /failed to run/);
  assert.ok(a.nicheChecks.dental.insurance);
});

test('scoring is untouched this phase: niche checks are stored but not scored', async (t) => {
  const site = await withSite(t, { '/': page(para('Dentist in Leeds. ')) });
  const a = await run(site.url, ['dental']);
  const s = scoreLead({ website: site.url, analysis: a, rating: 4.5, reviewCount: 50, phone: '1' });
  const none = scoreLead({ website: site.url, analysis: { ...a, nicheChecks: {} }, rating: 4.5, reviewCount: 50, phone: '1' });
  assert.equal(s.total, none.total);
});

// ---------------- job integration: analysis reuse ----------------

test('stored analyses are reused only if current and covering every niche of the lead', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lf-c-'));
  const store = createStore(path.join(dir, 'store.json'));
  const calls = [];
  const analyzeFn = async (url, { niches }) => { calls.push([...niches].sort().join('+')); return { checked: true, checkedAt: new Date().toISOString(), checksVersion: CHECKS_VERSION, niches, checks: {}, nicheChecks: {}, emails: [] }; };
  const place = (niche, category) => ({ id: 'biz', name: 'Biz', address: 'A', website: 'https://biz.example', phone: '1', rating: 4.8, reviewCount: 99, associations: [{ niche, category }] });
  let current;
  const srv = createServer({ env: { GOOGLE_PLACES_API_KEY: 'K' }, store, jobsOverrides: { analyzeFn, discoverFn: async () => ({ places: [current], stats: { requests: 0 }, stopped: null }) } });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  const search = async (niche) => {
    const { jobId } = await (await fetch(base + '/api/search', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ country: 'USA', city: 'Austin', niche }) })).json();
    for (let i = 0; i < 100; i++) { const j = await (await fetch(`${base}/api/jobs/${jobId}`)).json(); if (j.stage === 'done' || j.stage === 'error') return j; await new Promise((r) => setTimeout(r, 30)); }
  };
  current = place('dental', 'dentist'); await search('dental');
  assert.deepEqual(calls, ['dental']);
  await search('dental'); // same niche, fresh analysis: reused
  assert.deepEqual(calls, ['dental']);
  current = place('real_estate', 'real_estate_agent'); await search('real_estate'); // new niche: needs its checks too
  assert.deepEqual(calls, ['dental', 'dental+real_estate']);
  current = place('dental', 'dentist'); await search('dental'); // now covers both: reused
  assert.equal(calls.length, 2);
  store.get('biz').analysis.checksVersion = 1; // an analysis from older check logic is not trusted
  await search('dental');
  assert.equal(calls.length, 3);
  assert.deepEqual(store.get('biz').associations.map((a) => a.niche).sort(), ['dental', 'real_estate']);
});

// ---------------- the flaky test from the previous phase ----------------

test('usage file writes retry transient Windows EPERM/EBUSY and still fail closed', () => {
  let n = 0; const sleeps = [];
  const flaky = () => { if (++n <= 3) throw Object.assign(new Error('locked'), { code: 'EPERM' }); return 'ok'; };
  assert.equal(renameWithRetry('a', 'b', flaky, (ms) => sleeps.push(ms)), 'ok');
  assert.equal(n, 4); assert.equal(sleeps.length, 3);
  let m = 0;
  assert.throws(() => renameWithRetry('a', 'b', () => { m++; throw Object.assign(new Error('locked'), { code: 'EBUSY' }); }, () => {}), /locked/);
  assert.equal(m, 15); // bounded
  let k = 0;
  assert.throws(() => renameWithRetry('a', 'b', () => { k++; throw Object.assign(new Error('disk'), { code: 'ENOSPC' }); }, () => {}), /disk/);
  assert.equal(k, 1); // other errors are not retried
});
