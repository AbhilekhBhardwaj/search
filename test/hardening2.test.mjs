// Phase 5 hardening pass: non-HTML and oversized homepages (B1, B2), lead-update validation (B4), All Niches resilience (B7)
// and informational confidence (B6). Everything runs against local fixtures or mocked Places; nothing touches the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyzeSite } from '../app/analysis.mjs';
import { findEmails } from '../lead-screener.mjs';
import { scoreLead } from '../app/scoring.mjs';
import { recommend } from '../app/recommend.mjs';
import { createStore, isCalendarDate } from '../app/store.mjs';
import { createServer } from '../app/server.mjs';
import { discover } from '../app/discovery/google-places.mjs';
import { buildQueries, resolveSelection } from '../app/niches.mjs';

const para = (s) => `<p>${s.repeat(Math.ceil(450 / s.length))}</p>`;
const HTML = `<!doctype html><html><head><title>Ok</title><meta name="viewport" content="width=device-width"></head><body><h1>Plumbing</h1>${para('We repair pipes and boilers across the county. ')}<footer>&copy; 2026 Co</footer></body></html>`;

// One local server; `handler(req, res)` decides what the homepage does. robots.txt always allows everything.
async function withServer(t, handler) {
  const seen = { paths: [], bytesSent: 0 };
  const srv = http.createServer((req, res) => {
    seen.paths.push(req.url);
    if (req.url === '/robots.txt') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('User-agent: *\nDisallow:'); }
    handler(req, res, seen);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });
  return { url: `http://127.0.0.1:${srv.address().port}/`, seen };
}
const analyse = (url, niche = 'plumbing_hvac') => analyzeSite(url, { niches: [niche], crawlDelayMs: 0 });
const leadFor = (url, analysis) => ({ website: url, rating: 4.8, reviewCount: 120, phone: '1', associations: [{ niche: 'plumbing_hvac', category: 'plumber' }], analysis });
function assertNotAnalysed(a, seen, kind) {
  assert.equal(a.checked, false); assert.equal(a.unanalysable, kind); assert.equal(a.blocked, false);
  assert.deepEqual(a.checks, {}); assert.deepEqual(a.nicheChecks, {}); assert.deepEqual(a.pagesInspected, []); assert.deepEqual(a.emails, []);
  assert.ok(seen.paths.every((p) => p === '/' || p === '/robots.txt'), `only the homepage and robots.txt were requested: ${seen.paths}`);
  const lead = leadFor('http://x/', a); const s = scoreLead(lead);
  assert.equal(s.universal.points, 0); assert.equal(s.niche.points, 0);
  assert.ok(s.universal.components.every((r) => r.outcome === 'Not scored'));
  assert.deepEqual(recommend(lead, s), []);
}

// ---------------- B1: non-HTML homepage ----------------

for (const [type, body] of [
  ['application/json', JSON.stringify({ hello: 'world', items: [1, 2, 3] })],
  ['application/pdf', '%PDF-1.7 fake pdf bytes'],
  ['image/png', 'fake png bytes'],
  ['image/jpeg', 'fake jpeg bytes'],
  ['application/xml', '<?xml version="1.0"?><root><item>1</item></root>'],
  ['text/css', 'body { color: red }'],
  ['application/zip', 'PK fake zip'],
]) {
  test(`B1: HTTP 200 with content type ${type} is not analysable: no checks, no score, no recommendations`, async (t) => {
    const site = await withServer(t, (req, res) => { res.writeHead(200, { 'content-type': type }); res.end(body); });
    const a = await analyse(site.url);
    assertNotAnalysed(a, site.seen, 'not-html');
    assert.match(a.reason, new RegExp(`not an HTML page \\(content type ${type.replace('/', '\\/')}\\)`));
  });
}

test('B1: content type is checked before the body: a non-HTML response is cancelled without being read', async (t) => {
  let sent = 0;
  const site = await withServer(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/pdf' });
    const timer = setInterval(() => { sent += 65536; if (!res.write(Buffer.alloc(65536))) { /* backpressure */ } }, 2);
    res.on('close', () => clearInterval(timer));
  });
  const a = await analyse(site.url);
  assert.equal(a.unanalysable, 'not-html'); assert.ok(sent < 20_000_000, `server was able to send ${sent} bytes`);
});

