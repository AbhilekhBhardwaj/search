// Discovery provider: Google Places API (New), Text Search. Official API only, no HTML scraping.
// Provider contract (so another source, e.g. OpenStreetMap, can be added in discovery/index.mjs):
//   id, label, keyEnv (env var holding its key, or null), pricing, maxRequestsPerQuery,
//   discover({ apiKey, country, city, queries:[{niche,category,text}], max, beforeRequest })
//     -> { places:[{id,name,address,mapsUrl,website,listedProfileUrl,phone,rating,reviewCount,googleCategory,
//                   businessStatus,associations:[{niche,category}]}], stats, stopped }
//     `stopped` is null, or { kind:'usage-limit'|'error', reason } when the whole search ended early; places found so far are still returned.
//     `queryErrors` lists searches (niche/category) that failed after retries while the others kept running: [{ niche, category, query, page, reason }].
//     A beforeRequest() that throws an error with code 'USAGE_LIMIT' stops the search this way.
//   beforeRequest() is called before EVERY billed HTTP attempt so the caller can enforce usage limits.
import { sleep } from '../../lead-screener.mjs';
import { COUNTRIES } from './countries.mjs';
import { NICHES } from '../niches.mjs';

const ENDPOINT = 'https://places.googleapis.com/v1/places:searchText';
const TIMEOUT_MS = 15_000;
const MAX_ATTEMPTS = 3;
const MAX_PAGES_PER_QUERY = 2; // 20 results per page; keeps the billed request count low

export const MIN_RATING = 4.3;
export const MIN_REVIEWS = 30;

// Checked against Google's published pricing on the date below. Google can change these: every number is
// overridable from .env (see usage.mjs), and the app never assumes the free tier is permanent.
export const PRICING = {
  sku: 'Places API Text Search Enterprise',
  freeRequestsPerMonth: 1000,
  usdPerRequestAfterFree: 0.035, // $35 per 1,000 for the first 100,000 requests
  checkedOn: '2026-12-06',
  source: 'https://developers.google.com/maps/billing-and-pricing/pricing',
};

// Fields in the Enterprise SKU (website, phone, rating, review count) drive the billing tier.
const FIELD_MASK = [
  'places.id', 'places.displayName', 'places.formattedAddress', 'places.googleMapsUri', 'places.websiteUri',
  'places.nationalPhoneNumber', 'places.rating', 'places.userRatingCount', 'places.primaryTypeDisplayName',
  'places.businessStatus', 'nextPageToken',
].join(',');

const SOCIAL_RE = /(^|\.)(facebook|instagram|yelp|linktr\.ee|linkedin|twitter|x|tiktok|youtube|nextdoor|trustpilot)\.[a-z.]+$/i;

export function isChain(name, nicheId = 'plumbing_hvac') { return !!NICHES[nicheId]?.chainPattern.test(name || ''); }

export function normalizePlace(p, nicheId = 'plumbing_hvac') {
  let website = p.websiteUri || null;
  let listedProfileUrl = null;
  if (website) {
    try {
      const h = new URL(website).hostname;
      if (SOCIAL_RE.test(h) || NICHES[nicheId]?.directoryPattern?.test(h)) { listedProfileUrl = website; website = null; }
    } catch { website = null; }
  }
  return {
    id: p.id,
    name: p.displayName?.text || '',
    address: p.formattedAddress || '',
    mapsUrl: p.googleMapsUri || null,
    website,
    listedProfileUrl,
    phone: p.nationalPhoneNumber || null,
    rating: typeof p.rating === 'number' ? p.rating : null,
    reviewCount: typeof p.userRatingCount === 'number' ? p.userRatingCount : 0,
    googleCategory: p.primaryTypeDisplayName?.text || null,
    businessStatus: p.businessStatus || null,
  };
}

const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return null; } };
const nameKey = (n) => n.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

async function searchPage(apiKey, body, beforeRequest, stats) {
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    beforeRequest(); // every attempt is counted, because a timed-out request may still have been billed
    stats.requests++;
    try {
      const res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey, 'x-goog-fieldmask': FIELD_MASK },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok) return json;
      const msg = `Places API ${res.status}: ${json?.error?.message || res.statusText}`.split(apiKey).join('[key]');
      if (res.status !== 429 && res.status < 500) throw Object.assign(new Error(msg), { fatal: true });
      lastErr = Object.assign(new Error(msg), { status: res.status });
    } catch (err) {
      if (err.fatal) throw err;
      lastErr = err.name === 'TimeoutError' ? new Error('Places API timed out') : err;
    }
    if (attempt < MAX_ATTEMPTS) await sleep(2 ** attempt * 800 + Math.random() * 500);
  }
  throw Object.assign(new Error(`Places request failed after ${MAX_ATTEMPTS} attempts (${lastErr?.message})`), { status: lastErr?.status });
}

