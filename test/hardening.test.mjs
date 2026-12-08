// Phase 1 hardening: usage persistence, partial results, schema migration, analysis history, associations, secret hygiene.
// Everything here is local or mocked. No test contacts Google or any other external service.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { spawnSync, execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { createStore, migrateStore, SCHEMA_VERSION } from '../app/store.mjs';
import { createServer } from '../app/server.mjs';
import { redactSecrets } from '../app/env.mjs';

const tmp = () => mkdtempSync(path.join(tmpdir(), 'lf-h-'));
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const month = () => new Date().toISOString().slice(0, 7);
const day = () => new Date().toISOString().slice(0, 10);
const J = (base, method, p, body) => fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });

async function boot(t, { env = {}, store, overrides = {} } = {}) {
  const dir = tmp();
  store ||= createStore(path.join(dir, 'store.json'));
  const srv = createServer({ env: { GOOGLE_PLACES_API_KEY: 'TESTKEY-123456', ...env }, store, jobsOverrides: overrides });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  return { base: `http://127.0.0.1:${srv.address().port}`, store, dir };
}
async function finish(base, jobId) {
  let job;
  for (let i = 0; i < 100; i++) { job = await (await fetch(`${base}/api/jobs/${jobId}`)).json(); if (job.stage === 'done' || job.stage === 'error') return job; await new Promise((r) => setTimeout(r, 40)); }
  throw new Error('job did not finish');
}
// Replaces only Google Places calls; local test-server calls pass through.
function mockPlaces(t, handler) {
  const orig = globalThis.fetch; t.after(() => { globalThis.fetch = orig; });
  const calls = [];
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith('https://places.googleapis.com')) return orig(url, init);
    calls.push(JSON.parse(init.body));
    return handler(JSON.parse(init.body), calls.length);
  };
  return calls;
}
const gp = (id, name, extra = {}) => ({ id, displayName: { text: name }, rating: 4.8, userRatingCount: 90, nationalPhoneNumber: '(512) 555-0101', businessStatus: 'OPERATIONAL', formattedAddress: 'Austin, TX', googleMapsUri: 'https://maps.google.com/?cid=' + id, ...extra });
const ok = (places, nextPageToken) => new Response(JSON.stringify({ places, ...(nextPageToken ? { nextPageToken } : {}) }), { status: 200 });

// ---------------- 1. usage counter persistence ----------------

test('usage counters are on disk immediately, with no flush, and survive a restart', () => {
  const dir = tmp(); const file = path.join(dir, 'store.json');
  const a = createStore(file);
  a.countPlacesRequest(); a.countPlacesRequest(); a.countPlacesRequest();
  assert.equal(JSON.parse(readFileSync(path.join(dir, 'usage.json'), 'utf8')).months[month()], 3); // no flush(), no timer
  const b = createStore(file); // "restart"
  assert.equal(b.placesUsage(), 3); assert.equal(b.placesUsageDay(), 3);
});

test('a hard process kill right after counting cannot reset usage', () => {
  const dir = tmp(); const file = path.join(dir, 'store.json');
  const code = `import { createStore } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'app/store.mjs')).href)};
    const s = createStore(process.argv[1]); s.countPlacesRequest(); s.countPlacesRequest(); process.kill(process.pid, 'SIGKILL');`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, file], { encoding: 'utf8' });
  assert.notEqual(r.status, 0); // it really died abruptly
  assert.equal(createStore(file).placesUsage(), 2);
});

test('deleting store.json does not reset usage; a damaged usage file refuses to load', () => {
  const dir = tmp(); const file = path.join(dir, 'store.json');
  const a = createStore(file); a.countPlacesRequest(); a.upsert({ id: 'x', name: 'X' }); a.flush();
  writeFileSync(file, '{ not json');
  assert.throws(() => createStore(file), /Could not read the lead store/); // leads damaged: refuse, don't wipe
  writeFileSync(file, JSON.stringify({ schemaVersion: SCHEMA_VERSION, leads: {}, psi: {} }));
  assert.equal(createStore(file).placesUsage(), 1);
  writeFileSync(path.join(dir, 'usage.json'), '{ broken');
  assert.throws(() => createStore(file), /Could not read the usage counters/);
});