test('B1: a misleading type (text/html with a JSON or PDF body, or no type at all) is not analysed', async (t) => {
  for (const [headers, body] of [
    [{ 'content-type': 'text/html' }, JSON.stringify({ error: 'nope', items: Array.from({ length: 50 }, (_, i) => i) })],
    [{ 'content-type': 'text/html; charset=utf-8' }, '%PDF-1.4 binary-looking content'],
    [{}, JSON.stringify({ a: 1 })],
    [{ 'content-type': 'text/html' }, 'Plain words with no markup at all, just a sentence about plumbing services.'],
    [{ 'content-type': 'application/octet-stream' }, '[1,2,3]'],
  ]) {
    const site = await withServer(t, (req, res) => { res.writeHead(200, headers); res.end(body); });
    const a = await analyse(site.url);
    assertNotAnalysed(a, site.seen, 'not-html');
    assert.match(a.reason, /does not look like HTML/);
  }
});

test('B1: real HTML is still analysed when the type is text/plain, octet-stream or missing (misconfigured servers)', async (t) => {
  for (const headers of [{ 'content-type': 'text/plain' }, { 'content-type': 'application/octet-stream' }, {}, { 'content-type': 'application/xhtml+xml' }, { 'content-type': 'text/html; charset=ISO-8859-1' }]) {
    const site = await withServer(t, (req, res) => { res.writeHead(200, headers); res.end(HTML); });
    const a = await analyse(site.url);
    assert.equal(a.checked, true, JSON.stringify(headers)); assert.equal(a.checks.viewport.status, 'pass');
  }
});

// ---------------- B2: homepage size limit ----------------

test('B2: a Content-Length above ~2 MB is rejected from the headers, and no partial content is kept', async (t) => {
  let sent = 0;
  const site = await withServer(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html', 'content-length': String(50_000_000) });
    res.write(HTML); sent += HTML.length; // would never finish
  });
  const a = await analyse(site.url);
  assertNotAnalysed(a, site.seen, 'too-large');
  assert.match(a.reason, /larger than 2 MB \(Content-Length 50000000 bytes\)/); assert.ok(sent < 10_000);
});

test('B2: a streamed (chunked, no Content-Length) body is cut off while reading, not after downloading it', async (t) => {
  let sent = 0, closedEarly = false;
  const site = await withServer(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.write('<html><head><title>x</title></head><body>');
    const timer = setInterval(() => { sent += 65536; res.write(Buffer.alloc(65536, 'a')); }, 1);
    res.on('close', () => { closedEarly = true; clearInterval(timer); });
  });
  const t0 = Date.now(); const a = await analyse(site.url);
  assertNotAnalysed(a, site.seen, 'too-large');
  assert.match(a.reason, /more than 2000000 bytes received/);
  assert.ok(Date.now() - t0 < 8000, 'returned promptly instead of reading an endless stream');
  await new Promise((r) => setTimeout(r, 100)); assert.ok(closedEarly, 'the connection was closed by the client');
  assert.ok(sent < 40_000_000, `server sent ${sent} bytes before the client hung up`);
});

test('B2: a compressed body that expands past the limit is rejected (the limit applies to decoded bytes)', async (t) => {
  const bomb = zlib.gzipSync(Buffer.concat([Buffer.from('<html><body>'), Buffer.alloc(30_000_000, 'a')]));
  assert.ok(bomb.length < 100_000);
  const site = await withServer(t, (req, res) => { res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip', 'content-length': String(bomb.length) }); res.end(bomb); });
  const a = await analyse(site.url); assertNotAnalysed(a, site.seen, 'too-large');
});

test('B2: a page just under the limit is still analysed; one just over is not', async (t) => {
  const make = (bytes) => '<!doctype html><html><head><title>Big</title><meta name="viewport" content="width=device-width"></head><body><p>' + 'word '.repeat(Math.floor(bytes / 5)) + '</p></body></html>';
  const under = await withServer(t, (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(make(1_900_000)); });
  assert.equal((await analyse(under.url)).checked, true);
  const over = await withServer(t, (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.write(make(2_100_000)); res.end(); }); // chunked
  assertNotAnalysed(await analyse(over.url), over.seen, 'too-large');
});

// ---------------- B4: lead-update validation ----------------

function storeWithLead() {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'lf-upd-')), 'store.json'); const store = createStore(file);
  store.upsert({ id: 'L1', name: 'Lead One', website: 'http://x', associations: [{ niche: 'dental', category: 'dentist' }], rating: 4.8, reviewCount: 50, analysis: { checked: false, reason: 'r', checkedAt: '2026-12-01T00:00:00Z' }, score: { total: 5 }, recommendations: [] });
  store.update('L1', { status: 'Interested', notes: 'keep me', nextFollowUp: '2026-12-20', saved: true });
  return { store, file };
}
const snapshot = (store) => JSON.stringify(store.get('L1'));

