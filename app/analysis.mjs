// Website analysis. Reuses the existing lead-screener crawler (robots.txt, delays, redirects), homepage checks,
// email extraction and PageSpeed. Every check records what was observed; nothing is assumed.
import {
  createCrawler, fetchHomepage, analyzeHtml, findEmails, pageSpeed, RobotsBlocked, describeError, CURRENT_YEAR,
} from '../lead-screener.mjs';

const MAX_LINKS_CHECKED = 6;
const CTA_RE = /\b(get (a |your )?(free )?(quote|estimate)|(request|schedule|book)( an?| your)?( free| online)?( quote| estimate| service| appointment| now| online)?|free (quote|estimate)|call (us|now|today)|contact us|emergency service)\b/i;
const FORM_WIDGET_RE = /housecallpro|servicetitan|jotform|typeform|hubspot|calendly|formspree|wufoo|gravityforms|forminator|cognito|formstack|zohoforms|leadconnector|gohighlevel/i;
const NAV_TOGGLE_RE = /menu-toggle|hamburger|navbar-toggle|nav-toggle|mobile-menu|menu-button|menu-btn|burger|aria-label\s*=\s*["']?(open |toggle )?(main )?(menu|navigation)|aria-controls\s*=\s*["'][^"']*(menu|nav)/i;
const PHONE_RE = /(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}|\b0\d{3,4}[\s-]?\d{3}[\s-]?\d{3,4}\b|\+44[\s\d()-]{9,14}/;

const stripTags = (html) =>
  html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style|template|svg|noscript)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim();