test('if the counter cannot be saved the request is not counted or sent (fail closed)', async (t) => {
  const dir = tmp(); const file = path.join(dir, 'store.json');
  const store = createStore(file); store.countPlacesRequest();
  mkdirSync(path.join(dir, 'usage.json.tmp')); // makes the atomic write fail
  assert.throws(() => store.countPlacesRequest(), /request was not sent/);
  assert.equal(store.placesUsage(), 1);
  const calls = mockPlaces(t, () => ok([]));
  const { base } = await boot(t, { store });
  const r = await J(base, 'POST', '/api/search', { country: 'USA', city: 'Austin', niche: 'dental' });
  const job = await finish(base, (await r.json()).jobId);
  assert.equal(calls.length, 0); // nothing reached Google
  assert.match(job.errors.join(' '), /usage counter|stopped early/i);
});

test('the counter is already on disk when each request is sent', async (t) => {
  const seen = [];
  const { base, dir } = await boot(t);
  mockPlaces(t, () => { seen.push(JSON.parse(readFileSync(path.join(dir, 'usage.json'), 'utf8')).months[month()]); return ok([]); });
  const job = await finish(base, (await (await J(base, 'POST', '/api/search', { country: 'USA', city: 'Austin', niche: 'dental' })).json()).jobId);
  assert.equal(job.stage, 'done');
  assert.deepEqual(seen, [1]); // counted (and saved) before the HTTP call
});

// ---------------- 2. partial results ----------------

test('a search that hits a usage limit part-way returns and saves what it found', async (t) => {
  const { base, store, dir } = await boot(t, { env: { PLACES_MONTHLY_CAP: '10' } });
  const calls = mockPlaces(t, (body, n) => {
    if (n === 1) { for (let i = 0; i < 9; i++) store.countPlacesRequest(); return ok([gp('a1', 'Alpha Plumbing'), gp('a2', 'Beta Plumbing')], 'TOKEN'); } // usage now at 10
    return ok([gp('late', 'Should Not Appear')]);
  });
  const r = await J(base, 'POST', '/api/search', { country: 'USA', city: 'Austin', niche: 'plumbing_hvac' });
  assert.equal(r.status, 202);
  const job = await finish(base, (await r.json()).jobId);
  assert.equal(job.stage, 'done', JSON.stringify(job));
  assert.equal(job.summary.partial, true, JSON.stringify({ job, calls: calls.length, used: store.placesUsage() })); assert.match(job.summary.stopReason, /Monthly Google Places request cap/);
  assert.match(job.errors.join(' '), /stopped early.*2 business/);
  assert.deepEqual(job.leadIds.sort(), ['a1', 'a2']);
  assert.equal(calls.length, 1); // no request was sent after the limit
  assert.equal(store.placesUsage(), 10); // never exceeded the cap
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(path.join(dir, 'store.json'), 'utf8')).leads).sort(), ['a1', 'a2']); // saved to disk
  assert.equal(createStore(path.join(dir, 'store.json')).all().length, 2);
});

test('a failure before any page succeeded is still an error, with no secret in it', async (t) => {
  const { base } = await boot(t);
  mockPlaces(t, () => new Response(JSON.stringify({ error: { message: 'API key TESTKEY-123456 is invalid' } }), { status: 403 }));
  const job = await finish(base, (await (await J(base, 'POST', '/api/search', { country: 'USA', city: 'Austin', niche: 'dental' })).json()).jobId);
  assert.equal(job.stage, 'error'); assert.match(job.errors[0], /Places API 403/);
  assert.doesNotMatch(JSON.stringify(job), /TESTKEY-123456/);
});

// ---------------- 3. schema version and migration ----------------

