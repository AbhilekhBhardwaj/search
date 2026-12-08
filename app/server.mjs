// Lead Finder: local internal web app. Node built-ins only. Binds to localhost; API keys never leave the server.
import http from 'node:http';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadEnv, redactSecrets } from './env.mjs';
import { createStore, STATUSES } from './store.mjs';
import { createJobs, MAX_PROSPECTS } from './jobs.mjs';
import { COUNTRIES, getProvider } from './discovery/index.mjs';
import { listNiches, resolveSelection, ALL_NICHES, DEFAULT_NICHE } from './niches.mjs';
import { createUsage } from './usage.mjs';
import { leadsToCsv } from './export.mjs';
import { parseLeadQuery, selectLeads, leadView, SORTS } from './leads-query.mjs';
import { historyOf, snapshotAt } from './history.mjs';
import { HIGH_THRESHOLD } from './scoring.mjs';

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
const MODULE_PATH = /^\/js\/[\w-]+\.js$/; // front-end modules in public/js/ (no dots or slashes beyond this shape, so no path tricks)
const SEARCH_LIMIT = { max: 10, windowMs: 3600_000 }; // searches per hour

export function createServer({ env = process.env, store = createStore(), jobsOverrides = {} } = {}) {
  const provider = getProvider(env.DISCOVERY_PROVIDER);
  const usage = createUsage({ store, env, provider });
  const jobs = createJobs({ store, env, provider, usage, ...jobsOverrides });

  // Validates a search request and resolves it to concrete niche/category searches. Throws 400 on bad input.
  function parseSearch(body) {
    const city = String(body.city || '').trim();
    if (!COUNTRIES[body.country]) throw Object.assign(new Error('Country must be USA or UK'), { status: 400 });
    if (city.length < 2 || city.length > 80 || !/^[\p{L}\p{M}\s.'’,-]+$/u.test(city)) throw Object.assign(new Error('Enter a valid city name'), { status: 400 });
    const niche = body.niche || DEFAULT_NICHE; // older clients send only a category
    const category = body.category || 'all';
    const selection = resolveSelection(niche, category);
    const limit = body.limit === undefined ? MAX_PROSPECTS : Number(body.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PROSPECTS) throw Object.assign(new Error(`Prospect limit must be a whole number from 1 to ${MAX_PROSPECTS}`), { status: 400 });
    return { country: body.country, city, niche, category, limit, selection };
  }
  const searchTimes = [];

  const send = (res, status, body, type = 'application/json', extra = {}) => {
    res.writeHead(status, {
      'content-type': type, 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'",
      ...extra,
    });
    res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  };
  const fail = (res, status, message) => send(res, status, { error: message });
  const readJson = (req) => new Promise((resolve, reject) => {
    let size = 0, raw = '';
    req.on('data', (c) => { size += c.length; if (size > 20_000) { reject(Object.assign(new Error('Body too large'), { status: 413 })); req.destroy(); } else raw += c; });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); } });
  });

  // Public view of a lead (everything is already server-computed; no secrets are stored on leads).
  const view = (l) => leadView(l);

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    // DNS-rebinding guard: only answer for localhost host names.
    if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.host || '')) return fail(res, 403, 'Forbidden host');
    if (req.method !== 'GET') {
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.headers.host) return fail(res, 403, 'Cross-origin request blocked');
      if (!String(req.headers['content-type'] || '').startsWith('application/json') && req.method !== 'DELETE') return fail(res, 415, 'Use application/json');
    }

    if (req.method === 'GET' && STATIC[url.pathname]) {
      const [file, type] = STATIC[url.pathname];
      return send(res, 200, await readFile(fileURLToPath(new URL(`../public/${file}`, import.meta.url))), type);
    }

    if (req.method === 'GET' && MODULE_PATH.test(url.pathname)) {
      let file;
      try { file = await readFile(fileURLToPath(new URL(`../public${url.pathname}`, import.meta.url))); } catch { return fail(res, 404, 'Not found'); }
      return send(res, 200, file, 'text/javascript; charset=utf-8');
    }

    if (req.method === 'GET' && url.pathname === '/api/config') {
      return send(res, 200, {
        niches: listNiches(), allNichesId: ALL_NICHES, usage: usage.snapshot(), maxProspects: 15,
        hasPlacesKey: !!env[provider.keyEnv], hasPsiKey: !!env.PSI_API_KEY,
        placesUsedThisMonth: store.placesUsage(), placesMonthlyCap: usage.limits.monthlyRequestCap,
        statuses: STATUSES, sorts: SORTS, countries: Object.keys(COUNTRIES), highThreshold: HIGH_THRESHOLD,
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/usage') return send(res, 200, usage.snapshot());

    // Cost/usage preview. Makes no billed request.
    if (req.method === 'POST' && url.pathname === '/api/search/estimate') {
      const s = parseSearch(await readJson(req));
      return send(res, 200, { ...usage.estimate(s.selection.length), searches: s.selection });
    }

    if (req.method === 'POST' && url.pathname === '/api/search') {
      const s = parseSearch(await readJson(req));
      const est = usage.estimate(s.selection.length);
      if (!est.allowed) return send(res, 429, { error: est.reason, estimate: est });
      const now = Date.now();
      while (searchTimes.length && now - searchTimes[0] > SEARCH_LIMIT.windowMs) searchTimes.shift();
      if (searchTimes.length >= SEARCH_LIMIT.max) return fail(res, 429, `Search limit reached (${SEARCH_LIMIT.max} per hour)`);
      const job = jobs.start({ country: s.country, city: s.city, niche: s.niche, category: s.category, limit: s.limit });
      searchTimes.push(now);
      return send(res, 202, { jobId: job.id, estimate: est });
    }

    let m;
    if (req.method === 'GET' && (m = url.pathname.match(/^\/api\/jobs\/([\w-]+)$/))) {
      const job = jobs.get(m[1]);
      if (!job) return fail(res, 404, 'Unknown job');
      return send(res, 200, { id: job.id, stage: job.stage, done: job.done, total: job.total, errors: job.errors, summary: job.summary, leadIds: job.leadIds, params: job.params });
    }

    // The list and the CSV export share parseLeadQuery/selectLeads, so a filtered view and its export always match.
    if (req.method === 'GET' && url.pathname === '/api/leads') {
      return send(res, 200, selectLeads(store.all(), parseLeadQuery(url.searchParams)).map(view));
    }

    if (req.method === 'GET' && url.pathname === '/api/export.csv') {
      return send(res, 200, leadsToCsv(selectLeads(store.all(), parseLeadQuery(url.searchParams))), 'text/csv; charset=utf-8', { 'content-disposition': 'attachment; filename="leads.csv"' });
    }

    // Read-only analysis history: no route can change it.
    if (req.method === 'GET' && (m = url.pathname.match(/^\/api\/leads\/([^/]+)\/history(?:\/(\d+))?$/))) {
      const id = decodeURIComponent(m[1]);
      const lead = store.get(id);
      if (!lead) return fail(res, 404, 'Unknown lead');
      if (m[2] === undefined) return send(res, 200, historyOf(lead, store.history(id)));
      const snap = snapshotAt(lead, store.history(id), Number(m[2]));
      return snap ? send(res, 200, snap) : fail(res, 404, 'Unknown analysis');
    }

    if (req.method === 'PATCH' && (m = url.pathname.match(/^\/api\/leads\/([^/]+)$/))) {
      const lead = store.update(decodeURIComponent(m[1]), await readJson(req));
      return lead ? send(res, 200, view(lead)) : fail(res, 404, 'Unknown lead');
    }
    return fail(res, 404, 'Not found');
  }

  return http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      const status = err.status || (err.message === 'Unknown status' || /^Dates must/.test(err.message) ? 400 : 500);
      if (status === 500) console.error(redactSecrets(String(err.stack || err), env));
      if (!res.headersSent) fail(res, status, status === 500 ? 'Internal error' : err.message);
    });
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  loadEnv();
  const port = Number(process.env.PORT) || 3210;
  const store = createStore();
  // Save pending lead changes if the process is stopped normally. (Usage counters are already on disk at all times.)
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { try { store.flush(); } finally { process.exit(0); } });
  createServer({ store }).listen(port, '127.0.0.1', () => {
    console.log(`Lead Finder running at http://localhost:${port}`);
    if (!process.env.GOOGLE_PLACES_API_KEY) console.warn('GOOGLE_PLACES_API_KEY is not set: discovery is disabled until you add it to .env');
    if (!process.env.PSI_API_KEY) console.warn('PSI_API_KEY is not set: mobile speed will show as unavailable');
  });
}
