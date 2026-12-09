// Phase 5: regression tests for the problems found by the real-site crawl (blocked homepage scored as a site, service-area,
// contact-form, registration wording, copyright formats, weak-evidence passes) plus confidence levels and robots.txt caching.
// Every site here is a local fixture server; no test contacts the internet, Google or PageSpeed.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { analyzeSite, CHECKS_VERSION } from '../app/analysis.mjs';
import { scoreLead } from '../app/scoring.mjs';
import { recommend } from '../app/recommend.mjs';
import { analyzeHtml } from '../lead-screener.mjs';
import { areaListMention } from '../app/checks/helpers.mjs';
import { findingsOf } from '../app/leads-query.mjs';

const para = (s) => `<p>${s.repeat(Math.ceil(450 / s.length))}</p>`;
const page = (body, head = '<meta name="viewport" content="width=device-width">', footer = '&copy; 2026 Fixture Co') =>
  `<!doctype html><html><head><title>Fixture</title>${head}</head><body>${body}<footer>${footer}</footer></body></html>`;
const FORM = '<form><input name="name"><input name="email"><textarea name="msg"></textarea></form>';

async function withSite(t, routes, { robots = 'User-agent: *\nDisallow:', robotsStatus = 200 } = {}) {
  const hits = {};
  const srv = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    hits[p] = (hits[p] || 0) + 1;
    if (p === '/robots.txt') { res.writeHead(robotsStatus, { 'content-type': 'text/plain' }); return res.end(robotsStatus === 200 ? robots : 'denied'); }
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

// ---------------- 1. non-OK homepage responses are never analysed ----------------

// A padded error page longer than 500 bytes: the old code mistook this for a real homepage and scored it.
const ERROR_PAGE = `<html><head><title>Error</title></head><body><h1>Access denied</h1>${'<p>The request could not be completed. </p>'.repeat(20)}</body></html>`;

for (const [code, blocked] of [[401, true], [403, true], [404, false], [410, false], [429, true], [500, false], [503, false]]) {
  test(`homepage HTTP ${code}: site is not analysed, not crawled further, not scored, no recommendations`, async (t) => {
    const site = await withSite(t, {
      '/': { status: code, body: ERROR_PAGE },
      '/contact': page(para('Contact us. ')), '/about': page(para('About us. ')),
    });
    const a = await run(site.url, ['plumbing_hvac']);
    assert.equal(a.checked, false);
    assert.equal(a.httpStatus, code);
    assert.equal(a.blocked, blocked);
    assert.match(a.reason, new RegExp(`^HTTP ${code}`));
    assert.deepEqual(a.checks, {}); assert.deepEqual(a.nicheChecks, {}); assert.deepEqual(a.emails, []);
    // Only robots.txt and the homepage were requested: nothing else on the site was touched.
    assert.deepEqual(Object.keys(site.hits).sort(), ['/', '/robots.txt']);
    assert.equal(site.hits['/'], 1);
    const lead = { website: site.url, rating: 4.8, reviewCount: 120, phone: '555', associations: [{ niche: 'plumbing_hvac', category: 'plumber' }], analysis: a };
    const s = scoreLead(lead);
    assert.equal(s.universal.points, 0); assert.equal(s.niche.points, 0);
    assert.ok(s.universal.components.every((r) => r.outcome === 'Not scored'));
    assert.deepEqual(recommend(lead, s), []);
    assert.equal(findingsOf(s).issues.length, 0);
  });
}

test('a blocked homepage whose robots.txt is also 403 is still reported as blocked (the 403 error page is not read as the site)', async (t) => {
  const site = await withSite(t, { '/': { status: 403, body: ERROR_PAGE } }, { robotsStatus: 403 });
  const a = await run(site.url, ['dental']);
  assert.equal(a.checked, false); assert.equal(a.blocked, true); assert.equal(a.httpStatus, 403);
  assert.equal(a.checks.viewport, undefined); // the old code reported a false "no viewport" issue from the block page
});

test('a healthy homepage is unaffected by the stricter status handling', async (t) => {
  const site = await withSite(t, { '/': page(para('We repair boilers. ')) });
  const a = await run(site.url, ['plumbing_hvac']);
  assert.equal(a.checked, true); assert.equal(a.blocked, undefined); assert.equal(a.checks.viewport.status, 'pass');
});

// ---------------- 2. robots.txt is read once per origin per crawl ----------------

test('robots.txt is fetched once per origin for the whole crawl, and Disallow rules are still obeyed', async (t) => {
  const site = await withSite(t, {
    '/': page(`${para('Family dentistry. ')}<a href="/services">Services</a><a href="/new-patients">New Patients</a><a href="/contact">Contact</a><a href="/private">Private</a>`),
    '/services': page(para('Our services include fillings and crowns. ')), '/new-patients': page(para('New patients are welcome. ')),
    '/contact': page(para('Contact. ')), '/private': page(para('Secret. ')),
  }, { robots: 'User-agent: *\nDisallow: /private' });
  const a = await run(site.url, ['dental']);
  assert.equal(a.checked, true);
  assert.equal(site.hits['/robots.txt'], 1);
  assert.equal(site.hits['/private'] || 0, 0);
});

// ---------------- 3. service area: explicit lists of places ----------------

test('areaListMention: recognises explicit city lists with service-area context, and ignores navigation and service lists', () => {
  const lps = 'Repairing all makes of gas and oil boilers in the Leeds, Bradford, Skipton, and Harrogate areas. Heating & Plumbing Services';
  assert.deepEqual(areaListMention(lps).places, ['Leeds', 'Bradford', 'Skipton', 'Harrogate']);
  assert.deepEqual(areaListMention('We are proudly serving Austin, Round Rock and Cedar Park.').places, ['Austin', 'Round Rock', 'Cedar Park']);
  assert.ok(areaListMention('Covering Greater Manchester, Cheshire, Lancashire & Merseyside'));
  assert.equal(areaListMention('Home About Services Gas, Oil, Electric Contact Us'), null);          // no area context
  assert.equal(areaListMention('We offer Boilers, Radiators and Showers for every home.'), null);      // services, not places
  assert.equal(areaListMention('We serve Leeds and Bradford.'), null);                                 // only two places
});

test('plumbing/HVAC service area: a homepage that lists its areas is "info", not an invented "no service-area wording" issue', async (t) => {
  const site = await withSite(t, { '/': page(`<h1>LPS Heating</h1>${para('Installing and repairing all makes of gas and oil boilers in the Leeds, Bradford, Skipton, and Harrogate areas. ')}`) });
  const a = await run(site.url, ['plumbing_hvac']);
  const sa = a.nicheChecks.plumbing_hvac.serviceArea;
  assert.equal(sa.status, 'info'); assert.match(sa.evidence, /lists the areas served \(4 places/); assert.equal(sa.confidence, null);
  // ...while a site with no area wording at all is still an issue
  const none = await withSite(t, { '/': page(para('We repair boilers and fix leaks quickly. ')) });
  assert.equal((await run(none.url, ['plumbing_hvac'])).nicheChecks.plumbing_hvac.serviceArea.status, 'issue');
});

// ---------------- 4. contact form: all relevant pages already fetched ----------------

test('real estate contact form: a contact link that only leads to a branch finder does not hide the enquiry form on /request-valuation/', async (t) => {
  const site = await withSite(t, {
    '/': page(`${para('Estate agents in Manchester. ')}<a href="/estate-agents/">Contact</a><a href="/request-valuation/">Request Valuation</a>`),
    '/estate-agents/': page(`<h1>Contact us</h1>${para('Find your nearest branch. ')}`),
    '/request-valuation/': page(`<h1>Request a valuation</h1>${para('Tell us about your property. ')}${FORM}`),
  });
  const a = await run(site.url, ['real_estate']);
  const cf = a.nicheChecks.real_estate.contactForm;
  assert.equal(cf.status, 'pass'); assert.match(cf.evidence, /request-valuation/);
});

test('real estate contact form: a form found by another check on a relevant page still counts (lower confidence); a site with no form is still an issue', async (t) => {
  // /sell is only reachable through the valuation link, so the valuation check reads it first; contactForm then reuses it.
  const site = await withSite(t, {
    '/': page(`${para('Estate agents. ')}<a href="/contact">Contact</a><a href="/book-a-valuation">Value my home</a>`),
    '/contact': page(para('Phone us on the number above. ')),
    '/book-a-valuation': page(`${para('Book your free valuation. ')}${FORM}`),
  });
  assert.equal((await run(site.url, ['real_estate'])).nicheChecks.real_estate.contactForm.status, 'pass');
  const noForm = await withSite(t, { '/': page(`${para('Estate agents. ')}<a href="/contact">Contact</a>`), '/contact': page(para('Phone us. ')) });
  assert.equal((await run(noForm.url, ['real_estate'])).nicheChecks.real_estate.contactForm.status, 'issue');
});

// ---------------- 5. registration wording as new-patient evidence ----------------

test('dental new patient: "Private Patient Registration" is possible new-patient evidence (medium confidence), not a missing page', async (t) => {
  const site = await withSite(t, {
    '/': page(`${para('Dental practice in Garforth. ')}<nav><a href="/private-patient-registration">Private Patient Registration</a></nav>`),
    '/private-patient-registration': page(`<h1>Private Patient Registration</h1>${para('To register as a private patient with the practice please complete the registration form. ')}`),
  });
  const np = (await run(site.url, ['dental'])).nicheChecks.dental.newPatient;
  assert.equal(np.status, 'pass'); assert.equal(np.confidence, 'medium'); assert.match(np.evidence, /registration or first-visit wording/);
  // an explicit "new patients" page is the strongest evidence
  const strong = await withSite(t, { '/': page(`${para('Dental practice. ')}<a href="/new-patients">New Patients</a>`), '/new-patients': page(`<h1>New patients</h1>${para('New patients are welcome. ')}`) });
  assert.equal((await run(strong.url, ['dental'])).nicheChecks.dental.newPatient.confidence, 'high');
  // no such wording anywhere is still an issue
  const none = await withSite(t, { '/': page(para('Dental practice in Leeds. ')) });
  assert.equal((await run(none.url, ['dental'])).nicheChecks.dental.newPatient.status, 'issue');
});

// ---------------- 6. copyright formats ----------------

test('copyright: common symbols and footer formats are recognised', () => {
  const year = (footer) => analyzeHtml(`<html><body><footer>${footer}</footer></body></html>`, '').copyrightYear;
  assert.equal(year('©2026 Acme'), 2026);
  assert.equal(year('&copy; 2019 - 2026 Acme Ltd'), 2026);
  assert.equal(year('&copy; 2018 &ndash; 2025 Acme'), 2025);
  assert.equal(year('Copyright: 2026 Acme'), 2026);
  assert.equal(year('Copyright &#169; 2024'), 2024);
  assert.equal(year('(c) 2023 Acme'), 2023);
  assert.equal(year('Ⓒ 2022 Acme'), 2022);
  assert.equal(year('2025 © Acme'), 2025);
  assert.equal(year('© <span>2026</span> Acme'), 2026);
  assert.equal(year('© Acme. All rights reserved 2025'), 2025);
  assert.equal(year('© Acme 2026. All rights reserved.'), 2026);
  assert.equal(year('© <script>document.write(new Date().getFullYear())</script> Acme'), new Date().getFullYear());
  assert.equal(year('Established 1999. Tel 0161 123 4567'), null); // a year with no copyright notice is not a copyright year
});

test('copyright: a notice with no year is reported as such, not as "no copyright found" (Peter Anthony footer)', async (t) => {
  const withNotice = await withSite(t, { '/': page(para('Estate agents. '), undefined, '<p>© Copyright Peter Anthony Estates Ltd. </p>') });
  const c = (await run(withNotice.url, ['real_estate'])).checks.copyright;
  assert.equal(c.status, 'info'); assert.match(c.evidence, /notice was found but it states no year/); assert.equal(c.confidence, null);
  const none = await withSite(t, { '/': page(para('Estate agents. '), undefined, 'Registered office: Manchester') });
  assert.match((await run(none.url, ['real_estate'])).checks.copyright.evidence, /No copyright notice found/);
  const stale = await withSite(t, { '/': page(para('Estate agents. '), undefined, '&copy; 2019 Old Co') });
  assert.equal((await run(stale.url, ['real_estate'])).checks.copyright.status, 'issue');
});

// ---------------- 7. confidence levels (weak passes) ----------------

test('confidence: a single weak "same-day service" keyword is a low-confidence pass; explicit 24/7 wording in a heading is high', async (t) => {
  const weak = await withSite(t, { '/': page(`${para('Heating and cooling. ')}<a href="/book">Book same-day service online</a>`) });
  const w = (await run(weak.url, ['plumbing_hvac'])).nicheChecks.plumbing_hvac.emergency;
  assert.equal(w.status, 'pass'); assert.equal(w.confidence, 'low'); assert.match(w.evidence, /single weak keyword/);
  const strong = await withSite(t, { '/': page(`<h1>24/7 Emergency Plumbing</h1>${para('Local plumbers. ')}`) });
  const s = (await run(strong.url, ['plumbing_hvac'])).nicheChecks.plumbing_hvac.emergency;
  assert.equal(s.status, 'pass'); assert.equal(s.confidence, 'high');
  const body = await withSite(t, { '/': page(`${para('Local plumbers. ')}<p>We offer emergency plumbing repairs.</p>`) });
  assert.equal((await run(body.url, ['plumbing_hvac'])).nicheChecks.plumbing_hvac.emergency.confidence, 'medium');
});

test('confidence: links that lead back to the one-page homepage give low-confidence new-patient and insurance passes (Casement)', async (t) => {
  const home = page(`${para('Family dentistry in Denver. ')}<p>First visit: please arrive 15 minutes early. Make a payment online.</p>
    <a href="/home#firstvisit">First Visit</a> <a href="/home/#payment">Make a Payment</a>`);
  const site = await withSite(t, { '/': home, '/home': home, '/home/': home });
  const d = (await run(site.url, ['dental'])).nicheChecks.dental;
  assert.equal(d.newPatient.status, 'pass'); assert.equal(d.newPatient.confidence, 'low'); assert.match(d.newPatient.evidence, /homepage itself/);
  assert.equal(d.insurance.status, 'pass'); assert.equal(d.insurance.confidence, 'low');
});

test('confidence: an insurance page with a bare "payment" word is low; one naming insurers is high', async (t) => {
  const weak = await withSite(t, { '/': page(`${para('Dentist. ')}<a href="/payment">Payment</a>`), '/payment': page(para('Payment is due at the time of your visit. ')) });
  assert.equal((await run(weak.url, ['dental'])).nicheChecks.dental.insurance.confidence, 'low');
  const strong = await withSite(t, { '/': page(`${para('Dentist. ')}<a href="/insurance">Insurance</a>`), '/insurance': page(`${para('We accept Delta Dental and Cigna insurance plans. ')}`) });
  assert.equal((await run(strong.url, ['dental'])).nicheChecks.dental.insurance.confidence, 'high');
});

test('confidence: an agents page with a single role mention is a low-confidence pass (Campion); a real team page is higher', async (t) => {
  const thin = await withSite(t, { '/': page(`${para('Boston real estate. ')}<a href="/our-agents/">Find An Agent</a>`), '/our-agents/': page(`<h1>Find a Boston agent</h1><p>Speak to our broker today.</p>${para('Whether you are buying or selling a property in the city, we can help. ')}`) });
  const a = (await run(thin.url, ['real_estate'])).nicheChecks.real_estate.agents;
  assert.equal(a.status, 'pass'); assert.equal(a.confidence, 'low');
  const people = ['Maria Lopez', 'James Carter', 'Priya Shah', 'Tom Becker', 'Alice Brown', 'Dan Wu'].map((n) => `<h3>${n}</h3><p>Licensed agent and realtor with ten years of experience.</p>`).join('');
  const team = await withSite(t, { '/': page(`${para('Boston real estate. ')}<a href="/team">Our Team</a>`), '/team': page(`<h1>Our team</h1>${people}`) });
  assert.equal((await run(team.url, ['real_estate'])).nicheChecks.real_estate.agents.confidence, 'high');
});

test('confidence: deterministic checks are high, and inconclusive / info / unavailable results carry no confidence', async (t) => {
  const site = await withSite(t, { '/': page(para('We repair pipes. ')) });
  const a = await run(site.url, ['plumbing_hvac']);
  assert.equal(a.checks.viewport.confidence, 'high'); assert.equal(a.checks.https.confidence, 'high');
  assert.equal(a.checks.speed.status, 'unavailable'); assert.equal(a.checks.speed.confidence, null);
  assert.equal(a.checks.builder.confidence, null);
  const shell = await withSite(t, { '/': '<html><head><meta name="viewport" content="width=device-width"></head><body><div id="root"></div><script src="/app.js"></script></body></html>' });
  const j = await run(shell.url, ['plumbing_hvac']);
  for (const c of Object.values(j.nicheChecks.plumbing_hvac)) { assert.equal(c.status, 'inconclusive'); assert.equal(c.confidence, null); }
});

// ---------------- 8. confidence never changes the score; stored data stays compatible ----------------

test('score and recommendations are identical whatever the confidence; old analyses without confidence still score', async (t) => {
  const site = await withSite(t, { '/': page(para('We repair pipes and boilers across the county. '), '') });
  const a = await run(site.url, ['plumbing_hvac']);
  const lead = (analysis) => ({ website: site.url, rating: 4.6, reviewCount: 80, phone: '1', associations: [{ niche: 'plumbing_hvac', category: 'plumber' }], analysis });
  const base = scoreLead(lead(a));
  assert.ok(base.universal.points + base.niche.points > 0);
  const lowered = structuredClone(a);
  for (const c of [...Object.values(lowered.checks), ...Object.values(lowered.nicheChecks.plumbing_hvac)]) if (c.confidence) c.confidence = 'low';
  const legacy = structuredClone(a); // a v2-era analysis stored before confidence existed
  for (const c of [...Object.values(legacy.checks), ...Object.values(legacy.nicheChecks.plumbing_hvac)]) delete c.confidence;
  for (const variant of [lowered, legacy]) {
    const s = scoreLead(lead(variant));
    assert.equal(s.total, base.total);
    assert.deepEqual(recommend(lead(variant), s).map((r) => [r.id, r.points]), recommend(lead(a), base).map((r) => [r.id, r.points]));
  }
  assert.ok(recommend(lead(a), base).every((r) => 'confidence' in r));
  assert.ok(scoreLead(lead(legacy)).universal.components.every((r) => r.confidence === null));
  assert.equal(CHECKS_VERSION, 3); // older stored analyses are re-run by the job's freshness check
});

test('overlap groups still count once when several overlapping checks report issues', async (t) => {
  const site = await withSite(t, { '/': page(para('We repair pipes and boilers across the county. ')) });
  const a = await run(site.url, ['plumbing_hvac']);
  assert.equal(a.nicheChecks.plumbing_hvac.telLink.status, 'issue'); assert.equal(a.nicheChecks.plumbing_hvac.quoteForm.status, 'issue');
  const s = scoreLead({ website: site.url, associations: [{ niche: 'plumbing_hvac', category: 'plumber' }], analysis: a });
  const phone = s.niche.components.filter((r) => r.overlap === 'phone' && r.points > 0);
  assert.ok(phone.length <= 1);
  assert.ok(s.niche.points <= 35);
});
