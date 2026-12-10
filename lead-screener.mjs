#!/usr/bin/env node
// lead-screener: scores small-business websites for redesign "opportunity".
// Usage: node lead-screener.mjs input.csv [output.csv]   (PageSpeed key read from the PSI_API_KEY env var)
// No dependencies; needs Node 18+ (global fetch).

import { readFile, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const CONCURRENCY = 5;
const SITE_PAUSE_MS = 1000; // pause before each worker starts its next site
const PAGE_TIMEOUT_MS = 20_000;
const PSI_TIMEOUT_MS = 120_000;
const PSI_MAX_ATTEMPTS = 4;
const CURRENT_YEAR = new Date().getFullYear();
// Product token matched against robots.txt "User-agent:" lines (falls back to "*").
const BOT_TOKEN = 'LeadScreener';
const UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36 ${BOT_TOKEN}/1.0`;
const REQUEST_DELAY_MS = 1000; // min gap between requests to the same site; robots.txt Crawl-delay can raise it
const MAX_CRAWL_DELAY_MS = 30_000;
const MAX_REDIRECTS = 5;
const CONTACT_PATHS = ['/contact', '/contact-us', '/about'];

// Generic role mailboxes; anything else on the site's domain counts as "personal".
const GENERIC_LOCAL_PARTS = new Set([
  'info', 'contact', 'contactus', 'hello', 'hi', 'hey', 'office', 'admin', 'sales', 'support', 'help', 'service',
  'services', 'customerservice', 'enquiries', 'enquiry', 'inquiries', 'inquiry', 'mail', 'email', 'team', 'booking',
  'bookings', 'appointments', 'reception', 'frontdesk', 'billing', 'accounts', 'orders', 'general', 'careers', 'jobs',
  'hr', 'marketing', 'media', 'press', 'events', 'webmaster', 'feedback', 'studio', 'shop', 'store',
]);
// Platform/vendor domains whose addresses show up in page code but never belong to the business.
const IGNORED_EMAIL_DOMAINS = /(^|\.)(wix\.com|wixsite\.com|wixpress\.com|squarespace\.com|godaddy\.com|secureserver\.net|wsimg\.com|weebly\.com|editmysite\.com|wordpress\.com|wordpress\.org|wpengine\.com|sentry\.io|example\.com)$/i;

// Tweak these to change how sites rank. Max total = 100.
const WEIGHTS = {
  verySlow: 25, // mobile performance < 50
  slow: 12, // mobile performance 50–69
  noTel: 20,
  oldCopyright: 10, // copyright year <= CURRENT_YEAR - 2
  noCodeBuilder: 10,
  noViewport: 20,
  noHttps: 15,
};

const COLUMNS = [
  'business_name', 'website_url', 'opportunity_score', 'mobile_speed', 'has_https', 'has_viewport', 'has_tel_link',
  'builder', 'copyright_year', 'email_found', 'email_type', 'source_page', 'reasons',
];

// Builders treated as "no-code". WordPress is detected (with theme) but not scored.
const BUILDERS = [
  { name: 'Wix', noCode: true, test: /static\.wixstatic\.com|wix\.com website builder|x-wix-/i },
  { name: 'Squarespace', noCode: true, test: /squarespace\.com|this is squarespace|squarespace-cdn/i },
  { name: 'GoDaddy', noCode: true, test: /img\d*\.wsimg\.com|go daddy website builder|godaddy website builder|starfield technologies/i },
  { name: 'Weebly', noCode: true, test: /weebly\.com|editmysite\.com/i },
  { name: 'WordPress', noCode: false, test: /\/wp-content\/|\/wp-includes\/|content="wordpress/i },
];

// ---------- CSV ----------

function parseCsv(text) {
  text = text.replace(/^﻿/, '');
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') inQuotes = false;
      else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((f) => f.trim() !== ''));
}

const csvCell = (v) => {
  const s = v == null ? '' : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const toCsv = (rows) => rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';

// ---------- Polite fetching (robots.txt + per-site delay) ----------

class RobotsBlocked extends Error {}

// One crawler per site: requests are sequential, spaced by REQUEST_DELAY_MS (or Crawl-delay),
// and every URL — including each redirect hop — is checked against that origin's robots.txt.
// `delayMs` exists so tests against a local fixture can run fast; the app and the CLI never pass it (default 1 s).
function createCrawler({ delayMs: baseDelayMs = REQUEST_DELAY_MS } = {}) {
  const robotsByOrigin = new Map();
  let delayMs = baseDelayMs;
  let lastRequestAt = 0;

  async function wait() {
    const gap = lastRequestAt + delayMs - Date.now();
    if (gap > 0) await sleep(gap);
    lastRequestAt = Date.now();
  }

  async function loadRobots(origin) {
    await wait();
    // Network errors propagate: if robots.txt can't be reached, neither can the site.
    const res = await fetch(`${origin}/robots.txt`, {
      headers: { 'user-agent': UA },
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
    });
    if (res.ok) {
      const robots = parseRobots(await res.text(), BOT_TOKEN);
      if (robots.crawlDelay) delayMs = Math.max(delayMs, Math.min(robots.crawlDelay * 1000, MAX_CRAWL_DELAY_MS));
      return robots;
    }
    await res.body?.cancel();
    // Per RFC 9309: a missing robots.txt (4xx) allows everything; a server error means "don't crawl".
    if (res.status >= 500 || res.status === 429) {
      return { allows: () => false, reason: `robots.txt returned HTTP ${res.status}` };
    }
    return { allows: () => true };
  }

  async function get(url) {
    let current = new URL(url);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!robotsByOrigin.has(current.origin)) robotsByOrigin.set(current.origin, loadRobots(current.origin));
      const robots = await robotsByOrigin.get(current.origin);
      if (!robots.allows(current.pathname + current.search)) {
        throw new RobotsBlocked(`Blocked by robots.txt (${robots.reason || current.pathname})`);
      }
      await wait();
      const res = await fetch(current, {
        redirect: 'manual',
        headers: { 'user-agent': UA, accept: 'text/html,*/*' },
        signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
      });
      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location) {
        await res.body?.cancel();
        current = new URL(location, current);
        continue;
      }
      return { res, url: current.href };
    }
    throw new Error('Too many redirects');
  }

  return { get };
}

function parseRobots(text, token) {
  const groups = [];
  let group = null;
  let lastWasAgent = false;
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.replace(/#.*/, '').trim().match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === 'user-agent') {
      if (!lastWasAgent) groups.push((group = { agents: [], rules: [], crawlDelay: null }));
      group.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!group) continue;
    if ((key === 'allow' || key === 'disallow') && value) {
      group.rules.push({ allow: key === 'allow', length: value.length, re: robotsPatternToRegex(value) });
    } else if (key === 'crawl-delay' && Number(value) >= 0) {
      group.crawlDelay = Number(value);
    }
  }

  const ours = groups.filter((g) => g.agents.includes(token.toLowerCase()));
  const chosen = ours.length ? ours : groups.filter((g) => g.agents.includes('*'));
  const rules = chosen.flatMap((g) => g.rules);
  return {
    crawlDelay: chosen.map((g) => g.crawlDelay).find((d) => d != null) ?? null,
    // Longest matching rule wins; on a tie, Allow wins.
    allows(path) {
      let best = null;
      for (const r of rules) {
        if (r.re.test(path) && (!best || r.length > best.length || (r.length === best.length && r.allow))) best = r;
      }
      return !best || best.allow;
    },
  };
}

function robotsPatternToRegex(pattern) {
  const anchored = pattern.endsWith('$');
  const body = (anchored ? pattern.slice(0, -1) : pattern)
    .split('*')
    .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${body}${anchored ? '$' : ''}`);
}

