// Business discovery through the official Google Places API (New), Text Search. No HTML scraping.
import { sleep } from '../lead-screener.mjs';

const ENDPOINT = 'https://places.googleapis.com/v1/places:searchText';
const TIMEOUT_MS = 15_000;
const MAX_ATTEMPTS = 3;
const MAX_PAGES_PER_TRADE = 2; // 20 results per page; keeps the billed request count low

export const COUNTRIES = { USA: { region: 'US', label: 'United States' }, UK: { region: 'GB', label: 'United Kingdom' } };
export const TRADES = {
  plumbing: { label: 'Plumbing', query: (city, country) => `plumber in ${city}, ${country}` },
  hvac: { label: 'HVAC', query: (city, country) => `HVAC heating and air conditioning contractor in ${city}, ${country}` },
};
export const MIN_RATING = 4.3;
export const MIN_REVIEWS = 30;

// Fields in the Enterprise SKU (website, phone, rating, review count) drive the billing tier.
const FIELD_MASK = [
  'places.id', 'places.displayName', 'places.formattedAddress', 'places.googleMapsUri', 'places.websiteUri',
  'places.nationalPhoneNumber', 'places.rating', 'places.userRatingCount', 'places.primaryTypeDisplayName',
  'places.businessStatus', 'nextPageToken',
].join(',');

// Obvious national franchises and retailers (not equipment makers: their dealers are independent).
// Name-based only, so this is a best-effort filter, not a guarantee.
const CHAIN_RE = /\b(roto[- ]?rooter|mr\.? rooter|rescue rooter|benjamin franklin plumbing|ben franklin plumbing|one hour (heating|air)|aire serv|service experts|mr\.? handyman|mr\.? electric|home ?serve|dyno[- ]?rod|pimlico plumbers|british gas|screwfix|wickes|home depot|lowes?|sears home|american residential services|horizon services|ferguson|plumb center|hughes supply)\b/i;
const SOCIAL_RE = /(^|\.)(facebook|instagram|yelp|linktr\.ee|linkedin|twitter|x|tiktok|youtube|nextdoor|angi|angieslist|homeadvisor|thumbtack|yell|checkatrade|trustpilot|bark|mybuilder|ratedpeople)\.[a-z.]+$/i;

export function isChain(name) { return CHAIN_RE.test(name || ''); }

export function normalizePlace(p, trade) {
  let website = p.websiteUri || null;
  let listedProfileUrl = null;
  if (website) {
    try {
      if (SOCIAL_RE.test(new URL(website).hostname)) { listedProfileUrl = website; website = null; }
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
    trade,
  };
}

const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return null; } };
const nameKey = (n) => n.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

async function searchPage(apiKey, body) {
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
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
      lastErr = new Error(msg);
    } catch (err) {
      if (err.fatal) throw err;
      lastErr = err.name === 'TimeoutError' ? new Error('Places API timed out') : err;
    }
    if (attempt < MAX_ATTEMPTS) await sleep(2 ** attempt * 800 + Math.random() * 500);
  }
  throw new Error(`Places request failed after ${MAX_ATTEMPTS} attempts (${lastErr?.message})`);
}

// beforeRequest() is called before every billed request so the caller can enforce a monthly cap.
export async function discover({ apiKey, country, city, trades, max = 15, beforeRequest = () => {} }) {
  const c = COUNTRIES[country];
  if (!c) throw new Error('Unsupported country');
  const stats = { requests: 0, raw: 0, chains: 0, duplicates: 0, notOperating: 0, belowThreshold: 0 };
  const perTrade = [];
  const seenIds = new Set(), seenHosts = new Set(), seenNames = new Set();

  for (const trade of trades) {
    const qualified = [];
    let pageToken;
    for (let page = 0; page < MAX_PAGES_PER_TRADE; page++) {
      beforeRequest();
      stats.requests++;
      const json = await searchPage(apiKey, {
        textQuery: TRADES[trade].query(city, c.label), regionCode: c.region, languageCode: 'en', pageSize: 20,
        ...(pageToken ? { pageToken } : {}),
      });
      for (const raw of json.places || []) {
        stats.raw++;
        const p = normalizePlace(raw, trade);
        if (!p.id || !p.name) continue;
        const h = p.website ? host(p.website) : null;
        const nk = nameKey(p.name) + '|' + (p.phone || '');
        if (seenIds.has(p.id) || (h && seenHosts.has(h)) || seenNames.has(nk)) { stats.duplicates++; continue; }
        seenIds.add(p.id); if (h) seenHosts.add(h); seenNames.add(nk);
        if (p.businessStatus && p.businessStatus !== 'OPERATIONAL') { stats.notOperating++; continue; }
        if (isChain(p.name)) { stats.chains++; continue; }
        if (p.rating == null || p.rating < MIN_RATING || p.reviewCount < MIN_REVIEWS) { stats.belowThreshold++; continue; }
        qualified.push(p);
      }
      pageToken = json.nextPageToken;
      if (!pageToken || qualified.length >= max) break;
    }
    // Best-reviewed first within a trade.
    qualified.sort((a, b) => b.rating - a.rating || b.reviewCount - a.reviewCount);
    perTrade.push(qualified);
  }

  // Interleave trades so "Both" doesn't return only one trade.
  const selected = [];
  for (let i = 0; selected.length < max && perTrade.some((l) => i < l.length); i++) {
    for (const l of perTrade) if (i < l.length && selected.length < max) selected.push(l[i]);
  }
  return { places: selected, stats };
}
