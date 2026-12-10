// In-process background jobs: discovery, then website analysis with limited concurrency, with progress and errors.
import { randomUUID } from 'node:crypto';
import { getProvider, COUNTRIES } from './discovery/index.mjs';
import { resolveSelection, buildQueries, labelFor } from './niches.mjs';
import { createUsage } from './usage.mjs';
import { redactSecrets } from './env.mjs';
import { analyzeSite, CHECKS_VERSION } from './analysis.mjs';
import { scoreLead } from './scoring.mjs';
import { recommend } from './recommend.mjs';
import { ANALYSIS_TTL_MS, mergeAssociations } from './store.mjs';

const ANALYSIS_CONCURRENCY = 3;
export const MAX_PROSPECTS = 15; // hard limit per search, shared across niches

export function createJobs({ store, env, provider = getProvider(env.DISCOVERY_PROVIDER), usage = createUsage({ store, env, provider }), discoverFn = provider.discover, analyzeFn = analyzeSite }) {
  const jobs = new Map();

  const active = () => [...jobs.values()].find((j) => j.stage === 'discovering' || j.stage === 'analysing');

  function start({ country, city, niche, category, limit = MAX_PROSPECTS }) {
    if (!env[provider.keyEnv]) throw Object.assign(new Error(`${provider.keyEnv} is not set on the server.`), { status: 400 });
    if (active()) throw Object.assign(new Error('A search is already running. Wait for it to finish.'), { status: 429 });
    const job = { id: randomUUID(), stage: 'discovering', done: 0, total: 0, errors: [], leadIds: [], summary: null, params: { country, city, niche, category, limit }, startedAt: Date.now() };
    jobs.set(job.id, job);
    if (jobs.size > 20) jobs.delete(jobs.keys().next().value);
    run(job).catch((err) => { job.stage = 'error'; job.errors.push(redactSecrets(err.message, env)); try { store.flush(); } catch { /* reported by the store */ } });
    return job;
  }

  async function run(job) {
    const { country, city, niche, category, limit } = job.params;
    const selection = resolveSelection(niche, category);
    const queries = buildQueries(selection, city, COUNTRIES[country].label);
    let searchRequests = 0;
    const { places, stats, stopped = null, queryErrors = [] } = await discoverFn({
      apiKey: env[provider.keyEnv], country, city, queries, max: Math.min(limit, MAX_PROSPECTS),
      beforeRequest() {
        const v = usage.check(1, { searchUsed: searchRequests });
        if (!v.allowed) throw Object.assign(new Error(v.reason), { code: 'USAGE_LIMIT' });
        // Saved to disk before the request is sent. If it cannot be saved, the request is not sent.
        try { store.countPlacesRequest(); } catch (err) { throw Object.assign(err, { code: 'USAGE_LIMIT' }); }
        searchRequests++;
      },
    });
    // A search (niche/category) that failed while the others kept running: say which one, and that the rest was kept.
    const failedSearches = queryErrors.map((q) => ({ search: labelFor(q), page: q.page, reason: redactSecrets(q.reason, env) }));
    for (const f of failedSearches) job.errors.push(`${f.search}: search failed on page ${f.page} (${f.reason}). Results from the other searches were kept.`);
    if (stopped) job.errors.push(redactSecrets(`Search stopped early: ${stopped.reason} Showing the ${places.length} business(es) found so far.`, env));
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
            // Run the checks of every niche this business belongs to (earlier associations plus this search's).
            const legacy = (prev?.trades || []).map((category) => ({ niche: 'plumbing_hvac', category }));
            const niches = [...new Set([...(prev?.associations || legacy), ...(p.associations || [])].map((x) => x.niche))];
            const covers = (an) => an.checksVersion === CHECKS_VERSION && niches.every((n) => an.niches?.includes(n));
            const fresh = prev?.analysis && prev.website === p.website && covers(prev.analysis) && Date.now() - Date.parse(prev.analysis.checkedAt) < ANALYSIS_TTL_MS;
            analysis = fresh ? prev.analysis : await analyzeFn(p.website, { psiKey: env.PSI_API_KEY, psiCache: store.psiCache, niches });
            if (!analysis.checked) job.errors.push(redactSecrets(`${p.name}: ${analysis.reason}`, env));
          }
          // The store unions this search's associations with any earlier ones and archives the previous analysis.
          // Score under the lead's FIRST niche, so the score does not change depending on which search ran last.
          const lead = { ...p, associations: mergeAssociations(prev?.associations, p.associations), country, city, analysis };
          lead.score = scoreLead(lead);
          lead.recommendations = recommend(lead, lead.score);
          lead.updatedAt = new Date().toISOString();
          store.upsert(lead);
          job.leadIds.push(p.id);
        } catch (err) {
          job.errors.push(redactSecrets(`${p.name}: ${err.message}`, env));
        }
        job.done++;
      }
    }
    await Promise.all(Array.from({ length: Math.min(ANALYSIS_CONCURRENCY, places.length) }, worker));
    store.flush();
    job.summary = { found: job.leadIds.length, partial: !!stopped || failedSearches.length > 0, failedSearches, stopReason: stopped ? redactSecrets(stopped.reason, env) : null, requestsUsed: stats.requests, ...stats, trades: selection.map(labelFor), searched: selection.map(labelFor) };
    job.stage = 'done';
  }

  return { start, get: (id) => jobs.get(id) || null };
}