export async function discover({ apiKey, country, queries, max = 15, beforeRequest = () => {} }) {
  const c = COUNTRIES[country];
  if (!c) throw new Error('Unsupported country');
  const stats = { requests: 0, raw: 0, chains: 0, duplicates: 0, notOperating: 0, belowThreshold: 0 };
  const perQuery = [];
  // One entry per distinct business (matched by place id, website host, or name+phone). The entry collects EVERY
  // niche/category that found it, so a business seen in several searches keeps all of its associations.
  const entries = new Map();

  // If a usage limit (or, after at least one good page, an API error) stops the search, everything found so far is
  // returned with `stopped` set instead of being thrown away. A failure before any page succeeded still throws.
  // A failure that is specific to one search (server error, timeout, network) is recorded in queryErrors and the remaining
  // searches still run. Failures that would hit every search stop the whole search: usage limits, 429 (quota/rate) and 4xx
  // errors such as an invalid key. Two searches in a row failing with no success in between also stops it (probable outage).
  let stopped = null;
  let okPages = 0;
  const queryErrors = [];
  let consecutiveFailures = 0;
  for (const query of queries) {
    const assoc = { niche: query.niche, category: query.category };
    const assocKey = `${assoc.niche}/${assoc.category}`;
    const qualified = [];
    let pageToken;
    let failedQuery = false;
    for (let page = 0; page < MAX_PAGES_PER_QUERY; page++) {
      let json;
      try {
        json = await searchPage(apiKey, {
          textQuery: query.text, regionCode: c.region, languageCode: 'en', pageSize: 20,
          ...(pageToken ? { pageToken } : {}),
        }, beforeRequest, stats);
        okPages++;
      } catch (err) {
        if (err.code === 'USAGE_LIMIT' || err.fatal || err.status === 429) {
          if (err.code !== 'USAGE_LIMIT' && okPages === 0) throw err;
          stopped = { kind: err.code === 'USAGE_LIMIT' ? 'usage-limit' : 'error', reason: err.message };
        } else {
          queryErrors.push({ niche: query.niche, category: query.category, query: query.text, page: page + 1, reason: err.message });
          failedQuery = true;
        }
        break;
      }
      for (const raw of json.places || []) {
        stats.raw++;
        const p = normalizePlace(raw, query.niche);
        if (!p.id || !p.name) continue;
        const h = p.website ? host(p.website) : null;
        const keys = [`id:${p.id}`, h && `host:${h}`, `name:${nameKey(p.name)}|${p.phone || ''}`].filter(Boolean);
        const known = keys.map((k) => entries.get(k)).find(Boolean);
        if (known) { known.assocs.set(assocKey, assoc); for (const k of keys) entries.set(k, known); stats.duplicates++; continue; }
        const entry = { assocs: new Map([[assocKey, assoc]]) };
        for (const k of keys) entries.set(k, entry);
        if (p.businessStatus && p.businessStatus !== 'OPERATIONAL') { stats.notOperating++; continue; }
        if (isChain(p.name, query.niche)) { stats.chains++; continue; }
        if (p.rating == null || p.rating < MIN_RATING || p.reviewCount < MIN_REVIEWS) { stats.belowThreshold++; continue; }
        qualified.push({ ...p, entry });
      }
      pageToken = json.nextPageToken;
      if (!pageToken || qualified.length >= max) break;
    }
    // Best-reviewed first within a query.
    qualified.sort((a, b) => b.rating - a.rating || b.reviewCount - a.reviewCount);
    perQuery.push(qualified);
    if (stopped) break;
    consecutiveFailures = failedQuery ? consecutiveFailures + 1 : 0;
    if (consecutiveFailures >= 2) { stopped = { kind: 'error', reason: `Two searches in a row failed, so the remaining searches were not run (${queryErrors[queryErrors.length - 1].reason})` }; break; }
  }
  if (okPages === 0 && queryErrors.length && (!stopped || stopped.kind === 'error')) throw new Error(queryErrors[0].reason);

  // Interleave queries so a multi-niche search doesn't return only the first one. The total never exceeds `max`.
  const selected = [];
  for (let i = 0; selected.length < max && perQuery.some((l) => i < l.length); i++) {
    for (const l of perQuery) if (i < l.length && selected.length < max) selected.push(l[i]);
  }
  // Associations are read last so duplicates found by later queries are included.
  const places = selected.map(({ entry, ...p }) => ({ ...p, associations: [...entry.assocs.values()] }));
  return { places, stats, stopped, queryErrors };
}

export const provider = {
  id: 'google-places',
  label: 'Google Places API (New)',
  keyEnv: 'GOOGLE_PLACES_API_KEY',
  pricing: PRICING,
  maxRequestsPerQuery: MAX_PAGES_PER_QUERY,
  discover,
};