test('B4: isCalendarDate accepts real dates and rejects impossible ones', () => {
  for (const ok of ['2026-12-31', '2024-02-29', '2000-02-29', '2026-01-01']) assert.equal(isCalendarDate(ok), true, ok);
  for (const bad of ['2026-02-31', '2026-13-01', '2026-00-10', '2026-04-31', '2025-02-29', '2100-02-29', '2026-1-1', '26-01-01', '2026-02-3x', '']) assert.equal(isCalendarDate(bad), false, bad);
});

test('B4: invalid types and impossible dates are rejected (400) and leave the stored lead unchanged', () => {
  const { store } = storeWithLead(); const before = snapshot(store);
  const invalid = [
    { saved: 'false' }, { saved: 'yes' }, { saved: 1 }, { saved: 0 }, { saved: null }, { saved: {} },
    { notes: { a: 1 } }, { notes: 123 }, { notes: null }, { notes: ['x'] }, { notes: true },
    { status: 'Hot' }, { status: 3 }, { status: null }, { status: ['New'] },
    { nextFollowUp: '2026-02-31' }, { nextFollowUp: '2026-13-45' }, { nextFollowUp: '2025-02-29' }, { nextFollowUp: '12/31/2026' }, { nextFollowUp: 20261231 }, { nextFollowUp: false }, { nextFollowUp: {} },
    { outreachDate: '2026-04-31' }, { outreachDate: 5 },
  ];
  for (const patch of invalid) {
    assert.throws(() => store.update('L1', patch), (e) => e.status === 400, JSON.stringify(patch));
    assert.equal(snapshot(store), before, `unchanged after ${JSON.stringify(patch)}`);
  }
  for (const patch of [null, [], 'text', 5]) assert.throws(() => store.update('L1', patch), (e) => e.status === 400);
  assert.equal(snapshot(store), before);
});

test('B4: a patch with one invalid field changes nothing at all (all-or-nothing)', () => {
  const { store } = storeWithLead(); const before = snapshot(store);
  assert.throws(() => store.update('L1', { notes: 'new note', status: 'Won', saved: false, nextFollowUp: '2026-02-31' }), (e) => e.status === 400);
  assert.equal(snapshot(store), before);
  assert.throws(() => store.update('L1', { notes: 'new note', saved: 'no' }), (e) => e.status === 400);
  assert.equal(snapshot(store), before);
});

test('B4: valid updates still work, including clearing dates, and are persisted', () => {
  const { store, file } = storeWithLead();
  let l = store.update('L1', { notes: 'a "quoted", multi\nline note', saved: false, status: 'Contacted', nextFollowUp: '2024-02-29', outreachDate: '2026-12-01' });
  assert.equal(l.notes, 'a "quoted", multi\nline note'); assert.equal(l.status, 'Contacted'); assert.equal(l.saved, true); // tracking implies saved
  assert.equal(l.nextFollowUp, '2024-02-29'); assert.equal(l.outreachDate, '2026-12-01');
  l = store.update('L1', { nextFollowUp: '', outreachDate: null }); assert.equal(l.nextFollowUp, null); assert.equal(l.outreachDate, null);
  l = store.update('L1', { saved: true }); assert.equal(l.saved, true);
  l = store.update('L1', { notes: 'x'.repeat(5000) }); assert.equal(l.notes.length, 4000);
  l = store.update('L1', { notes: '' }); assert.equal(l.notes, '');
  store.flush(); assert.equal(createStore(file).get('L1').status, 'Contacted');
  assert.equal(store.update('nope', { saved: true }), null);
});

