// Lead Finder: local internal web app. Node built-ins only. Binds to localhost; API keys never leave the server.
import http from 'node:http';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadEnv } from './env.mjs';
import { createStore, STATUSES } from './store.mjs';
import { createJobs } from './jobs.mjs';
import { COUNTRIES } from './places.mjs';
import { leadsToCsv } from './export.mjs';
import { pushToCrm, crmConfigured } from './crm.mjs';
import { HIGH_THRESHOLD } from './scoring.mjs';

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
const SEARCH_LIMIT = { max: 10, windowMs: 3600_000 }; // searches per hour

export function createServer({ env = process.env, store = createStore(), jobsOverrides = {} } = {}) {
  const jobs = createJobs({ store, env, ...jobsOverrides });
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
  const view = (l) => l;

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

    if (req.method === 'GET' && url.pathname === '/api/config') {
      return send(res, 200, {
        hasPlacesKey: !!env.GOOGLE_PLACES_API_KEY, hasPsiKey: !!env.PSI_API_KEY, crmConfigured: crmConfigured(env),
        placesUsedThisMonth: store.placesUsage(), placesMonthlyCap: Number(env.PLACES_MONTHLY_CAP) || 900,
        statuses: STATUSES, countries: Object.keys(COUNTRIES), highThreshold: HIGH_THRESHOLD,
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/search') {
      const body = await readJson(req);
      const city = String(body.city || '').trim();
      if (!COUNTRIES[body.country]) return fail(res, 400, 'Country must be USA or UK');
      if (!['plumbing', 'hvac', 'both'].includes(body.category)) return fail(res, 400, 'Category must be plumbing, hvac or both');
      if (city.length < 2 || city.length > 80 || !/^[\p{L}\p{M}\s.'’,-]+$/u.test(city)) return fail(res, 400, 'Enter a valid city name');
      const now = Date.now();
      while (searchTimes.length && now - searchTimes[0] > SEARCH_LIMIT.windowMs) searchTimes.shift();
      if (searchTimes.length >= SEARCH_LIMIT.max) return fail(res, 429, `Search limit reached (${SEARCH_LIMIT.max} per hour)`);
      const job = jobs.start({ country: body.country, city, category: body.category });
      searchTimes.push(now);
      return send(res, 202, { jobId: job.id });
    }

    let m;
    if (req.method === 'GET' && (m = url.pathname.match(/^\/api\/jobs\/([\w-]+)$/))) {
      const job = jobs.get(m[1]);
      if (!job) return fail(res, 404, 'Unknown job');
      return send(res, 200, { id: job.id, stage: job.stage, done: job.done, total: job.total, errors: job.errors, summary: job.summary, leadIds: job.leadIds, params: job.params });
    }

    if (req.method === 'GET' && url.pathname === '/api/leads') {
      const ids = url.searchParams.get('ids');
      let list = store.all();
      if (ids) { const set = new Set(ids.split(',')); list = list.filter((l) => set.has(l.id)); }
      else if (url.searchParams.get('saved') === '1') list = list.filter((l) => l.saved);
      return send(res, 200, list.map(view));
    }

    if (req.method === 'GET' && url.pathname === '/api/export.csv') {
      const ids = url.searchParams.get('ids');
      let list = store.all();
      if (ids) { const set = new Set(ids.split(',')); list = list.filter((l) => set.has(l.id)); }
      else if (url.searchParams.get('saved') === '1') list = list.filter((l) => l.saved);
      list.sort((a, b) => (b.score?.total ?? 0) - (a.score?.total ?? 0));
      return send(res, 200, leadsToCsv(list), 'text/csv; charset=utf-8', { 'content-disposition': 'attachment; filename="leads.csv"' });
    }

    if ((m = url.pathname.match(/^\/api\/leads\/([^/]+)(\/crm)?$/))) {
      const id = decodeURIComponent(m[1]);
      if (req.method === 'PATCH' && !m[2]) {
        const lead = store.update(id, await readJson(req));
        return lead ? send(res, 200, view(lead)) : fail(res, 404, 'Unknown lead');
      }
      if (req.method === 'POST' && m[2]) {
        const lead = store.get(id);
        if (!lead) return fail(res, 404, 'Unknown lead');
        const out = await pushToCrm(lead, env);
        store.setCrmId(id, out.id);
        store.update(id, { saved: true });
        return send(res, 200, out);
      }
    }
    return fail(res, 404, 'Not found');
  }

  return http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      const status = err.status || (err.message === 'Unknown status' || /^Dates must/.test(err.message) ? 400 : 500);
      if (status === 500) console.error(String(err.stack || err).split(env.GOOGLE_PLACES_API_KEY || '\0').join('[key]'));
      if (!res.headersSent) fail(res, status, status === 500 ? 'Internal error' : err.message);
    });
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  loadEnv();
  const port = Number(process.env.PORT) || 3210;
  createServer().listen(port, '127.0.0.1', () => {
    console.log(`Lead Finder running at http://localhost:${port}`);
    if (!process.env.GOOGLE_PLACES_API_KEY) console.warn('GOOGLE_PLACES_API_KEY is not set: discovery is disabled until you add it to .env');
    if (!process.env.PSI_API_KEY) console.warn('PSI_API_KEY is not set: mobile speed will show as unavailable');
  });
}