const V1_STORE = {
  leads: {
    old1: { id: 'old1', name: 'Old Plumbing', trades: ['plumbing', 'hvac'], rating: 4.7, reviewCount: 50, status: 'Emailed', saved: true, notes: 'called', outreachDate: '2026-12-01', nextFollowUp: '2026-12-10',
      analysis: { checked: true, checkedAt: '2026-12-01T10:00:00Z', checks: {} }, score: { total: 42, band: 'medium', categories: {} }, recommendations: [{ title: 'Add tap-to-call' }], customField: 'keep me' },
    old2: { id: 'old2', name: 'Old HVAC', trades: ['hvac'] },
  },
  psi: { 'old.com': { score: 55, at: '2026-12-01T10:00:00Z' } },
  usage: { [month()]: 7 }, usageDaily: { [day()]: 3 },
};

test('migration from the old (unversioned) store keeps everything and backs it up', () => {
  const dir = tmp(); const file = path.join(dir, 'store.json');
  const original = JSON.stringify(V1_STORE, null, 2);
  writeFileSync(file, original);
  const s = createStore(file);
  const l = s.get('old1');
  assert.deepEqual(l.associations, [{ niche: 'plumbing_hvac', category: 'plumbing' }, { niche: 'plumbing_hvac', category: 'hvac' }]);
  assert.deepEqual(l.history, []);
  assert.equal(l.status, 'Contacted'); assert.equal(l.legacyStatus, 'Emailed'); assert.equal(l.notes, 'called'); assert.equal(l.nextFollowUp, '2026-12-10');
  assert.equal(l.score.total, 42); assert.equal(l.analysis.checkedAt, '2026-12-01T10:00:00Z'); assert.equal(l.customField, 'keep me');
  assert.equal(s.get('old2').associations[0].category, 'hvac');
  // counters moved to usage.json, not lost
  assert.equal(s.placesUsage(), 7); assert.equal(s.placesUsageDay(), 3);
  // untouched backup of the original file
  assert.equal(readFileSync(`${file}.v1.bak`, 'utf8'), original);
  // rewritten at the current version, without the old usage keys
  const disk = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(disk.schemaVersion, SCHEMA_VERSION); assert.equal(disk.usage, undefined);
  // opening again does not migrate again or overwrite the backup
  writeFileSync(`${file}.v1.bak`, 'sentinel');
  const again = createStore(file);
  assert.equal(again.get('old1').score.total, 42); assert.equal(again.placesUsage(), 7);
  assert.equal(readFileSync(`${file}.v1.bak`, 'utf8'), 'sentinel');
});

test('migration refuses a newer schema and never touches the file', () => {
  const dir = tmp(); const file = path.join(dir, 'store.json');
  const text = JSON.stringify({ schemaVersion: 99, leads: { z: { id: 'z' } } });
  writeFileSync(file, text);
  assert.throws(() => createStore(file), /newer than this app understands/);
  assert.equal(readFileSync(file, 'utf8'), text);
  assert.deepEqual(readdirSync(dir), ['store.json']); // no backup, no usage file, nothing written
  assert.throws(() => migrateStore({ schemaVersion: 99 }), /newer/);
  const once = migrateStore(V1_STORE).data;
  assert.deepEqual(migrateStore(once).data, once); // idempotent
});

test('legacy usage never lowers an existing counter when merged', () => {
  const dir = tmp(); const file = path.join(dir, 'store.json');
  writeFileSync(path.join(dir, 'usage.json'), JSON.stringify({ schemaVersion: 1, months: { [month()]: 20 }, days: {} }));
  writeFileSync(file, JSON.stringify(V1_STORE)); // legacy says 7
  assert.equal(createStore(file).placesUsage(), 20);
});

// ---------------- 4. analysis and score history ----------------

