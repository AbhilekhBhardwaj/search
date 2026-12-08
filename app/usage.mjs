// API usage and spend protection. Every limit is configurable from .env and defaults to the conservative side.
// Searches are blocked BEFORE they start if the worst case would exceed any limit, and every billed request is
// re-checked while a search runs. Paid usage never starts unless PLACES_MONTHLY_SPEND_LIMIT_USD is set above 0.
//
// Caveat shown to the user: only requests made by THIS app are counted. Anything else using the same Google Cloud
// project or billing account (other apps, other keys) also consumes Google's free allowance and is not visible here.

// Unset/blank/invalid -> fallback. 0 is a valid value (it blocks, or means "no paid usage").
const num = (v, fallback) => {
  if (v === undefined || v === null || String(v).trim() === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

export function readLimits(env, pricing) {
  return {
    monthlyRequestCap: num(env.PLACES_MONTHLY_CAP, 900),            // below the 1,000 free requests
    dailyRequestCap: num(env.PLACES_DAILY_CAP, 60),
    maxRequestsPerSearch: num(env.PLACES_MAX_REQUESTS_PER_SEARCH, 10),
    monthlySpendLimitUsd: num(env.PLACES_MONTHLY_SPEND_LIMIT_USD, 0), // 0 = never pay
    freeRequestsPerMonth: num(env.PLACES_FREE_REQUESTS_PER_MONTH, pricing.freeRequestsPerMonth),
    usdPerRequest: num(env.PLACES_USD_PER_REQUEST, pricing.usdPerRequestAfterFree),
  };
}

const usd = (n) => `$${n.toFixed(n < 1 ? 3 : 2)}`;
const round = (n) => Math.round(n * 10_000) / 10_000;

export function createUsage({ store, env, provider }) {
  const limits = readLimits(env, provider.pricing);

  // Cost of `requests` more billed requests when `used` have already been made this month.
  const paidCost = (used, requests) => {
    const paidAfter = Math.max(0, used + requests - limits.freeRequestsPerMonth);
    const paidBefore = Math.max(0, used - limits.freeRequestsPerMonth);
    return round((paidAfter - paidBefore) * limits.usdPerRequest);
  };

  // Returns { allowed, reason } for making `requests` more requests, given what this search has used so far.
  function check(requests, { searchUsed = 0 } = {}) {
    const month = store.placesUsage();
    const day = store.placesUsageDay();
    if (searchUsed + requests > limits.maxRequestsPerSearch) {
      return { allowed: false, reason: `This search would need up to ${searchUsed + requests} requests, above the per-search limit of ${limits.maxRequestsPerSearch} (PLACES_MAX_REQUESTS_PER_SEARCH). Pick one niche or category.` };
    }
    if (month + requests > limits.monthlyRequestCap) {
      return { allowed: false, reason: `Monthly Google Places request cap reached (${month} used of ${limits.monthlyRequestCap}; this search needs up to ${requests} more). Raise PLACES_MONTHLY_CAP only if you accept possible charges, and set PLACES_MONTHLY_SPEND_LIMIT_USD to allow any paid usage.` };
    }
    if (day + requests > limits.dailyRequestCap) {
      return { allowed: false, reason: `Daily Google Places request cap reached (${day} used of ${limits.dailyRequestCap} today; this search needs up to ${requests} more). Change PLACES_DAILY_CAP to adjust.` };
    }
    const projected = round(Math.max(0, month + requests - limits.freeRequestsPerMonth) * limits.usdPerRequest);
    if (projected > limits.monthlySpendLimitUsd + 1e-9) {
      return { allowed: false, reason: `This would pass the free tier (${limits.freeRequestsPerMonth} requests/month) and cost about ${usd(projected)} this month, above your spend limit of ${usd(limits.monthlySpendLimitUsd)} (PLACES_MONTHLY_SPEND_LIMIT_USD). Nothing was sent to Google.` };
    }
    return { allowed: true, reason: null };
  }

  // Worst case: every query needs all of its pages. Retries after errors can add requests; they are counted and
  // re-checked as they happen, so a search stops mid-way instead of exceeding a limit.
  function estimate(queryCount) {
    const maxRequests = queryCount * provider.maxRequestsPerQuery;
    const month = store.placesUsage();
    const verdict = check(maxRequests);
    return {
      queries: queryCount,
      maxRequests,
      listPriceUsd: round(maxRequests * limits.usdPerRequest),         // what these requests are worth at list price
      chargedUsd: paidCost(month, maxRequests),                        // what would actually be billed beyond the free tier
      coveredByFreeTier: paidCost(month, maxRequests) === 0,
      allowed: verdict.allowed,
      reason: verdict.reason,
    };
  }

  // Display-only warnings (the limits themselves are enforced in check()). 80% warns, 100% means searches are blocked.
  function warnings(month, day) {
    const out = [];
    const add = (scope, used, cap, envName) => {
      if (!(cap > 0)) { if (cap === 0) out.push({ level: 'limit', scope, used, cap, message: `The ${scope} request cap is 0 (${envName}), so searches are blocked.` }); return; }
      const pct = used / cap;
      if (pct >= 1) out.push({ level: 'limit', scope, used, cap, message: `${scope[0].toUpperCase()}${scope.slice(1)} request cap reached (${used} of ${cap}). New searches are blocked.` });
      else if (pct >= 0.8) out.push({ level: 'warning', scope, used, cap, message: `${Math.round(pct * 100)}% of the ${scope} request cap used (${used} of ${cap}).` });
    };
    add('monthly', month, limits.monthlyRequestCap, 'PLACES_MONTHLY_CAP');
    add('daily', day, limits.dailyRequestCap, 'PLACES_DAILY_CAP');
    return out;
  }

  function snapshot() {
    const month = store.placesUsage();
    return {
      warnings: warnings(month, store.placesUsageDay()),
      provider: { id: provider.id, label: provider.label, pricing: provider.pricing },
      limits,
      usage: {
        month, day: store.placesUsageDay(),
        monthlyRemaining: Math.max(0, limits.monthlyRequestCap - month),
        dailyRemaining: Math.max(0, limits.dailyRequestCap - store.placesUsageDay()),
        freeTierRemaining: Math.max(0, limits.freeRequestsPerMonth - month),
        spendToDateUsd: paidCost(0, month),
      },
      note: 'Only requests made by this app are counted. Other apps using the same Google Cloud project or billing account also use the free allowance. Pricing was checked on ' + provider.pricing.checkedOn + ' and can change.',
    };
  }

  return { limits, check, estimate, snapshot };
}
