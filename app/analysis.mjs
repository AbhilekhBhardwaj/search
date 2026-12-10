// Website analysis orchestrator. Reuses the lead-screener crawler (robots.txt, per-site delay, redirects), homepage
// fetch, email extraction and PageSpeed. The checks themselves live in app/checks/:
//   universal.mjs        run for every site
//   <niche>.mjs          run when the lead belongs to that niche (listed in the registry, app/niches.mjs)
// Every check records what was observed; nothing is assumed. Statuses: pass | issue | inconclusive | info | unavailable.
import {
  createCrawler, fetchHomepage, analyzeHtml, findEmails, RobotsBlocked, describeError,
} from '../lead-screener.mjs';
import { NICHES, DEFAULT_NICHE } from './niches.mjs';
import { createContext } from './checks/context.mjs';
import { UNIVERSAL_CHECKS } from './checks/universal.mjs';

// Bump when check logic or result shape changes so older stored analyses are re-run instead of reused.
export const CHECKS_VERSION = 3; // 3: homepage HTTP errors are never analysed; checks carry a confidence level

// Until the scoring phase, scoring.mjs still reads these two plumbing/HVAC results from `checks`.
const LEGACY_MIRROR = { plumbing_hvac: ['telLink', 'quoteForm'] };

// Confidence (high | medium | low) says how strong the evidence behind a pass/issue is. It never changes the score:
// points depend only on status + evidence (app/scoring.mjs). Inconclusive, unavailable and info results carry none.
async function runCheck(check, ctx) {
  try {
    const r = await check.run(ctx);
    const rated = r.status === 'pass' || r.status === 'issue';
    // Only a real pass/issue carries a confidence. A check (or result) can say `confidence: null` to opt out, e.g. an informational pass.
    const own = 'confidence' in r ? r.confidence : check.confidence;
    return { label: check.label, ...r, confidence: rated ? (own === undefined ? 'medium' : own) : null };
  } catch (err) { // a bug or odd page in one check must not lose the others
    return { label: check.label, status: 'inconclusive', evidence: `Check failed to run: ${describeError(err)}`, confidence: null };
  }
}

// Why a homepage could not be analysed. Every non-OK response is final: the error page is never read as the site.
export function describeRefusal(err) {
  if (err instanceof RobotsBlocked) return { blocked: true, reason: 'robots.txt disallows automated access, so the site was not checked' };
  if (err.notAnalysable) return { blocked: false, unanalysable: err.kind, reason: err.message };
  const s = err.httpStatus;
  if (s === 401 || s === 403 || s === 429) return { blocked: true, httpStatus: s, reason: `HTTP ${s}: the site refuses automated requests, so it was not analysed and nothing was assumed` };
  if (s === 404 || s === 410) return { blocked: false, httpStatus: s, reason: `HTTP ${s}: the homepage was not found, so the site was not analysed` };
  if (s >= 500) return { blocked: false, httpStatus: s, reason: `HTTP ${s}: the server returned an error, so the site was not analysed` };
  if (s) return { blocked: false, httpStatus: s, reason: `HTTP ${s}: the homepage did not load normally, so the site was not analysed` };
  return { blocked: false, reason: err.message };
}

// crawlDelayMs / maxExtraPages exist for tests against local fixtures; the app uses the polite defaults.
export async function analyzeSite(rawUrl, { psiKey, psiCache, niches = [DEFAULT_NICHE], crawlDelayMs, maxExtraPages } = {}) {
  const nicheIds = [...new Set(niches)].filter((id) => NICHES[id]);
  const result = {
    checkedAt: new Date().toISOString(), checksVersion: CHECKS_VERSION, checked: false, url: rawUrl, niches: nicheIds,
    notes: [], checks: {}, nicheChecks: {}, pagesInspected: [], emails: [], emailStatus: 'unavailable',
  };
  const crawler = createCrawler(crawlDelayMs === undefined ? undefined : { delayMs: crawlDelayMs });

  let page;
  try {
    page = await fetchHomepage(rawUrl, crawler);
  } catch (err) {
    Object.assign(result, describeRefusal(err));
    return result;
  }
  result.checked = true;
  result.finalUrl = page.finalUrl;

  const ctx = createContext({ page, crawler, RobotsBlocked, describeError, psi: { key: psiKey, cache: psiCache }, maxExtraPages });
  ctx.a = analyzeHtml(page.html, page.headerDump);

  // PageSpeed runs alongside the crawl (it is a call to Google, not to the site).
  const speed = UNIVERSAL_CHECKS.find((c) => c.id === 'speed');
  const speedTask = runCheck(speed, ctx);

  // Universal checks first (except speed, which is running, and broken-links, which reuses pages fetched below).
  for (const check of UNIVERSAL_CHECKS) {
    if (check.parallel || check.last) continue;
    result.checks[check.id] = await runCheck(check, ctx);
  }

  // Niche checks, one niche at a time, in registry order. They share one page budget through the context.
  for (const id of nicheIds) {
    result.nicheChecks[id] = {};
    for (const check of NICHES[id].checks) result.nicheChecks[id][check.id] = await runCheck(check, ctx);
    for (const key of LEGACY_MIRROR[id] || []) if (result.nicheChecks[id][key]) result.checks[key] = result.nicheChecks[id][key];
  }

  const [spd, { emails, notes }] = await Promise.all([speedTask, findEmails(page, crawler)]);
  result.checks.speed = spd;
  result.notes.push(...notes);
  result.emails = emails.map((e) => ({
    email: e.email, type: e.type, sourceUrl: e.source.replace(/ \(footer\)$/, ''),
    sourceNote: e.source.endsWith('(footer)') ? 'homepage footer' : null, status: 'found',
  }));
  result.emailStatus = result.emails.length ? 'found' : 'unavailable';

  for (const check of UNIVERSAL_CHECKS.filter((c) => c.last)) result.checks[check.id] = await runCheck(check, ctx);

  result.pagesInspected = ctx.attempts; // every extra page read (or attempted), for transparency
  return result;
}
