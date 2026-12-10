// Universal website checks: run for every site, whatever the niche. Each returns { status, evidence, ... } where status is
// pass | issue | inconclusive | info | unavailable, and evidence states what was actually observed.
import { CURRENT_YEAR, pageSpeed, describeError, RobotsBlocked } from '../../lead-screener.mjs';
import { stripTags, bare } from './helpers.mjs';

const CTA_RE = /\b(get (a |your )?(free )?(quote|estimate)|(request|schedule|book)( an?| your)?( free| online)?( quote| estimate| service| appointment| now| online)?|free (quote|estimate)|call (us|now|today)|contact us|emergency service)\b/i;
const NAV_TOGGLE_RE = /menu-toggle|hamburger|navbar-toggle|nav-toggle|mobile-menu|menu-button|menu-btn|burger|aria-label\s*=\s*["']?(open |toggle )?(main )?(menu|navigation)|aria-controls\s*=\s*["'][^"']*(menu|nav)/i;
const PHONE_RE = /(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}|\b0\d{3,4}[\s-]?\d{3}[\s-]?\d{3,4}\b|\+44[\s\d()-]{9,14}/;
const MAX_LINKS_CHECKED = 6;

const inconclusive = (evidence) => ({ status: 'inconclusive', evidence });

export const UNIVERSAL_CHECKS = [
  { id: 'jsRendered', label: 'Content readable without JavaScript', describe: 'Whether the served HTML contains enough text for content checks to be trusted.',
    run: (ctx) => ({ status: ctx.jsRendered ? 'info' : 'pass', evidence: ctx.jsRendered ? ctx.jsEvidence : null }) },

  { id: 'https', label: 'HTTPS', describe: 'The site ends up on an https:// address.',
    run: (ctx) => ctx.home.url.startsWith('https:')
      ? { status: 'pass', evidence: `Site loads over HTTPS (${ctx.home.url})` }
      : { status: 'issue', evidence: `Final URL is not HTTPS: ${ctx.home.url}` } },

  { id: 'viewport', label: 'Mobile viewport', describe: 'The homepage declares a mobile viewport.',
    run: (ctx) => ctx.a.hasViewport
      ? { status: 'pass', evidence: 'Homepage has a <meta name="viewport"> tag' }
      : { status: 'issue', evidence: 'No <meta name="viewport"> tag found in the homepage HTML' } },

  { id: 'speed', label: 'Mobile PageSpeed', describe: 'Google PageSpeed Insights mobile performance score (cached per domain for 7 days).', parallel: true,
    async run(ctx) {
      const { key, cache } = ctx.psi;
      const domain = bare(ctx.host);
      const hit = cache?.get(domain);
      if (hit) return { status: hit.score < 70 ? 'issue' : 'pass', value: hit.score, cached: true, at: hit.at, evidence: `PageSpeed Insights mobile performance ${hit.score}/100 (cached ${hit.at.slice(0, 10)})` };
      if (!key) return { status: 'unavailable', evidence: 'PSI_API_KEY not set, so mobile performance was not measured' };
      try {
        const score = await pageSpeed(ctx.home.url, key);
        const at = new Date().toISOString();
        cache?.set(domain, { score, at });
        return { status: score < 70 ? 'issue' : 'pass', value: score, cached: false, at, evidence: `PageSpeed Insights mobile performance ${score}/100` };
      } catch (err) {
        return { status: 'unavailable', evidence: `PageSpeed failed: ${describeError(err)}` };
      }
    } },

  { id: 'copyright', label: 'Copyright year', describe: 'The footer copyright year is current (within the last year).',
    run: (ctx) => ctx.a.copyrightYear == null ? { status: 'info', evidence: ctx.a.copyrightNotice ? 'A copyright notice was found but it states no year, so nothing could be assessed' : 'No copyright notice found' }
      : ctx.a.copyrightYear <= CURRENT_YEAR - 2 ? { status: 'issue', value: ctx.a.copyrightYear, evidence: `Footer copyright year is ${ctx.a.copyrightYear} (current year ${CURRENT_YEAR})` }
      : { status: 'pass', value: ctx.a.copyrightYear, evidence: `Footer copyright year is ${ctx.a.copyrightYear}` } },

  { id: 'contactVisibility', label: 'Contact visibility', describe: 'A phone number or tap-to-call link is visible in the page header area.',
    run(ctx) {
      if (ctx.jsRendered) return inconclusive(ctx.jsEvidence);
      const html = ctx.home.html;
      const headerHtml = html.match(/<header\b[\s\S]*?<\/header>/i)?.[0] || '';
      const bodyAt = Math.max(html.search(/<body/i), 0);
      const topRegion = headerHtml || html.slice(bodyAt, bodyAt + 8000);
      const telTop = /href\s*=\s*["']?\s*tel:/i.test(topRegion);
      const phoneTop = stripTags(topRegion).match(PHONE_RE)?.[0];
      return telTop || phoneTop ? { status: 'pass', evidence: `Phone ${phoneTop ? `"${phoneTop.trim()}"` : 'tap-to-call link'} appears in the page header area` }
        : { status: 'issue', evidence: 'No phone number or tel: link found in the header area of the homepage HTML' };
    } },

  { id: 'cta', label: 'Call-to-action above the fold', describe: 'A button or link with quote, booking or call wording near the top of the homepage.',
    run(ctx) {
      if (ctx.jsRendered) return inconclusive(ctx.jsEvidence);
      const html = ctx.home.html;
      const headerHtml = html.match(/<header\b[\s\S]*?<\/header>/i)?.[0] || '';
      const topLimit = Math.floor(html.length / 4);
      const hits = [];
      for (const m of html.matchAll(/<(a|button)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
        const label = stripTags(m[2]);
        if (label && label.length <= 60 && CTA_RE.test(label) && (m.index < topLimit || (headerHtml && headerHtml.includes(m[0])))) hits.push(label);
      }
      const buttons = (html.match(/<button\b/gi) || []).length;
      return hits.length ? { status: 'pass', value: hits[0], evidence: `Button/link "${hits[0]}" appears near the top of the homepage` }
        : { status: 'issue', evidence: `No button or link with quote/booking/call wording found in the header or top of the homepage (${ctx.home.links.length} links, ${buttons} buttons scanned)` };
    } },

  { id: 'builder', label: 'Site builder', describe: 'Which website builder the site appears to use (informational).',
    run: (ctx) => ({ status: 'info', value: ctx.a.builder ? ctx.a.builder.name + (ctx.a.wpTheme ? ` (${ctx.a.wpTheme})` : '') : null,
      evidence: ctx.a.builder ? `Detected from page markup/headers: ${ctx.a.builder.name}` : 'No known site builder detected' }) },

  { id: 'mobileNav', label: 'Mobile navigation markup', describe: 'Menu-toggle markup (informational: usability is not testable from HTML).',
    run: (ctx) => !ctx.a.hasViewport ? { status: 'info', evidence: 'No viewport tag, so the page will not adapt to phones' }
      : NAV_TOGGLE_RE.test(ctx.home.html) ? { status: 'info', evidence: 'Menu-toggle markup found (e.g. hamburger/aria-controls). Actual usability was not tested.' }
      : { status: 'info', evidence: 'No menu-toggle markup detected. Usability was not tested; check on a phone.' } },

  // Runs last so it can reuse pages the other checks already fetched. 404/410/5xx count as broken; 401/403/429 are access blocks.
  { id: 'brokenLinks', label: 'Broken internal links', describe: 'A sample of internal links respond without errors (not a full crawl).', last: true,
    async run(ctx) {
      const seen = new Set([ctx.home.url.split('#')[0]]);
      const targets = [];
      for (const l of ctx.internalLinks) {
        const u = new URL(l.url); u.hash = '';
        if (seen.has(u.href)) continue;
        seen.add(u.href); targets.push(u.href);
        if (targets.length >= MAX_LINKS_CHECKED) break;
      }
      const broken = [];
      let tested = 0;
      for (const t of targets) {
        const hit = ctx.cached(t);
        if (hit) { // already fetched by another check: reuse, no extra request
          if (hit.kind === 'blocked' || hit.kind === 'budget') continue;
          tested++;
          if (hit.status === 404 || hit.status === 410 || hit.status >= 500 || (!hit.ok && hit.kind === 'unreachable' && hit.status == null)) broken.push({ url: t, status: hit.status ?? hit.reason });
          continue;
        }
        try {
          const { res } = await ctx.crawler.get(t);
          await res.body?.cancel();
          tested++;
          if (res.status === 404 || res.status === 410 || res.status >= 500) broken.push({ url: t, status: res.status });
        } catch (err) {
          if (!(err instanceof RobotsBlocked)) { tested++; broken.push({ url: t, status: describeError(err) }); }
        }
      }
      return tested === 0 ? { status: 'info', evidence: 'No internal links available to test' }
        : broken.length ? { status: 'issue', value: broken, evidence: `${broken.length} of ${tested} sampled internal links failed: ${broken.map((b) => `${b.url} (${b.status})`).join(', ')}` }
        : { status: 'pass', evidence: `${tested} sampled internal links all responded without errors (not a full crawl)` };
    } },
];

// Scoring and advice live with the check definition, so scoring.mjs and recommend.mjs read the same source.
//   score.max      points awarded when the check reports an issue (0 points otherwise)
//   score.points   optional (result) => points, for graded checks
//   advice         used for the recommendation: issue (what was observed), why it matters, how to improve
// Universal website quality is scored here. cta and contactVisibility are detected for every site but SCORED as
// conversion checks inside each niche (app/niches.mjs `scoring.shared`), so their weight can differ per niche.
const UNIVERSAL_META = {
  viewport: { score: { max: 10 }, advice: { title: 'Make the site mobile-responsive',
    issue: 'The homepage does not declare a mobile viewport',
    why: 'Without a viewport tag, phones usually show a shrunken desktop page that visitors have to pinch and zoom.',
    improve: 'Add a viewport meta tag and a responsive layout so the page fits phone screens.' } },
  speed: { score: { max: 10, points: (r) => (r.value < 50 ? 10 : 5) }, advice: { title: 'Improve mobile load speed',
    issue: 'The PageSpeed Insights mobile performance score is below 70',
    why: 'Slow pages are harder to use on a mobile connection, and visitors can leave before the page finishes loading.',
    improve: 'Compress and resize images, defer non-essential scripts and review hosting and caching, then re-test with PageSpeed Insights.' } },
  https: { score: { max: 7 }, advice: { title: 'Serve the site over HTTPS',
    issue: 'The site does not end up on an HTTPS address',
    why: 'Browsers label non-HTTPS sites as "Not secure", which can put visitors off, and any form on the site sends data unencrypted.',
    improve: 'Install an SSL certificate (many hosts include one for free) and redirect every HTTP address to HTTPS.' } },
  brokenLinks: { score: { max: 4 }, advice: { title: 'Fix broken links',
    issue: 'Some sampled internal links return errors',
    why: 'Visitors who land on an error page lose trust and may leave instead of finding what they came for.',
    improve: 'Repair or redirect the failing links, then re-check the menu and footer links.' } },
  copyright: { score: { max: 4 }, advice: { title: 'Refresh outdated footer details',
    issue: 'The footer copyright year is two or more years old',
    why: 'An out-of-date year can make a site look unmaintained, even if the business is active.',
    improve: 'Update the copyright year (or remove it) and review the rest of the footer for stale details.' } },
  contactVisibility: { advice: { title: 'Show the phone number in the header',
    issue: 'No phone number or tap-to-call link was found in the header area of the homepage',
    why: 'Visitors who want to call should not have to hunt for the number.',
    improve: 'Put the phone number (and a call button on mobile) at the top of every page.' } },
  cta: { advice: { title: 'Add a clear call-to-action near the top',
    issue: 'No button or link with a quote, booking or call wording was found in the header or top of the homepage',
    why: 'A clear first action tells visitors what to do next.',
    improve: 'Add a prominent button in the header and hero area.' } },
};
// How strong the evidence behind a pass/issue usually is (a result can override it). Never affects points.
const DEFAULT_CONFIDENCE = { jsRendered: null, https: 'high', viewport: 'high', speed: 'high', copyright: 'high', contactVisibility: 'medium', cta: 'medium', brokenLinks: 'medium' };
for (const c of UNIVERSAL_CHECKS) {
  if (UNIVERSAL_META[c.id]) Object.assign(c, UNIVERSAL_META[c.id]);
  if (c.id in DEFAULT_CONFIDENCE) c.confidence = DEFAULT_CONFIDENCE[c.id]; // null = informational, no confidence
}

// Shown instead of website checks when a business has no website of its own (a fact stored on the lead).
export const WEBSITE_PRESENCE = {
  id: 'noWebsite', label: 'Website presence', score: { max: 35 },
  advice: { title: 'Create a dedicated website',
    issue: 'The business has no website of its own on its Google listing',
    why: 'Without its own site, a business depends on third-party pages and has nowhere to explain its services or capture enquiries.',
    improve: 'Publish a simple mobile-friendly site with services, service area, phone number and an enquiry form, then link it from the Google Business Profile.' },
};
