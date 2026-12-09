// Shared HTML helpers for website checks. Pure functions, no network.

export const stripTags = (html) =>
  html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style|template|svg|noscript)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim();

export const bare = (h) => h.toLowerCase().replace(/^www\./, '');

export function extractLinks(html, baseUrl) {
  const out = [];
  for (const m of html.matchAll(/<a\b[^>]*?\bhref\s*=\s*["']?([^"'\s>]+)["']?[^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = m[1];
    if (/^(mailto:|tel:|javascript:|#|sms:)/i.test(href)) continue;
    try { out.push({ url: new URL(href, baseUrl), text: stripTags(m[2]).slice(0, 80) }); } catch { /* bad href */ }
  }
  return out;
}

const FORM_WIDGET_RE = /housecallpro|servicetitan|jotform|typeform|hubspot|calendly|formspree|wufoo|gravityforms|forminator|cognito|formstack|zohoforms|leadconnector|gohighlevel/i;

// A real form: at least two fillable fields (a lone search box does not count), or a known embedded form/booking widget.
export function hasFormIn(html) {
  const forms = [...html.matchAll(/<form\b[\s\S]*?<\/form>/gi)].map((m) => m[0]);
  for (const f of forms) {
    if (/type\s*=\s*["']?search|role\s*=\s*["']?search/i.test(f) && !/<textarea/i.test(f)) continue; // site search box
    const fields = (f.match(/<(input|textarea|select)\b(?![^>]*type\s*=\s*["']?(hidden|submit|button|search))/gi) || []).length;
    if (fields >= 2) return { found: true, detail: `form with ${fields} input fields`, form: f };
  }
  const widget = html.match(FORM_WIDGET_RE)?.[0];
  if (widget) return { found: true, detail: `embedded form/booking widget (${widget})` };
  return { found: false };
}

// Short quote of the text around the first match, so evidence shows what was actually read.
export function snippet(text, re, radius = 60) {
  const m = new RegExp(re.source, re.flags.replace('g', '')).exec(text); // never share lastIndex between calls
  if (!m) return null;
  const from = Math.max(0, m.index - radius), to = Math.min(text.length, m.index + m[0].length + radius);
  return `${from > 0 ? '…' : ''}${text.slice(from, to).trim()}${to < text.length ? '…' : ''}`;
}

// Title, meta description and headings: the parts of a page that state what it is about.
export function headlineText(html) {
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '';
  const meta = html.match(/<meta[^>]+name\s*=\s*["']description["'][^>]*content\s*=\s*["']([^"']*)["']/i)?.[1]
    || html.match(/<meta[^>]+content\s*=\s*["']([^"']*)["'][^>]*name\s*=\s*["']description["']/i)?.[1] || '';
  const heads = [...html.matchAll(/<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/gi)].map((m) => stripTags(m[1]));
  return [title, meta, ...heads].map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' | ');
}

// Value of an attribute (src/href/data-*) that contains a known third-party host or keyword, with where it was found.
export function findAttrMatch(html, re) {
  const m = html.match(new RegExp(`(?:src|href|data-[\\w-]+)\\s*=\\s*["']([^"']*(?:${re.source})[^"']*)["']`, 'i'));
  return m ? m[1].slice(0, 160) : null;
}

export const fmtLink = (l) => `"${l.text || '(no text)'}" (${l.url.pathname}${l.url.search})`;

// What happened to each extra page a check tried to read, for evidence text.
export const triedText = (tried) => tried.map((t) => (t.page.ok ? t.page.url : `${t.link.url.pathname} (${t.page.reason})`)).join(', ');

// An explicit list of three or more places ("Leeds, Bradford, Skipton, and Harrogate areas", "serving Austin, Round Rock
// and Cedar Park"). A list only counts with service-area context next to it, so navigation or service lists never match.
const PLACE = String.raw`[A-Z][\p{L}'’-]{2,}(?: [A-Z][\p{L}'’-]{2,})?`;
const PLACE_LIST_RE = new RegExp(String.raw`${PLACE}(?:(?:\s*,\s*(?:and\s+|&\s+)?|\s+(?:and|&)\s+)${PLACE})+`, 'gu');
const AREA_BEFORE_RE = /(serv(?:e|es|ing|ed)|cover(?:s|ing|ed)?|areas?|regions?|across|throughout|based in|located in|offices? in|branches? in|(?:the )?(?:greater|surrounding))[^.!?]{0,40}$/i;
const AREA_AFTER_RE = /^\s*(?:and (?:the )?(?:surrounding|nearby|neighbou?ring|local) |and beyond|areas?\b|regions?\b|counties|county|metro\b|and more)/i;
export function areaListMention(text) {
  for (const m of text.matchAll(PLACE_LIST_RE)) {
    const places = m[0].split(/\s*,\s*(?:and\s+|&\s+)?|\s+(?:and|&)\s+/).filter(Boolean);
    if (places.length < 3) continue;
    const before = text.slice(Math.max(0, m.index - 60), m.index);
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 40);
    if (AREA_BEFORE_RE.test(before) || AREA_AFTER_RE.test(after)) {
      return { places, quote: text.slice(Math.max(0, m.index - 40), m.index + m[0].length + 25).trim() };
    }
  }
  return null;
}

// Pages already read for this site whose address or heading suggests they hold the thing being checked.
export const pagesMatching = (ctx, re) => ctx.okPages().filter((p) => re.test(`${new URL(p.url).pathname} ${p.html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || ''}`));

// Visible text of the page body with navigation, header, footer and sidebar blocks removed: what the page itself says.
export const mainContentText = (html) => stripTags(html.replace(/<(nav|header|footer|aside)\b[\s\S]*?<\/\1>/gi, ' '));

// First match of re that sits in running prose rather than in a run of Title Case menu labels (menus are often <div>s, not <nav>).
export function proseMention(text, re, radius = 100) {
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
  for (const m of text.matchAll(g)) {
    const win = text.slice(Math.max(0, m.index - radius), m.index + m[0].length + radius);
    const words = win.split(/\s+/).filter(Boolean);
    if (words.length >= 8 && words.filter((w) => /^[a-z]/.test(w)).length / words.length >= 0.55) return snippet(text, new RegExp(re.source, re.flags.replace('g', '')), 60);
  }
  return null;
}
