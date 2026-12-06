// In-process background jobs: discovery, then website analysis with limited concurrency, with progress and errors.
import { randomUUID } from 'node:crypto';
import { discover, TRADES } from './places.mjs';
import { analyzeSite } from './analysis.mjs';
import { scoreLead } from './scoring.mjs';
import { recommend } from './recommend.mjs';
import { ANALYSIS_TTL_MS } from './store.mjs';

const ANALYSIS_CONCURRENCY = 3;

export function createJobs({ store, env, discoverFn = discover, analyzeFn = analyzeSite }) {
  const jobs = new Map();
  const monthlyCap = Number(env.PLACES_MONTHLY_CAP) || 900; // default stays under the 1,000 free Enterprise-SKU calls

  const active = () => [...jobs.values()].find((j) => j.stage === 'discovering' || j.stage === 'analysing');

  function start({ country, city, category }) {
    if (!env.GOOGLE_PLACES_API_KEY) throw Object.assign(new Error('GOOGLE_PLACES_API_KEY is not set on the server.'), { status: 400 });
    if (active()) throw Object.assign(new Error('A search is already running. Wait for it to finish.'), { status: 429 });
    const job = { id: randomUUID(), stage: 'discovering', done: 0, total: 0, errors: [], leadIds: [], summary: null, params: { country, city, category }, startedAt: Date.now() };
    jobs.set(job.id, job);
    if (jobs.size > 20) jobs.delete(jobs.keys().next().value);
    run(job).catch((err) => { job.stage = 'error'; job.errors.push(err.message); });
    return job;
  }

  async function run(job) {
    const { country, city, category } = job.params;
    const trades = category === 'both' ? ['plumbing', 'hvac'] : [category];
    const { places, stats } = await discoverFn({
      apiKey: env.GOOGLE_PLACES_API_KEY, country, city, trades, max: 15,
      beforeRequest() {
        if (store.placesUsage() >= monthlyCap) throw new Error(`Monthly Google Places request cap reached (${monthlyCap}). Raise PLACES_MONTHLY_CAP only if you accept possible charges.`);
        store.countPlacesRequest();
      },
    });
    job.stage = 'analysing';
    job.total = places.length;
    job.stats = stats;

    let next = 0;
    async function worker() {
      while (next < places.length) {
        const p = places[next++];
        try {
          const prev = store.get(p.id);
          let analysis = null;
          if (p.website) {
            const fresh = prev?.analysis && prev.website === p.website && Date.now() - Date.parse(prev.analysis.checkedAt) < ANALYSIS_TTL_MS;
            analysis = fresh ? prev.analysis : await analyzeFn(p.website, { psiKey: env.PSI_API_KEY, psiCache: store.psiCache });
            if (!analysis.checked) job.errors.push(`${p.name}: ${analysis.reason}`);
          }
          const lead = { ...p, trades: [...new Set([...(prev?.trades || []), p.trade])], country, city, analysis };
          delete lead.trade;
          lead.score = scoreLead(lead);
          lead.recommendations = recommend(lead);
          lead.updatedAt = new Date().toISOString();
          store.upsert(lead);
          job.leadIds.push(p.id);
        } catch (err) {
          job.errors.push(`${p.name}: ${err.message}`);
        }
        job.done++;
      }
    }
    await Promise.all(Array.from({ length: Math.min(ANALYSIS_CONCURRENCY, places.length) }, worker));
    store.flush();
    job.summary = { found: job.leadIds.length, requestsUsed: stats.requests, ...stats, trades: trades.map((t) => TRADES[t].label) };
    job.stage = 'done';
  }

  return { start, get: (id) => jobs.get(id) || null };
}
