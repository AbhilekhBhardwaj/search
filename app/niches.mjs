// Central niche registry. To add a niche, add one entry here (and its checks in a later phase); discovery,
// validation, the UI selector and the CSV all read from this file, so nothing else needs to know niche names.
//
// Each category carries a provider-neutral search phrase. A future OpenStreetMap provider can add its own
// tag mapping (e.g. `osm: { craft: 'plumber' }`) to the same category without touching the other layers.

import { plumbingHvacChecks } from './checks/plumbing-hvac.mjs';
import { dentalChecks } from './checks/dental.mjs';
import { realEstateChecks } from './checks/real-estate.mjs';

const q = (what) => (city, country) => `${what} in ${city}, ${country}`;

export const NICHES = {
  plumbing_hvac: {
    id: 'plumbing_hvac',
    label: 'Plumbing & HVAC',
    categories: {
      plumbing: { label: 'Plumbing', query: q('plumber') },
      hvac: { label: 'HVAC', query: q('HVAC heating and air conditioning contractor') },
    },
    // Obvious national franchises and retailers (not equipment makers: their dealers are independent).
    // Name-based only, so this is a best-effort filter, not a guarantee.
    chainPattern: /\b(roto[- ]?rooter|mr\.? rooter|rescue rooter|benjamin franklin plumbing|ben franklin plumbing|one hour (heating|air)|aire serv|service experts|mr\.? handyman|mr\.? electric|home ?serve|dyno[- ]?rod|pimlico plumbers|british gas|screwfix|wickes|home depot|lowes?|sears home|american residential services|horizon services|ferguson|plumb center|hughes supply)\b/i,
    // Directory/marketplace hosts that are listed instead of a business's own site.
    directoryPattern: /(^|\.)(angi|angieslist|homeadvisor|thumbtack|yell|checkatrade|bark|mybuilder|ratedpeople)\.[a-z.]+$/i,
    checks: plumbingHvacChecks, // website checks specific to this niche (universal checks live in checks/universal.mjs)
    // Conversion scoring (max 35). Niche checks carry their own points; these shared checks are detected for every site
    // but weighted per niche. Checks that share an overlap group describe one problem and count once (the largest).
    scoring: { max: 35, shared: {
      contactVisibility: { max: 4, overlap: 'phone' },
      cta: { max: 5, overlap: 'primary', improve: 'Add a prominent button in the header and hero area, such as "Get a free quote" or "Call now".' },
    } },
  },
  dental: {
    id: 'dental',
    label: 'Dental',
    categories: {
      dentist: { label: 'Dental practices', query: q('dentist') },
    },
    // Large corporate groups only. Name-based, best effort.
    chainPattern: /\b(aspen dental|western dental|heartland dental|clearchoice|smile ?direct ?club|bupa dental|mydentist)\b/i,
    directoryPattern: /(^|\.)(healthgrades|zocdoc|webmd|yellowpages|nhs|doctify|toothpick)\.[a-z.]+$/i,
    checks: dentalChecks,
    scoring: { max: 35, shared: {
      contactVisibility: { max: 4 },
      cta: { max: 4, overlap: 'primary', improve: 'Add a prominent button in the header and hero area, such as "Book an appointment" or "Request a visit".' },
    } },
  },
  real_estate: {
    id: 'real_estate',
    label: 'Real Estate',
    categories: {
      real_estate_agent: { label: 'Real estate agencies', query: q('real estate agency') },
    },
    // Portals and corporate brokerages only. Franchise offices (RE/MAX, Keller Williams...) are often
    // independently owned, so they are deliberately NOT filtered out.
    chainPattern: /\b(zillow|redfin|opendoor|rightmove|zoopla|onthemarket|foxtons|savills|knight frank)\b/i,
    directoryPattern: /(^|\.)(zillow|redfin|realtor|trulia|rightmove|zoopla|onthemarket|homes|movoto)\.[a-z.]+$/i,
    checks: realEstateChecks,
    scoring: { max: 35, shared: {
      contactVisibility: { max: 4 },
      cta: { max: 4, overlap: 'primary', improve: 'Add a prominent button in the header and hero area, such as "Request a valuation" or "View listings".' },
    } },
  },
};

export const ALL_NICHES = 'all';
export const ALL_CATEGORIES = 'all';
export const DEFAULT_NICHE = 'plumbing_hvac'; // used when a request names no niche (older clients)

export const getNiche = (id) => NICHES[id] || null;

export function listNiches() {
  return Object.values(NICHES).map((n) => ({
    id: n.id, label: n.label,
    categories: Object.entries(n.categories).map(([id, c]) => ({ id, label: c.label })),
  }));
}

const bad = (message) => Object.assign(new Error(message), { status: 400 });

// Turns a niche/category choice into the exact list of {niche, category} searches to run.
// niche 'all' searches every category of every niche. category 'all' (or legacy 'both') searches every category of the niche.
export function resolveSelection(nicheId = DEFAULT_NICHE, categoryId = ALL_CATEGORIES) {
  if (nicheId === ALL_NICHES) {
    return Object.values(NICHES).flatMap((n) => Object.keys(n.categories).map((category) => ({ niche: n.id, category })));
  }
  const niche = NICHES[nicheId];
  if (!niche) throw bad(`Unknown niche. Choose one of: ${[...Object.keys(NICHES), ALL_NICHES].join(', ')}`);
  if (categoryId === ALL_CATEGORIES || categoryId === 'both') return Object.keys(niche.categories).map((category) => ({ niche: niche.id, category }));
  if (!niche.categories[categoryId]) throw bad(`Unknown category for ${niche.label}. Choose one of: ${[...Object.keys(niche.categories), ALL_CATEGORIES].join(', ')}`);
  return [{ niche: niche.id, category: categoryId }];
}

export function buildQueries(selection, city, countryLabel) {
  return selection.map(({ niche, category }) => ({ niche, category, text: NICHES[niche].categories[category].query(city, countryLabel) }));
}

export function isChain(name, nicheId = DEFAULT_NICHE) {
  return !!NICHES[nicheId]?.chainPattern.test(name || '');
}

export function labelFor({ niche, category }) {
  const n = NICHES[niche];
  return n ? `${n.label} › ${n.categories[category]?.label || category}` : `${niche} › ${category}`;
}

// Legacy flat list of plumbing/HVAC categories, kept only for the current UI and CSV until the UI phase.
export function legacyTrades(associations) {
  return [...new Set((associations || []).filter((a) => a.niche === 'plumbing_hvac').map((a) => a.category))];
}