function extractLinks(html, baseUrl) {
  const out = [];
  for (const m of html.matchAll(/<a\b[^>]*?\bhref\s*=\s*["']?([^"'\s>]+)["']?[^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = m[1];
    if (/^(mailto:|tel:|javascript:|#|sms:)/i.test(href)) continue;
    try { out.push({ url: new URL(href, baseUrl), text: stripTags(m[2]).slice(0, 80) }); } catch { /* bad href */ }
  }
  return out;
}

const bare = (h) => h.toLowerCase().replace(/^www\./, '');

function hasFormIn(html) {
  const forms = [...html.matchAll(/<form\b[\s\S]*?<\/form>/gi)].map((m) => m[0]);
  for (const f of forms) {
    if (/type\s*=\s*["']?search|role\s*=\s*["']?search/i.test(f) && !/<textarea/i.test(f)) continue; // site search box
    const fields = (f.match(/<(input|textarea|select)\b(?![^>]*type\s*=\s*["']?(hidden|submit|button|search))/gi) || []).length;
    if (fields >= 2) return { found: true, detail: `form with ${fields} input fields` };
  }
  const widget = html.match(FORM_WIDGET_RE)?.[0];
  if (widget) return { found: true, detail: `embedded form/booking widget (${widget})` };
  return { found: false };
}

export async function analyzeSite(rawUrl, { psiKey, psiCache } = {}) {
  const result = { checkedAt: new Date().toISOString(), checked: false, url: rawUrl, notes: [], checks: {}, emails: [], emailStatus: 'unavailable' };
  const crawler = createCrawler();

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
  const host = new URL(page.finalUrl).hostname;
  const a = analyzeHtml(page.html, page.headerDump);
  const text = stripTags(page.html);
  const checks = result.checks;

  // JavaScript-rendered pages: server HTML is nearly empty, so HTML-based "missing feature" checks can't be trusted.
  const jsRendered = text.length < 300;
  checks.jsRendered = { status: jsRendered ? 'info' : 'pass', evidence: jsRendered ? `Only ${text.length} characters of visible text in the served HTML; content is likely rendered by JavaScript, so content checks are inconclusive.` : null };
  const inconclusive = (evidence) => ({ status: 'inconclusive', evidence });

  checks.https = page.finalUrl.startsWith('https:')
    ? { status: 'pass', evidence: `Site loads over HTTPS (${page.finalUrl})` }
    : { status: 'issue', evidence: `Final URL is not HTTPS: ${page.finalUrl}` };
  checks.viewport = a.hasViewport
    ? { status: 'pass', evidence: 'Homepage has a <meta name="viewport"> tag' }
    : { status: 'issue', evidence: 'No <meta name="viewport"> tag found in the homepage HTML' };
  checks.telLink = jsRendered ? inconclusive(checks.jsRendered.evidence)
    : a.hasTel ? { status: 'pass', evidence: 'Homepage contains a tel: link' } : { status: 'issue', evidence: 'No tel: (tap-to-call) link found in the homepage HTML' };
  checks.builder = { status: 'info', value: a.builder ? a.builder.name + (a.wpTheme ? ` (${a.wpTheme})` : '') : null,
    evidence: a.builder ? `Detected from page markup/headers: ${a.builder.name}` : 'No known site builder detected' };
  checks.copyright = a.copyrightYear == null ? { status: 'info', evidence: 'No copyright year found' }
    : a.copyrightYear <= CURRENT_YEAR - 2 ? { status: 'issue', value: a.copyrightYear, evidence: `Footer copyright year is ${a.copyrightYear} (current year ${CURRENT_YEAR})` }
    : { status: 'pass', value: a.copyrightYear, evidence: `Footer copyright year is ${a.copyrightYear}` };

  // CTA: wording found in a link/button inside <header> or the first quarter of the markup.
  const links = extractLinks(page.html, page.finalUrl);
  const buttonCount = (page.html.match(/<button\b/gi) || []).length;
  const headerHtml = page.html.match(/<header\b[\s\S]*?<\/header>/i)?.[0] || '';
  const topLimit = Math.floor(page.html.length / 4);
  const ctaHits = [];
  for (const m of page.html.matchAll(/<(a|button)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    const label = stripTags(m[2]);
    if (label && label.length <= 60 && CTA_RE.test(label) && (m.index < topLimit || (headerHtml && headerHtml.includes(m[0])))) ctaHits.push(label);
  }
  checks.cta = jsRendered ? inconclusive(checks.jsRendered.evidence)
    : ctaHits.length ? { status: 'pass', value: ctaHits[0], evidence: `Button/link "${ctaHits[0]}" appears near the top of the homepage` }
    : { status: 'issue', evidence: `No button or link with quote/booking/call wording found in the header or top of the homepage (${links.length} links, ${buttonCount} buttons scanned)` };

  // Quote form: homepage, else one likely internal page (quote/contact/estimate).
  let form = hasFormIn(page.html), formUrl = page.finalUrl;
  if (!form.found && !jsRendered) {
    const cand = links.find((l) => bare(l.url.hostname) === bare(host) && /quote|estimate|contact|request|book|schedule/i.test(l.url.pathname + ' ' + l.text));
    if (cand) {
      try {
        const { res, url } = await crawler.get(cand.url.href);
        formUrl = url;
        if (res.ok && (res.headers.get('content-type') || '').includes('html')) {
          const f = hasFormIn(await res.text());
          if (f.found) form = f;
        } else await res.body?.cancel();
      } catch (err) { if (err instanceof RobotsBlocked) result.notes.push('Form page skipped (robots.txt)'); }
    }
  }
  checks.quoteForm = jsRendered ? inconclusive(checks.jsRendered.evidence)
    : form.found ? { status: 'pass', evidence: `${form.detail} on ${formUrl}` }
    : { status: 'issue', evidence: `No quote/contact form found on the homepage or the likely contact page (${formUrl})` };

  // Mobile navigation: markup only. Usability can't be tested from HTML, so this is informational.
  checks.mobileNav = !a.hasViewport ? { status: 'info', evidence: 'No viewport tag, so the page will not adapt to phones' }
    : NAV_TOGGLE_RE.test(page.html) ? { status: 'info', evidence: 'Menu-toggle markup found (e.g. hamburger/aria-controls). Actual usability was not tested.' }
    : { status: 'info', evidence: 'No menu-toggle markup detected. Usability was not tested; check on a phone.' };

  // Contact visibility: phone number in <header> or at the very top of the body.
  const bodyAt = Math.max(page.html.search(/<body/i), 0);
  const topRegion = headerHtml || page.html.slice(bodyAt, bodyAt + 8000);
  const telTop = /href\s*=\s*["']?\s*tel:/i.test(topRegion);
  const phoneTop = stripTags(topRegion).match(PHONE_RE)?.[0];
  checks.contactVisibility = jsRendered ? inconclusive(checks.jsRendered.evidence)
    : telTop || phoneTop ? { status: 'pass', evidence: `Phone ${phoneTop ? `"${phoneTop.trim()}"` : 'tap-to-call link'} appears in the page header area` }
    : { status: 'issue', evidence: 'No phone number or tel: link found in the header area of the homepage HTML' };

  // PageSpeed (cached per domain) runs alongside the crawl.
  const psiTask = (async () => {
    const key = bare(host);
    const hit = psiCache?.get(key);
    if (hit) return { status: hit.score < 70 ? 'issue' : 'pass', value: hit.score, cached: true, at: hit.at, evidence: `PageSpeed Insights mobile performance ${hit.score}/100 (cached ${hit.at.slice(0, 10)})` };
    if (!psiKey) return { status: 'unavailable', evidence: 'PSI_API_KEY not set, so mobile performance was not measured' };
    try {
      const score = await pageSpeed(page.finalUrl, psiKey);
      const at = new Date().toISOString();
      psiCache?.set(key, { score, at });
      return { status: score < 70 ? 'issue' : 'pass', value: score, cached: false, at, evidence: `PageSpeed Insights mobile performance ${score}/100` };
    } catch (err) {
      return { status: 'unavailable', evidence: `PageSpeed failed: ${describeError(err)}` };
    }
  })();

  const [speed, { emails, notes }] = await Promise.all([psiTask, findEmails(page, crawler)]);
  checks.speed = speed;
  result.notes.push(...notes);
  result.emails = emails.map((e) => ({
    email: e.email, type: e.type, sourceUrl: e.source.replace(/ \(footer\)$/, ''),
    sourceNote: e.source.endsWith('(footer)') ? 'homepage footer' : null, status: 'found',
  }));
  result.emailStatus = result.emails.length ? 'found' : 'unavailable';

  // Broken internal links (sampled). 404/410/5xx count as broken; 401/403/429 are access blocks, not broken.
  const seen = new Set([page.finalUrl.split('#')[0]]);
  const targets = [];
  for (const l of links) {
    const u = l.url; u.hash = '';
    if (!/^https?:$/.test(u.protocol) || bare(u.hostname) !== bare(host) || /\.(pdf|jpe?g|png|gif|webp|svg|zip|docx?)$/i.test(u.pathname)) continue;
    if (seen.has(u.href)) continue;
    seen.add(u.href); targets.push(u.href);
    if (targets.length >= MAX_LINKS_CHECKED) break;
  }
  const broken = [];
  let tested = 0;
  for (const t of targets) {
    try {
      const { res } = await crawler.get(t);
      await res.body?.cancel();
      tested++;
      if (res.status === 404 || res.status === 410 || res.status >= 500) broken.push({ url: t, status: res.status });
    } catch (err) {
      if (!(err instanceof RobotsBlocked)) { tested++; broken.push({ url: t, status: describeError(err) }); }
    }
  }
  checks.brokenLinks = tested === 0 ? { status: 'info', evidence: 'No internal links available to test' }
    : broken.length ? { status: 'issue', value: broken, evidence: `${broken.length} of ${tested} sampled internal links failed: ${broken.map((b) => `${b.url} (${b.status})`).join(', ')}` }
    : { status: 'pass', evidence: `${tested} sampled internal links all responded without errors (not a full crawl)` };
  return result;
}