test('B4: over HTTP an invalid update returns 400 with a message and does not modify the lead', async (t) => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'lf-upd2-')), 'store.json'); const store = createStore(file);
  store.upsert({ id: 'L1', name: 'Lead One', website: null, associations: [{ niche: 'dental', category: 'dentist' }], rating: 4.8, reviewCount: 50, analysis: null, score: { total: 5 }, recommendations: [] });
  const srv = createServer({ env: { GOOGLE_PLACES_API_KEY: 'K' }, store }); await new Promise((r) => srv.listen(0, '127.0.0.1', r)); t.after(() => srv.close());
  const call = async (body) => { const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/leads/L1`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) }); return { status: r.status, json: await r.json() }; };
  const before = snapshot(store);
  for (const [body, re] of [[{ saved: 'false' }, /saved/], [{ notes: { a: 1 } }, /notes/], [{ nextFollowUp: '2026-02-31' }, /real calendar date/], [{ nextFollowUp: '2026-13-45' }, /real calendar date/], [{ status: 'Hot' }, /status/], ['null', /JSON object/], ['[1]', /JSON object/], [{ notes: 'ok', nextFollowUp: '2026-02-31' }, /calendar/]]) {
    const r = await call(body); assert.equal(r.status, 400, JSON.stringify(body)); assert.match(r.json.error, re); assert.equal(snapshot(store), before);
  }
  assert.equal((await call({ notes: 'fine', saved: true, nextFollowUp: '2026-12-31' })).status, 200); assert.equal(store.get('L1').notes, 'fine');
});

// ---------------- B7: All Niches resilience ----------------

const gp = (id, name) => ({ id, displayName: { text: name }, formattedAddress: '1 High St', googleMapsUri: `https://maps.google.com/?cid=${id}`, nationalPhoneNumber: '555', rating: 4.8, userRatingCount: 80, primaryTypeDisplayName: { text: 'Business' }, businessStatus: 'OPERATIONAL' });
const QUERIES = buildQueries(resolveSelection('all', 'all'), 'Austin', 'United States'); // plumber, hvac, dentist, real estate
const which = (text) => (/plumber/.test(text) ? 'plumber' : /HVAC/.test(text) ? 'hvac' : /dentist/.test(text) ? 'dentist' : 'realestate');

// `behaviour(kind, pageToken)` -> 'ok' | 500 | 429 | 403. Counts every request that reaches Places.
function mockPlaces(t, behaviour) {
  const orig = globalThis.fetch; const calls = [];
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...a) => realTimeout(fn, Math.min(ms, 3), ...a); // no real back-off waits
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) !== 'https://places.googleapis.com/v1/places:searchText') return orig(url, init);
    const body = JSON.parse(init.body); const kind = which(body.textQuery); calls.push({ kind, page: body.pageToken ? 2 : 1 });
    const b = behaviour(kind, !!body.pageToken);
    if (b !== 'ok') return new Response(JSON.stringify({ error: { code: b, message: `Mock error ${b}` } }), { status: b });
    const places = [gp(`${kind}-1`, `${kind} One`), gp(`${kind}-2`, `${kind} Two`)];
    return new Response(JSON.stringify({ places, ...(body.pageToken ? {} : { nextPageToken: 'T' }) }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = orig; globalThis.setTimeout = realTimeout; });
  return calls;
}
const run = (extra = {}) => { let sent = 0; return discover({ apiKey: 'KEY', country: 'USA', queries: QUERIES, max: 15, beforeRequest: () => { sent++; }, ...extra }).then((r) => ({ ...r, sent: () => sent })); };

for (const failing of ['plumber', 'dentist', 'realestate']) {
  const position = { plumber: 'first', dentist: 'middle', realestate: 'final' }[failing];
  test(`B7: a persistent server error in the ${position} search (${failing}) does not stop the other niches`, async (t) => {
    const calls = mockPlaces(t, (kind) => (kind === failing ? 500 : 'ok'));
    const r = await run();
    const found = new Set(r.places.map((p) => p.id.split('-')[0]));
    for (const k of ['plumber', 'hvac', 'dentist', 'realestate']) assert.equal(found.has(k), k !== failing, `${k} results`);
    assert.equal(r.stopped, null);
    assert.equal(r.queryErrors.length, 1); assert.equal(r.queryErrors[0].query, QUERIES.find((q) => which(q.text) === failing).text);
    assert.equal(r.queryErrors[0].niche, QUERIES.find((q) => which(q.text) === failing).niche); assert.equal(r.queryErrors[0].page, 1); assert.match(r.queryErrors[0].reason, /after 3 attempts/);
    // requests: 3 attempts for the failing search, 2 pages for each of the 3 good ones; every one was counted
    assert.equal(calls.length, 3 + 3 * 2); assert.equal(r.sent(), calls.length); assert.equal(r.stats.requests, calls.length);
  });
}

