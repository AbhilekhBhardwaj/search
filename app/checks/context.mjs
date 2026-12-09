// Page-inspection context shared by every check on one site. Checks never fetch anything themselves: they ask the
// context, which respects robots.txt and the per-site delay (via the crawler), caches pages, and enforces a budget.
//
// The rule every check follows: a feature may be reported MISSING only if the pages that would show it were
// successfully read. If they could not be read (JavaScript-rendered, blocked, error, budget) the result is INCONCLUSIVE.
import { stripTags, extractLinks, bare } from './helpers.mjs';

const MAX_EXTRA_PAGES = 10;      // pages fetched on top of the homepage, shared by all checks of one site
const MAX_PAGE_BYTES = 1_500_000;
const FILE_RE = /\.(pdf|jpe?g|png|gif|webp|svg|zip|docx?|xlsx?|mp4|mp3)$/i;
const FRAMEWORK_RE = /id\s*=\s*["'](root|__next|app|__nuxt)["']|ng-app|data-reactroot|wix\.com|squarespace|_wixCIDX|webflow/i;

export function createContext({ page, crawler, RobotsBlocked, describeError, psi = {}, maxExtraPages: budget }) {
  const maxExtraPages = budget ?? MAX_EXTRA_PAGES;
  const host = new URL(page.finalUrl).hostname;
  const homeText = stripTags(page.html);
  const homeLinks = extractLinks(page.html, page.finalUrl);
  const home = { url: page.finalUrl, ok: true, status: 200, html: page.html, text: homeText, links: homeLinks, isHome: true };
  const pages = new Map();       // normalised URL -> page result (also failures)
  const attempts = [];           // every extra page we tried, for transparency

  const isInternal = (u) => /^https?:$/.test(u.protocol) && bare(u.hostname) === bare(host) && !FILE_RE.test(u.pathname);
  const key = (u) => { const x = new URL(u); x.hash = ''; return x.href; };
  const homeKey = key(page.finalUrl);
  const internalLinks = homeLinks.filter((l) => isInternal(l.url));
  const scripts = (page.html.match(/<script\b/gi) || []).length;

  const jsRendered = homeText.length < 300;
  const jsEvidence = `Only ${homeText.length} characters of visible text in the served HTML; content is likely rendered by JavaScript, so content checks are inconclusive.`;
  // Navigation that cannot be seen: almost no links in the served HTML on a page that looks script-driven.
  const navOpaque = internalLinks.length < 3 && (scripts >= 3 || FRAMEWORK_RE.test(page.html));
  const navEvidence = `Only ${internalLinks.length} internal link(s) in the served HTML on a script-driven page, so the site's navigation could not be read.`;

  const ctx = {
    host, home, jsRendered, jsEvidence, navOpaque, navEvidence, psi, crawler, isInternal, attempts, internalLinks,

    // Internal links whose URL path or visible text matches `re`, de-duplicated, homepage excluded.
    candidates(re, { limit = 8 } = {}) {
      const seen = new Set(), out = [];
      for (const l of internalLinks) {
        const k = key(l.url);
        if (k === homeKey || seen.has(k)) continue;
        let path = l.url.pathname; try { path = decodeURIComponent(path); } catch { /* keep raw path */ }
        if (re.test(`${path} ${l.text}`)) { seen.add(k); out.push(l); }
        if (out.length >= limit) break;
      }
      return out;
    },

    async fetchPage(href) {
      const k = key(href);
      if (k === homeKey) return home;
      if (pages.has(k)) return pages.get(k);
      let r;
      if (attempts.length >= maxExtraPages) {
        r = { ok: false, kind: 'budget', reason: `page budget (${maxExtraPages} extra pages per site) reached` };
        pages.set(k, { ...r, url: k }); // not recorded as an attempt: nothing was requested
        return pages.get(k);
      }
      try {
        const { res, url } = await crawler.get(k);
        if (res.status === 404 || res.status === 410) { await res.body?.cancel(); r = { ok: false, kind: 'gone', status: res.status, reason: `HTTP ${res.status}`, url }; }
        else if (!res.ok) { await res.body?.cancel(); r = { ok: false, kind: 'unreachable', status: res.status, reason: `HTTP ${res.status}`, url }; }
        else if (!(res.headers.get('content-type') || '').includes('html')) { await res.body?.cancel(); r = { ok: false, kind: 'non-html', status: res.status, reason: 'not an HTML page', url }; }
        else {
          const html = (await res.text()).slice(0, MAX_PAGE_BYTES);
          const text = stripTags(html);
          r = { ok: true, status: res.status, url, html, text, links: extractLinks(html, url), thin: text.length < 200 };
        }
      } catch (err) {
        const blocked = err instanceof RobotsBlocked;
        r = { ok: false, kind: blocked ? 'blocked' : 'unreachable', reason: blocked ? 'robots.txt disallows this page' : describeError(err), url: k };
      }
      pages.set(k, r);
      attempts.push({ url: r.url || k, ok: r.ok, kind: r.ok ? 'ok' : r.kind, status: r.status ?? null, reason: r.reason ?? null });
      return r;
    },

    // Reads up to `max` pages behind links matching `re` and returns what happened to each. `accept(page)` can require
    // content evidence; the loop stops at the first accepted page unless `all` is set.
    async inspect(re, { max = 2, accept, all = false } = {}) {
      const cands = ctx.candidates(re);
      const tried = [], good = [];
      for (const link of cands) {
        if (tried.length >= max) break;
        const p = await ctx.fetchPage(link.url.href);
        tried.push({ link, page: p });
        if (p.ok && (!accept || accept(p))) { good.push({ link, page: p }); if (!all) break; }
      }
      return { candidates: cands, tried, good };
    },

    cached: (href) => pages.get(key(href)) || null,

    // True when a fetched page is just the homepage again (e.g. /home, or a one-page site linking to its own sections).
    sameAsHome: (p) => !!p && (p.isHome || (p.text.length > 0 && p.text.slice(0, 600) === homeText.slice(0, 600))),

    okPages() { return [home, ...[...pages.values()].filter((p) => p.ok)]; },

    // null when it is safe to report a feature as missing; otherwise an inconclusive result explaining why not.
    // `tried` are the page attempts relevant to the check; `needsNav` is true for checks that depend on finding a link.
    cannotConclude(tried = [], { needsNav = true } = {}) {
      if (jsRendered) return { status: 'inconclusive', evidence: jsEvidence };
      if (needsNav && navOpaque) return { status: 'inconclusive', evidence: navEvidence };
      const bad = tried.filter((t) => !t.page.ok && t.page.kind !== 'gone');
      if (bad.length) return { status: 'inconclusive', evidence: `Could not read ${bad.map((t) => `${t.link.url.pathname} (${t.page.reason})`).join(', ')}, so its content could not be checked.` };
      const thin = tried.filter((t) => t.page.ok && t.page.thin);
      if (thin.length) return { status: 'inconclusive', evidence: `${thin.map((t) => t.link.url.pathname).join(', ')} returned almost no text in the served HTML; its content is likely rendered by JavaScript.` };
      return null;
    },
  };
  return ctx;
}