test('reanalysis archives the previous score, analysis, recommendations and timestamps', () => {
  const dir = tmp(); const file = path.join(dir, 'store.json');
  const s = createStore(file);
  const mk = (at, total, rec) => ({ id: 'h1', name: 'H', website: 'http://h.test', rating: 4.8, reviewCount: 90, updatedAt: at,
    analysis: { checked: true, checkedAt: at, checks: { viewport: { status: total > 30 ? 'issue' : 'pass', evidence: `ev ${at}` } } },
    score: { total, band: 'x', categories: {} }, recommendations: [{ title: rec }], associations: [{ niche: 'plumbing_hvac', category: 'plumbing' }] });
  s.upsert(mk('2026-12-01T00:00:00Z', 30, 'first'));
  assert.equal(s.get('h1').history.length, 0);
  s.update('h1', { status: 'Contacted', notes: 'mine' });
  s.upsert(mk('2026-12-08T00:00:00Z', 50, 'second'));
  let l = s.get('h1');
  assert.equal(l.score.total, 50); assert.equal(l.recommendations[0].title, 'second'); // latest is visible
  assert.equal(l.history.length, 1);
  assert.equal(l.history[0].score.total, 30); assert.equal(l.history[0].recommendations[0].title, 'first');
  assert.equal(l.history[0].analysis.checks.viewport.evidence, 'ev 2026-12-01T00:00:00Z');
  assert.equal(l.history[0].analysisAt, '2026-12-01T00:00:00Z'); assert.equal(l.history[0].recordedAt, '2026-12-01T00:00:00Z'); assert.ok(l.history[0].supersededAt);
  assert.equal(l.history[0].inputs.rating, 4.8);
  assert.equal(l.status, 'Contacted'); assert.equal(l.notes, 'mine');
  s.upsert(mk('2026-12-08T00:00:00Z', 50, 'second')); // identical result: nothing new to archive
  assert.equal(s.get('h1').history.length, 1);
  s.upsert(mk('2026-12-15T00:00:00Z', 20, 'third'));
  l = s.get('h1');
  assert.deepEqual(l.history.map((h) => h.score.total), [30, 50]); // oldest first, original never lost
  assert.equal(l.score.total, 20);
  s.flush();
  assert.deepEqual(createStore(file).get('h1').history.map((h) => h.score.total), [30, 50]); // survives restart
});

test('a failed re-check does not erase the earlier good analysis', () => {
  const s = createStore(path.join(tmp(), 'store.json'));
  const good = { id: 'g', name: 'G', website: 'http://g.test', analysis: { checked: true, checkedAt: '2026-12-01T00:00:00Z', checks: {} }, score: { total: 40 }, recommendations: [] };
  s.upsert(good);
  s.upsert({ ...good, analysis: { checked: false, checkedAt: '2026-12-09T00:00:00Z', reason: 'HTTP 503', checks: {} }, score: { total: 10 } });
  assert.equal(s.get('g').analysis.checked, false);
  assert.equal(s.get('g').history[0].analysis.checked, true); assert.equal(s.get('g').history[0].score.total, 40);
});

test('re-running a search after the analysis expires keeps the first score in history (full job flow)', async (t) => {
  let n = 0;
  const analyzeFn = async () => { n++; return { checked: true, checkedAt: new Date(Date.UTC(2026, 11, n)).toISOString(), checks: { viewport: { status: n === 1 ? 'pass' : 'issue', evidence: `run ${n}` } }, emails: [] }; };
  const { base, store } = await boot(t, { overrides: { analyzeFn } });
  mockPlaces(t, () => ok([gp('w1', 'Web Plumbing', { websiteUri: 'https://webplumbing.example' })]));
  const go = async () => finish(base, (await (await J(base, 'POST', '/api/search', { country: 'USA', city: 'Austin', niche: 'plumbing_hvac', category: 'plumbing' })).json()).jobId);
  assert.equal((await go()).stage, 'done');
  const first = store.get('w1'); const firstScore = first.score.total;
  assert.equal(first.history.length, 0);
  first.analysis.checkedAt = '2020-01-01T00:00:00Z'; // make the cached analysis expire
  assert.equal((await go()).stage, 'done');
  const l = store.get('w1');
  assert.equal(n, 2); assert.equal(l.history.length, 1);
  assert.equal(l.history[0].score.total, firstScore); // the original score is still there
  assert.equal(l.history[0].analysis.checks.viewport.evidence, 'run 1');
  assert.equal(l.analysis.checks.viewport.evidence, 'run 2'); // latest visible
});

// ---------------- 5. duplicates across niches and searches ----------------

