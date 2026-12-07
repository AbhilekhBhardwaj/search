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
export const CHECKS_VERSION = 2;

// Until the scoring phase, scoring.mjs still reads these two plumbing/HVAC results from `checks`.
const LEGACY_MIRROR = { plumbing_hvac: ['telLink', 'quoteForm'] };

async function runCheck(check, ctx) {
  try {
    const r = await check.run(ctx);
    return { label: check.label, ...r };
  } catch (err) { // a bug or odd page in one check must not lose the others
    return { label: check.label, status: 'inconclusive', evidence: `Check failed to run: ${describeError(err)}` };
  }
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
    const blocked = err instanceof RobotsBlocked;
    result.reason = blocked ? 'robots.txt disallows automated access, so the site was not checked'
      : /HTTP (401|403|429|503)/.test(err.message) ? `${err.message}; the site may block automated requests` : err.message;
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