test('B7: a failure on page 2 keeps page 1 of that search, and the later searches still run', async (t) => {
  const calls = mockPlaces(t, (kind, paged) => (kind === 'hvac' && paged ? 500 : 'ok'));
  const r = await run();
  assert.equal(r.queryErrors.length, 1); assert.equal(r.queryErrors[0].page, 2);
  const ids = r.places.map((p) => p.id); assert.ok(ids.includes('hvac-1') && ids.includes('dentist-1') && ids.includes('realestate-1'));
  assert.equal(r.sent(), calls.length);
});

test('B7: quota/rate (429) and 4xx (invalid key) stop everything, since they would hit every search; partial results are kept', async (t) => {
  let calls = mockPlaces(t, (kind) => (kind === 'dentist' ? 429 : 'ok'));
  let r = await run();
  assert.ok(r.stopped && /429/.test(r.stopped.reason)); assert.deepEqual(r.queryErrors, []);
  assert.ok(r.places.some((p) => p.id.startsWith('plumber')) && !r.places.some((p) => p.id.startsWith('realestate')));
  assert.equal(r.sent(), calls.length);
  calls = mockPlaces(t, (kind) => (kind === 'hvac' ? 403 : 'ok'));
  r = await run(); assert.ok(r.stopped && /403/.test(r.stopped.reason)); assert.equal(calls.filter((c) => c.kind === 'hvac').length, 1, 'no retry on 403');
  assert.equal(r.sent(), calls.length);
  mockPlaces(t, () => 403); await assert.rejects(run(), /Places API 403/); // nothing succeeded: still an error
});

test('B7: two searches in a row failing (probable outage) stops the rest instead of burning more requests', async (t) => {
  const calls = mockPlaces(t, (kind) => (kind === 'plumber' || kind === 'hvac' ? 500 : 'ok'));
  await assert.rejects(run(), /after 3 attempts/); // nothing succeeded before the stop
  assert.equal(calls.length, 6); assert.ok(!calls.some((c) => c.kind === 'dentist'));
  const calls2 = mockPlaces(t, (kind) => (kind === 'hvac' || kind === 'dentist' ? 500 : 'ok'));
  const r = await run();
  assert.ok(r.places.some((p) => p.id.startsWith('plumber')) && r.stopped && /Two searches in a row failed/.test(r.stopped.reason) && r.queryErrors.length === 2);
  assert.ok(!calls2.some((c) => c.kind === 'realestate')); assert.equal(r.sent(), calls2.length);
});

test('B7: an all-failing run is still an error (nothing to show), and a healthy run reports no query errors', async (t) => {
  mockPlaces(t, () => 500); await assert.rejects(run(), /Places request failed/);
  mockPlaces(t, () => 'ok'); const r = await run(); assert.deepEqual(r.queryErrors, []); assert.equal(r.stopped, null);
});

test('B7: through the HTTP job a failed niche is reported by name, the other niches are saved, and usage counts the requests sent', async (t) => {
  const calls = mockPlaces(t, (kind) => (kind === 'dentist' ? 500 : 'ok'));
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'lf-b7-')), 'store.json'); const store = createStore(file);
  const srv = createServer({ env: { GOOGLE_PLACES_API_KEY: 'KEY', PLACES_MAX_REQUESTS_PER_SEARCH: '10' }, store, jobsOverrides: { analyzeFn: async () => ({ checked: false, reason: 'stub' }) } });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = await fetch(`${base}/api/search`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ country: 'USA', city: 'Austin', niche: 'all', category: 'all' }) });
  assert.equal(post.status, 202); const { jobId } = await post.json();
  let job; for (let i = 0; i < 100; i++) { job = await (await fetch(`${base}/api/jobs/${jobId}`)).json(); if (job.stage === 'done' || job.stage === 'error') break; await new Promise((r) => setTimeout(r, 20)); }
  assert.equal(job.stage, 'done'); assert.equal(job.summary.partial, true);
  assert.equal(job.summary.failedSearches.length, 1); assert.match(job.summary.failedSearches[0].search, /Dental/i);
  assert.ok(job.errors.some((e) => /Dental.*search failed on page 1.*Results from the other searches were kept/i.test(e)), job.errors.join(' | '));
  const names = store.all().map((l) => l.id.split('-')[0]); assert.ok(names.includes('plumber') && names.includes('realestate') && !names.includes('dentist'));
  assert.equal(job.summary.requestsUsed, calls.length); assert.equal(store.placesUsage(), calls.length);
});

// ---------------- B6: informational results carry no confidence ----------------