// ---------- Homepage checks ----------

const HOMEPAGE_MAX_BYTES = 2_000_000; // about 2 MB: far above any real homepage, far below what could hurt the app

// The homepage was reachable but cannot be analysed as a website (not HTML, or too large). Not a crawl error: the site is
// reported as "not analysed" with the reason, and nothing about it is scored.
class NotAnalysable extends Error {
  constructor(message, kind) { super(message); this.notAnalysable = true; this.kind = kind; }
}

// Reads at most maxBytes of the body. The limit is enforced while streaming (and up front from Content-Length), so an
// oversized or endless response is cancelled instead of being downloaded. Nothing partial is ever returned.
async function readBodyLimited(res, maxBytes) {
  const tooLarge = (how) => new NotAnalysable('The homepage is larger than ' + (maxBytes / 1_000_000) + ' MB (' + how + '), so the site was not analysed', 'too-large');
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) { await res.body?.cancel(); throw tooLarge('Content-Length ' + declared + ' bytes'); }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { await reader.cancel().catch(() => {}); throw tooLarge('more than ' + maxBytes + ' bytes received'); }
    chunks.push(value);
  }
  return new TextDecoder('utf-8').decode(Buffer.concat(chunks));
}

// Content types that are clearly not a web page are rejected without reading the body. Missing, text/plain and
// octet-stream types are ambiguous, and an HTML type can be wrong, so the body is also sniffed.
const HTML_TYPES = /^(text\/html|application\/xhtml\+xml)$/;
const AMBIGUOUS_TYPES = /^(text\/plain|application\/octet-stream)$/;
function looksLikeHtml(text) {
  const head = text.replace(/^\uFEFF/, '').trimStart().slice(0, 100_000);
  if (/^(%PDF|\x89PNG|GIF8|PK\x03\x04)/.test(head)) return false;
  if (/^[\[{]/.test(head) && !/<(html|body|!doctype\s+html)\b/i.test(head)) return false; // JSON
  return /<(!doctype\s+html|html|head|body|title|meta|div|p|a|h[1-6]|script|link|nav|header|main|section|img|form|ul|table|span)\b/i.test(head);
}

async function fetchHomepage(rawUrl, crawler) {
  const url = rawUrl.trim();
  const candidates = /^https?:\/\//i.test(url) ? [url] : [`https://${url}`, `http://${url}`];
  let lastErr;
  // Two rounds: a single slow connect shouldn't drop the lead. Any HTTP error status (403 block page, 404, 429, 5xx) is
  // final: the error page is never analysed, the other scheme is not tried, and the site is not crawled further.
  for (let round = 0; round < 2; round++) {
    if (round > 0) await sleep(3000);
    for (const candidate of candidates) {
      try {
        const { res, url: finalUrl } = await crawler.get(candidate);
        if (!res.ok) {
          await res.body?.cancel();
          throw Object.assign(new Error(`HTTP ${res.status}`), { httpStatus: res.status });
        }
        const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (type && !HTML_TYPES.test(type) && !AMBIGUOUS_TYPES.test(type)) {
          await res.body?.cancel();
          throw new NotAnalysable('The homepage is not an HTML page (content type ' + type + '), so the site was not analysed', 'not-html');
        }
        const html = await readBodyLimited(res, HOMEPAGE_MAX_BYTES);
        if (!looksLikeHtml(html)) {
          throw new NotAnalysable('The homepage content does not look like HTML' + (type ? ' (content type ' + type + ')' : '') + ', so the site was not analysed', 'not-html');
        }
        const headerDump = [...res.headers].map(([k, v]) => `${k}: ${v}`).join('\n');
        return { finalUrl, html, headerDump };
      } catch (err) {
        if (err instanceof RobotsBlocked || err.httpStatus || err.notAnalysable) throw err; // no retry, no http:// fallback around a refusal
        lastErr = err;
      }
    }
  }
  throw new Error(`Could not load site (${describeError(lastErr)})`);
}

function analyzeHtml(html, headerDump) {
  const hasViewport = /<meta[^>]+name\s*=\s*["']?viewport\b/i.test(html);
  const hasTel = /href\s*=\s*["']?\s*tel:/i.test(html);

  const haystack = html + '\n' + headerDump;
  const builder = BUILDERS.find((b) => b.test.test(haystack)) || null;
  let wpTheme = '';
  if (builder?.name === 'WordPress') {
    wpTheme = html.match(/\/wp-content\/themes\/([^/"'?\s]+)/i)?.[1] || '';
  }

  const copyright = findCopyright(html);
  return { hasViewport, hasTel, builder, wpTheme, copyrightYear: copyright.year, copyrightNotice: copyright.notice };
}

// Returns { year, notice }: the newest plausible year attached to a copyright notice (null if none), and whether any
// copyright notice (symbol or the word) exists at all. Recognises ©2026, © 2019-2026, "Copyright: 2026", (c), Ⓒ, entities,
// year ranges, and the year placed before the symbol or before "All rights reserved". A script that prints the year counts as current.
function findCopyright(html) {
  const footerAt = html.search(/<footer[\s>]/i);
  const regions = footerAt >= 0 ? [html.slice(footerAt), html] : [html];
  let notice = false;
  for (const region of regions) {
    const text = region
      .replace(/<script[\s\S]*?<\/script>/gi, (sc) => (/getFullYear/.test(sc) ? ' ' + CURRENT_YEAR + ' ' : ' '))
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&copy;|&#169;|&#x0*a9;|\(c\)|Ⓒ/gi, '©')
      .replace(/&nbsp;|&#160;|&ndash;|&#8211;|&mdash;|&#8212;/gi, ' ')
      .replace(/\s+/g, ' ');
    let best = null;
    const take = (chunk) => {
      for (const y of chunk.matchAll(/\b(19[89]\d|20\d\d)\b/g)) {
        const year = Number(y[1]);
        if (year <= CURRENT_YEAR + 1 && (best === null || year > best)) best = year;
      }
    };
    for (const m of text.matchAll(/(?:©|copyright|copr\.)/gi)) {
      notice = true;
      take(text.slice(m.index, m.index + m[0].length + 60));        // "© 2019-2026", "Copyright: 2026"
      take(text.slice(Math.max(0, m.index - 12), m.index));         // "2026 ©"
    }
    for (const m of text.matchAll(/all rights reserved/gi)) {
      if (!notice) continue;                                        // only when a copyright notice is also present
      take(text.slice(Math.max(0, m.index - 16), m.index));         // "2026 All rights reserved"
      take(text.slice(m.index, m.index + m[0].length + 12));        // "All rights reserved 2026"
    }
    if (best !== null) return { year: best, notice: true };
  }
  return { year: null, notice };
}

// ---------- Emails ----------

const EMAIL_RE = /(?<![a-z0-9._%+-])[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,24}/gi;
const FILE_EXT_RE = /\.(png|jpe?g|gif|svg|webp|avif|ico|css|js|json|xml)$/i; // e.g. "logo@2x.png"

function decodeEntities(s) {
  const fromCode = (n) => { try { return String.fromCodePoint(n); } catch { return ''; } };
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => fromCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => fromCode(Number(d)))
    .replace(/&(amp|commat|period|nbsp);/gi, (_, n) => ({ amp: '&', commat: '@', period: '.', nbsp: ' ' })[n.toLowerCase()]);
}

const visibleText = (html) =>
  decodeEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(script|style|template|svg)\b[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  );

// Addresses that literally appear in mailto: links or in the page's visible text. Nothing is inferred.
function extractEmails(html) {
  const found = new Set();
  for (const m of html.matchAll(/href\s*=\s*["']?\s*mailto:([^"'>\s]+)/gi)) {
    let addrs = decodeEntities(m[1]).split('?')[0];
    try { addrs = decodeURIComponent(addrs); } catch {}
    for (const a of addrs.split(',')) found.add(a.trim());
  }
  for (const m of visibleText(html).matchAll(EMAIL_RE)) found.add(m[0]);

  return [...found]
    .map((e) => e.toLowerCase().replace(/\.+$/, ''))
    .filter((e) => new RegExp(`^${EMAIL_RE.source}$`, 'i').test(e))
    .filter((e) => !FILE_EXT_RE.test(e) && !/^(no-?reply|do-?not-?reply)@/.test(e));
}

const bareHost = (h) => h.toLowerCase().replace(/^www\./, '');

// Same domain or a sub/parent domain of the site (info@acme.com on www.acme.com or shop.acme.com).
function isSiteEmail(email, siteHost) {
  const domain = email.split('@')[1];
  if (IGNORED_EMAIL_DOMAINS.test(domain)) return false;
  const e = bareHost(domain);
  const s = bareHost(siteHost);
  return e === s || s.endsWith(`.${e}`) || e.endsWith(`.${s}`);
}

function emailType(email) {
  const local = email.split('@')[0].split('+')[0].replace(/[._-]/g, '');
  return GENERIC_LOCAL_PARTS.has(local) ? 'generic' : 'personal';
}

// Homepage (footer first) is already fetched; then the contact/about pages, one at a time.
async function findEmails(page, crawler) {
  const siteHost = new URL(page.finalUrl).hostname;
  const found = new Map(); // email -> source page
  const collect = (html, source) => {
    for (const e of extractEmails(html)) if (isSiteEmail(e, siteHost) && !found.has(e)) found.set(e, source);
  };

  const footer = [...page.html.matchAll(/<footer[\s>][\s\S]*?<\/footer>/gi)].map((m) => m[0]).join('\n');
  if (footer) collect(footer, `${page.finalUrl} (footer)`);
  collect(page.html, page.finalUrl);

  const notes = [];
  const visited = new Set([page.finalUrl]);
  for (const path of CONTACT_PATHS) {
    const target = new URL(path, page.finalUrl).href;
    if (visited.has(target)) continue; // e.g. /contact already redirected here
    try {
      const { res, url } = await crawler.get(target);
      const isHtml = (res.headers.get('content-type') || '').includes('html');
      if (!res.ok || !isHtml || visited.has(url) || bareHost(new URL(url).hostname) !== bareHost(siteHost)) {
        await res.body?.cancel();
        continue;
      }
      visited.add(url);
      collect(await res.text(), url);
    } catch (err) {
      // A missing or broken contact page isn't worth reporting; a robots.txt block is.
      if (err instanceof RobotsBlocked) notes.push(`${path} skipped (robots.txt)`);
    }
  }

  // Personal addresses first: they're usually the better outreach target.
  const emails = [...found]
    .map(([email, source]) => ({ email, type: emailType(email), source }))
    .sort((a, b) => (a.type === b.type ? 0 : a.type === 'personal' ? -1 : 1));
  return { emails, notes };
}

// ---------- PageSpeed Insights ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pageSpeed(url, apiKey) {
  const endpoint = new URL('https://www.googleapis.com/pagespeedonline/v5/runPagespeed');
  endpoint.searchParams.set('url', url);
  endpoint.searchParams.set('strategy', 'mobile');
  endpoint.searchParams.set('category', 'performance');
  endpoint.searchParams.set('key', apiKey);

  let lastErr;
  for (let attempt = 1; attempt <= PSI_MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(endpoint, { signal: AbortSignal.timeout(PSI_TIMEOUT_MS) });
      const body = await res.json().catch(() => ({}));
      if (res.ok) {
        const lh = body.lighthouseResult;
        const score = lh?.categories?.performance?.score;
        if (typeof score !== 'number') throw new Error('No performance score in response');
        return Math.round(score * 100);
      }
      const msg = redactKey(body?.error?.message || `HTTP ${res.status}`);
      // Retry rate limits and server errors; 4xx (bad URL, unreachable page, bad key) won't improve.
      if (res.status !== 429 && res.status < 500) throw Object.assign(new Error(msg), { fatal: true });
      lastErr = new Error(msg);
      const retryAfter = Number(res.headers.get('retry-after'));
      await sleep(retryAfter > 0 ? retryAfter * 1000 : backoff(attempt));
    } catch (err) {
      if (err.fatal) throw err;
      lastErr = err;
      if (attempt < PSI_MAX_ATTEMPTS) await sleep(backoff(attempt));
    }
  }
  throw new Error(`PageSpeed failed after ${PSI_MAX_ATTEMPTS} attempts (${describeError(lastErr)})`);
}

const backoff = (attempt) => 2 ** attempt * 1000 + Math.random() * 1000; // ~2s, 4s, 8s…

function describeError(err) {
  if (!err) return 'unknown error';
  if (err.name === 'TimeoutError') return 'timed out';
  return redactKey(err.cause?.code || err.message);
}

// The API key lives only in the environment; scrub it from anything we print or write.
const redactKey = (s) => {
  const key = process.env.PSI_API_KEY;
  return key ? String(s).split(key).join('[PSI_API_KEY]') : String(s);
};

// ---------- Scoring ----------

function score(site) {
  let total = 0;
  const reasons = [];
  const add = (pts, reason) => { total += pts; reasons.push(reason); };

  if (site.speed != null) {
    if (site.speed < 50) add(WEIGHTS.verySlow, `mobile speed ${site.speed}`);
    else if (site.speed < 70) add(WEIGHTS.slow, `mobile speed ${site.speed}`);
  }
  if (!site.hasHttps) add(WEIGHTS.noHttps, 'no HTTPS');
  if (!site.hasViewport) add(WEIGHTS.noViewport, 'not mobile-friendly (no viewport tag)');
  if (!site.hasTel) add(WEIGHTS.noTel, 'no tap to call');
  if (site.copyrightYear != null && site.copyrightYear <= CURRENT_YEAR - 2) add(WEIGHTS.oldCopyright, `copyright ${site.copyrightYear}`);
  if (site.builder?.noCode) add(WEIGHTS.noCodeBuilder, `built on ${site.builder.name}`);

  return { total, reasons };
}

// ---------- Main ----------

async function processSite(row) {
  const out = Object.fromEntries(COLUMNS.map((c) => [c, '']));
  Object.assign(out, { business_name: row.business_name, website_url: row.website_url, mobile_speed: 'unavailable' });
  const errors = []; // printed to the console, not written to the CSV
  const crawler = createCrawler();

  let page;
  try {
    page = await fetchHomepage(row.website_url, crawler);
  } catch (err) {
    errors.push(err.message);
    out.reasons = err instanceof RobotsBlocked ? 'not checked: robots.txt disallows it' : 'not checked: site did not load';
    return { out, errors };
  }

  const a = analyzeHtml(page.html, page.headerDump);
  const site = { ...a, hasHttps: page.finalUrl.startsWith('https:'), speed: null };

  const psiTask = (async () => {
    if (!process.env.PSI_API_KEY) return;
    try {
      site.speed = await pageSpeed(page.finalUrl, process.env.PSI_API_KEY);
    } catch (err) {
      errors.push(`PageSpeed: ${redactKey(err.message)}`);
    }
  })();
  const [{ emails, notes }] = await Promise.all([findEmails(page, crawler), psiTask]);
  errors.push(...notes);

  const { total, reasons } = score(site);
  const yn = (b) => (b ? 'yes' : 'no');
  Object.assign(out, {
    opportunity_score: total,
    mobile_speed: site.speed ?? 'unavailable',
    has_https: yn(site.hasHttps),
    has_viewport: yn(a.hasViewport),
    has_tel_link: yn(a.hasTel),
    builder: a.builder ? a.builder.name + (a.wpTheme ? ` (${a.wpTheme})` : '') : '',
    copyright_year: a.copyrightYear ?? '',
    // Multiple addresses are "; "-separated, in the same order across all three columns.
    email_found: emails.map((e) => e.email).join('; '),
    email_type: emails.map((e) => e.type).join('; '),
    source_page: emails.map((e) => e.source).join('; '),
    reasons: reasons.join(', ') || 'no obvious issues found',
  });
  return { out, errors };
}

async function main() {
  const [inputPath, outputArg] = process.argv.slice(2);
  if (!inputPath) {
    console.error('Usage: lead-screener input.csv [output.csv]   (or: node lead-screener.mjs input.csv)');
    process.exit(1);
  }
  const outputPath = outputArg || inputPath.replace(/(\.csv)?$/i, '-scored.csv');

  const [header, ...data] = parseCsv(await readFile(inputPath, 'utf8'));
  const cols = header.map((h) => h.trim().toLowerCase());
  const nameIdx = cols.indexOf('business_name');
  const urlIdx = cols.indexOf('website_url');
  if (nameIdx < 0 || urlIdx < 0) {
    console.error('Input CSV needs "business_name" and "website_url" columns.');
    process.exit(1);
  }
  const rows = data
    .map((r) => ({ business_name: (r[nameIdx] || '').trim(), website_url: (r[urlIdx] || '').trim() }))
    .filter((r) => r.website_url);

  if (!process.env.PSI_API_KEY) {
    console.warn('Warning: PSI_API_KEY not set — skipping PageSpeed (speed will not be scored).');
  }
  console.error(`Scoring ${rows.length} sites, ${CONCURRENCY} at a time…`);

  const results = new Array(rows.length);
  let next = 0, done = 0;
  async function worker() {
    while (next < rows.length) {
      const i = next++;
      if (i >= CONCURRENCY) await sleep(SITE_PAUSE_MS);
      const { out: r, errors } = await processSite(rows[i]);
      results[i] = r;
      done++;
      const status =
        r.opportunity_score === ''
          ? `FAILED: ${errors.join('; ')}`
          : `score ${r.opportunity_score}, ${r.email_found ? r.email_found.split('; ').length : 0} email(s)` +
            (errors.length ? ` (notes: ${errors.join('; ')})` : '');
      console.error(`[${done}/${rows.length}] ${r.business_name || r.website_url} — ${status}`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, rows.length) }, worker));

  // Highest opportunity first; sites that failed to load go last.
  results.sort((a, b) => (b.opportunity_score === '' ? -1 : b.opportunity_score) - (a.opportunity_score === '' ? -1 : a.opportunity_score));

  // BOM so Excel opens the file as UTF-8 (keeps the © symbol intact).
  await writeFile(outputPath, '﻿' + toCsv([COLUMNS, ...results.map((r) => COLUMNS.map((k) => r[k]))]));
  console.error(`Wrote ${outputPath}`);
}

// Reusable by the Lead Finder web app (app/). Running this file directly still behaves as the CLI.
export {
  createCrawler, fetchHomepage, analyzeHtml, findEmails, pageSpeed, RobotsBlocked, describeError, redactKey,
  parseCsv, toCsv, csvCell, sleep, CURRENT_YEAR,
};

const isEntryPoint = (() => {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();
if (isEntryPoint) {
  main().catch((err) => {
    console.error(redactKey(err?.stack || err));
    process.exit(1);
  });
}
