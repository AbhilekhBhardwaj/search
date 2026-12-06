// In-process background jobs: discovery, then website analysis with limited concurrency, with progress and errors.
import { randomUUID } from 'node:crypto';
import { getProvider, COUNTRIES } from './discovery/index.mjs';
import { resolveSelection, buildQueries, labelFor } from './niches.mjs';
import { createUsage } from './usage.mjs';
import { analyzeSite } from './analysis.mjs';
import { scoreLead } from './scoring.mjs';
import { recommend } from './recommend.mjs';
import { ANALYSIS_TTL_MS } from './store.mjs';

const ANALYSIS_CONCURRENCY = 3;
export const MAX_PROSPECTS = 15; // hard limit per search, shared across niches

export function createJobs({ store, env, provider = getProvider(env.DISCOVERY_PROVIDER), usage = createUsage({ store, env, provider }), discoverFn = provider.discover, analyzeFn = analyzeSite }) {
  const jobs = new Map();

  const active = () => [...jobs.values()].find((j) => j.stage === 'discovering' || j.stage === 'analysing');

  function start({ country, city, niche, category }) {
    if (!env[provider.keyEnv]) throw Object.assign(new Error(`${provider.keyEnv} is not set on the server.`), { status: 400 });
    if (active()) throw Object.assign(new Error('A search is already running. Wait for it to finish.'), { status: 429 });
    const job = { id: randomUUID(), stage: 'discovering', done: 0, total: 0, errors: [], leadIds: [], summary: null, params: { country, city, niche, category }, startedAt: Date.now() };
    jobs.set(job.id, job);
    if (jobs.size > 20) jobs.delete(jobs.keys().next().value);
    run(job).catch((err) => { job.stage = 'error'; job.errors.push(err.message); });
    return job;
  }

  async function run(job) {
    const { country, city, niche, category } = job.params;
    const selection = resolveSelection(niche, category);
    const queries = buildQueries(selection, city, COUNTRIES[country].label);
    let searchRequests = 0;
    const { places, stats } = await discoverFn({
      apiKey: env[provider.keyEnv], country, city, queries, max: MAX_PROSPECTS,
      beforeRequest() {
        const v = usage.check(1, { searchUsed: searchRequests });
        if (!v.allowed) throw new Error(v.reason);
        store.countPlacesRequest();
        searchRequests++;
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
          // Keep every niche/category that ever found this business; never drop earlier associations.
          const assoc = new Map();
          const legacy = (prev?.trades || []).map((category) => ({ niche: 'plumbing_hvac', category }));
          for (const a of [...(prev?.associations || legacy), ...(p.associations || [])]) assoc.set(`${a.niche}/${a.category}`, { niche: a.niche, category: a.category });
          const associations = [...assoc.values()];
          const lead = { ...p, associations, trades: [...new Set(associations.filter((a) => a.niche === 'plumbing_hvac').map((a) => a.category))], country, city, analysis };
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
    job.summary = { found: job.leadIds.length, requestsUsed: stats.requests, ...stats, trades: selection.map(labelFor), searched: selection.map(labelFor) };
    job.stage = 'done';
  }

  return { start, get: (id) => jobs.get(id) || null };
}