test('B6: informational results (jsRendered, builder, mobileNav, info outcomes, unavailable, inconclusive) have no confidence; pass and issue do', async (t) => {
  const site = await withServer(t, (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(HTML); });
  const a = await analyse(site.url);
  assert.equal(a.checks.jsRendered.status, 'pass'); assert.equal(a.checks.jsRendered.confidence, null);
  for (const [id, c] of Object.entries({ ...a.checks, ...a.nicheChecks.plumbing_hvac })) {
    if (c.status === 'pass' || c.status === 'issue') { if (id !== 'jsRendered') assert.ok(['high', 'medium', 'low'].includes(c.confidence), `${id} ${c.status} needs a confidence`); }
    else assert.equal(c.confidence, null, `${id} (${c.status}) must carry no confidence`);
  }
  assert.equal(a.checks.builder.confidence, null); assert.equal(a.checks.mobileNav.confidence, null); assert.equal(a.checks.speed.confidence, null);
  const shell = await withServer(t, (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html><head><meta name="viewport" content="width=device-width"></head><body><div id="root"></div><script src="/a.js"></script></body></html>'); });
  const j = await analyse(shell.url);
  assert.equal(j.checks.jsRendered.status, 'info'); assert.equal(j.checks.jsRendered.confidence, null);
  for (const c of Object.values(j.nicheChecks.plumbing_hvac)) { assert.equal(c.status, 'inconclusive'); assert.equal(c.confidence, null); }
  // an info result that tries to carry a confidence has it removed
  const lead = leadFor(site.url, a); const s = scoreLead(lead);
  assert.ok([...s.universal.components, ...s.niche.components].filter((r) => ['info', 'inconclusive', 'unavailable'].includes(r.status)).every((r) => r.confidence === null));
});

// ---------------- Email extraction on long unbroken text (EMAIL_RE must not be quadratic) ----------------

const noPagesCrawler = { get: async () => { throw new Error('no extra pages in this test'); } }; // contact pages are not needed here
const emailsOf = async (html) => (await findEmails({ finalUrl: 'http://acme.test/', html }, noPagesCrawler)).emails.map((e) => e.email);

test('email extraction: normal addresses are still found (text, mailto, mixed case, punctuation, subdomain)', async () => {
  const html = '<html><body><p>Write to Info@Acme.test or call us. Sales: sales@shop.acme.test.</p>'
    + '<a href="mailto:owner+leads@acme.test?subject=Hi">Mail</a><p>Not ours: someone@other.example</p>'
    + '<p>Plain text, jo.smith_1@acme.test, and trailing dot jane@acme.test.</p></body></html>';
  const found = (await emailsOf(html)).sort();
  assert.deepEqual(found, ['info@acme.test', 'jane@acme.test', 'jo.smith_1@acme.test', 'owner+leads@acme.test', 'sales@shop.acme.test']);
});

test('email extraction: a very long unbroken string is linear-time, and addresses next to it are still found', async () => {
  const run = (n) => 'a'.repeat(n);
  const timeFor = async (n) => { const t0 = process.hrtime.bigint(); await emailsOf(`<html><body><p>${run(n)}</p></body></html>`); return Number(process.hrtime.bigint() - t0) / 1e6; };
  await timeFor(1000); // warm up
  const ms = await timeFor(1_900_000);
  assert.ok(ms < 1500, `1.9 MB unbroken run took ${ms.toFixed(0)} ms (the old pattern took hours)`);
  // growth check: 4x the input must not cost anywhere near 16x (quadratic); allow generous noise
  const small = Math.max(await timeFor(100_000), 1); const big = await timeFor(400_000);
  assert.ok(big < small * 12 + 50, `100 KB: ${small.toFixed(1)} ms, 400 KB: ${big.toFixed(1)} ms`);
  // runs of address characters (dots, plus, dash) with no "@" are also fine, and a real address after the run is found
  const mixed = `<html><body><p>${'a.b-c+d_'.repeat(100_000)} contact us at hello@acme.test</p></body></html>`;
  const t0 = Date.now(); const found = await emailsOf(mixed);
  assert.ok(Date.now() - t0 < 1500); assert.deepEqual(found, ['hello@acme.test']);
});

test('email extraction: an address glued to a preceding run of address characters is matched as one token, not split', async () => {
  // "xhello@acme.test" is a single address; the lookbehind must not turn it into "hello@acme.test"
  assert.deepEqual(await emailsOf('<html><body><p>xhello@acme.test</p></body></html>'), ['xhello@acme.test']);
});