test('the same business in separate searches in different niches keeps every association', async (t) => {
  const { base, store } = await boot(t);
  mockPlaces(t, () => ok([gp('dup1', 'Shared Practice'), gp('solo', 'Solo Dental')]));
  const search = async (body) => finish(base, (await (await J(base, 'POST', '/api/search', { country: 'USA', city: 'Austin', ...body })).json()).jobId);
  await search({ niche: 'dental' });
  assert.deepEqual(store.get('dup1').associations, [{ niche: 'dental', category: 'dentist' }]);
  await J(base, 'PATCH', '/api/leads/dup1', { status: 'Contacted', notes: 'keep' });
  await search({ niche: 'real_estate' });
  await search({ niche: 'plumbing_hvac', category: 'hvac' });
  await search({ niche: 'dental' }); // repeat: no duplicate association
  const l = store.get('dup1');
  assert.deepEqual(l.associations.map((a) => `${a.niche}/${a.category}`).sort(), ['dental/dentist', 'plumbing_hvac/hvac', 'real_estate/real_estate_agent']);
  assert.equal(store.all().length, 2); // one record per business
  assert.equal(l.status, 'Contacted'); assert.equal(l.notes, 'keep');
  assert.deepEqual(l.trades, ['hvac']); // legacy field still derived
});

test('one search over all niches records every niche that found the business', async (t) => {
  const { base, store } = await boot(t);
  mockPlaces(t, () => ok([gp('everywhere', 'Everywhere Co')]));
  const job = await finish(base, (await (await J(base, 'POST', '/api/search', { country: 'USA', city: 'Austin', niche: 'all' })).json()).jobId);
  assert.equal(job.stage, 'done'); assert.equal(job.leadIds.length, 1);
  assert.equal(store.get('everywhere').associations.length, 4);
});

// ---------------- 6. secrets ----------------

test('secrets never appear in job errors, API output, saved files or server logs', async (t) => {
  const KEY = 'TESTKEY-123456', PSI = 'PSIKEY-abcdef';
  const logs = []; const origErr = console.error; console.error = (...a) => logs.push(a.join(' ')); t.after(() => { console.error = origErr; });
  const analyzeFn = async () => { throw new Error(`boom ${PSI} and ${KEY}`); };
  const { base, dir } = await boot(t, { env: { PSI_API_KEY: PSI }, overrides: { analyzeFn } });
  mockPlaces(t, () => ok([gp('k1', 'Key Test', { websiteUri: 'https://keytest.example' })]));
  const job = await finish(base, (await (await J(base, 'POST', '/api/search', { country: 'USA', city: 'Austin', niche: 'dental' })).json()).jobId);
  const all = [JSON.stringify(job), await (await fetch(base + '/api/config')).text(), await (await fetch(base + '/api/usage')).text(), await (await fetch(base + '/api/leads')).text(), logs.join('\n'),
    ...readdirSync(dir).map((f) => readFileSync(path.join(dir, f), 'utf8'))].join('\n');
  assert.ok(job.errors.some((e) => /boom/.test(e)), 'the analysis error is still reported');
  assert.doesNotMatch(all, /TESTKEY-123456|PSIKEY-abcdef/);
  assert.equal(redactSecrets(`x ${KEY} y`, { GOOGLE_PLACES_API_KEY: KEY }), 'x [GOOGLE_PLACES_API_KEY] y');
});

test('git ignores .env and data/, and no tracked file contains a Google-style API key', () => {
  const ignore = readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  assert.match(ignore, /^\.env$/m); assert.match(ignore, /^data\/$/m);
  let files;
  try { files = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean); } catch { return; } // git unavailable: skip
  assert.equal(files.some((f) => f === '.env' || f.startsWith('data/')), false);
  for (const f of files) {
    if (!existsSync(path.join(ROOT, f)) || /\.(png|jpg|ico)$/i.test(f)) continue;
    assert.doesNotMatch(readFileSync(path.join(ROOT, f), 'utf8'), /AIza[0-9A-Za-z_-]{35}/, `${f} looks like it contains a Google API key`);
  }
});
