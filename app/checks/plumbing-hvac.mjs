// Plumbing & HVAC website checks. Evidence-based: a feature is "missing" only when the homepage (and any page that
// would show it) was actually read. Otherwise the result is inconclusive.
import { hasFormIn, snippet, headlineText, fmtLink, areaListMention, pagesMatching } from './helpers.mjs';

const TEL_RE = /href\s*=\s*["']?\s*tel:/i;
const FORM_PAGE_RE = /quote|estimate|contact|request|book|schedule/i;
// Strong wording states round-the-clock or emergency service; weak wording ("same-day", "after hours") only hints at it.
const EMERGENCY_STRONG_RE = /\b(24\s*[\/x-]?\s*7|24[\s-]*hours?|round[\s-]the[\s-]clock|emergency\s+(service|services|plumb\w*|repair\w*|call\w*|hvac|heating|cooling|furnace|ac|a\/c|air))\b/i;
const EMERGENCY_WEAK_RE = /\b(same[\s-]day\s+(service|repair\w*)|after[\s-]hours|(open|available)\s+(nights|weekends|7 days))\b/i;
const AREA_PAGE_RE = /service[\s-]*areas?|areas?[\s-]+(we[\s-]+)?(serve|served|covered)|we[\s-]+serve|coverage|locations?|cities|neighbou?rhoods|towns/i;
const AREA_TEXT_RE = /\b(service area|areas we serve|we serve|serving)\b/i;
const pageUrl = (p) => p.url;

export const plumbingHvacChecks = [
  { id: 'telLink', label: 'Tap-to-call', describe: 'A tel: link on the homepage so mobile visitors can call in one tap.',
    run(ctx) {
      if (ctx.jsRendered) return { status: 'inconclusive', evidence: ctx.jsEvidence };
      return TEL_RE.test(ctx.home.html) ? { status: 'pass', evidence: 'Homepage contains a tel: link' }
        : { status: 'issue', evidence: 'No tel: (tap-to-call) link found in the homepage HTML' };
    } },

  { id: 'quoteForm', label: 'Quote or estimate form', describe: 'A form (or embedded form widget) to request a quote, on the homepage or the likely quote/contact page.',
    async run(ctx) {
      if (ctx.jsRendered) return { status: 'inconclusive', evidence: ctx.jsEvidence };
      const f = hasFormIn(ctx.home.html);
      if (f.found) return { status: 'pass', evidence: `${f.detail} on ${ctx.home.url}`, pages: [ctx.home.url] };
      const { candidates, tried, good } = await ctx.inspect(FORM_PAGE_RE, { max: 2, accept: (p) => hasFormIn(p.html).found });
      if (good.length) { const p = good[0].page; return { status: 'pass', evidence: `${hasFormIn(p.html).detail} on ${p.url}`, pages: tried.map((t) => pageUrl(t.page)) }; }
      const other = pagesMatching(ctx, FORM_PAGE_RE).find((p) => hasFormIn(p.html).found);
      if (other) return { status: 'pass', confidence: 'medium', evidence: `${hasFormIn(other.html).detail} on ${other.url} (a related page read by another check)`, pages: [other.url] };
      const stop = ctx.cannotConclude(tried, { needsNav: false });
      if (stop) return { ...stop, pages: tried.map((t) => t.page.url) };
      return { status: 'issue', evidence: `No quote/contact form found on the homepage or the likely contact page (${tried[0]?.page.url || ctx.home.url})`, pages: [ctx.home.url, ...tried.map((t) => t.page.url)] };
    } },

  { id: 'emergency', label: 'Emergency or 24/7 messaging', describe: 'Homepage wording such as "24/7", "emergency service" or "same-day service".',
    run(ctx) {
      if (ctx.jsRendered) return { status: 'inconclusive', evidence: ctx.jsEvidence };
      const headline = headlineText(ctx.home.html);
      const text = `${headline} ${ctx.home.text}`;
      const strong = snippet(text, EMERGENCY_STRONG_RE), weak = snippet(text, EMERGENCY_WEAK_RE);
      if (strong) return { status: 'pass', confidence: EMERGENCY_STRONG_RE.test(headline) ? 'high' : 'medium', evidence: `Homepage says: ${strong}`, pages: [ctx.home.url] };
      if (weak) return { status: 'pass', confidence: 'low', evidence: `Homepage says: ${weak} (a single weak keyword; it does not state 24/7 or emergency service)`, pages: [ctx.home.url] };
      return { status: 'issue', evidence: `No emergency, 24/7 or same-day wording found in the homepage title, headings or text (${ctx.home.text.length} characters read)`, pages: [ctx.home.url] };
    } },

  { id: 'serviceArea', label: 'Service-area pages', describe: 'A dedicated page listing the areas the business serves.',
    async run(ctx) {
      if (ctx.jsRendered) return { status: 'inconclusive', evidence: ctx.jsEvidence };
      const { candidates, tried, good } = await ctx.inspect(AREA_PAGE_RE, { max: 2, accept: (p) => !p.thin });
      if (good.length) { const g = good[0]; return { status: 'pass', evidence: `Link ${fmtLink(g.link)} leads to a readable page (${g.page.text.length} characters) at ${g.page.url}`, pages: tried.map((t) => t.page.url) }; }
      // An explicit list of places is positive evidence even when other pages could not be read.
      const listed = ctx.okPages().map((p) => ({ p, hit: areaListMention(p.text) })).find((x) => x.hit);
      if (listed) return { status: 'info', evidence: `${listed.p.isHome ? 'The homepage' : listed.p.url} lists the areas served (${listed.hit.places.length} places: "${listed.hit.quote}") but no dedicated service-area page was found among ${ctx.internalLinks.length} internal links`, pages: [listed.p.url] };
      const stop = ctx.cannotConclude(tried);
      if (stop) return { ...stop, pages: tried.map((t) => t.page.url) };
      const mention = snippet(ctx.home.text, AREA_TEXT_RE);
      if (mention) return { status: 'info', evidence: `The homepage mentions areas served ("${mention}") but no dedicated service-area page was found among ${ctx.internalLinks.length} internal links`, pages: [ctx.home.url] };
      return { status: 'issue', evidence: `No service-area page link found among ${ctx.internalLinks.length} internal links, and no service-area wording on the homepage`, pages: [ctx.home.url, ...tried.map((t) => t.page.url)] };
    } },
];

// Scoring (conversion points, 35 in total with the shared checks in app/niches.mjs) and advice for each check.
// `overlap` names a group whose members describe the same underlying problem: only the largest counts.
const META = {
  telLink: { score: { max: 12, overlap: 'phone' }, advice: { title: 'Add tap-to-call',
    issue: 'No tap-to-call (tel:) link was found on the homepage',
    why: 'People looking for a plumber or HVAC technician are often on a phone and need help quickly; a tap-to-call link saves them copying the number.',
    improve: 'Turn the phone number into a tel: link and add a call button that stays visible on mobile.' } },
  quoteForm: { score: { max: 12, overlap: 'primary' }, advice: { title: 'Add a short quote-request form',
    issue: 'No quote or estimate request form was found',
    why: 'A form lets visitors ask for work at any hour without having to phone during office hours.',
    improve: 'Add a short form (name, phone, the problem, address) on the homepage or on a dedicated quote page.' } },
  emergency: { score: { max: 5 }, advice: { title: 'State emergency availability',
    issue: 'No emergency, 24/7 or same-day wording was found on the homepage',
    why: 'Urgent jobs such as leaks or heating failures are common in this trade, so visitors look for who can come quickly.',
    improve: 'If the business offers emergency or after-hours service, say so clearly near the top of the homepage and in the header.' } },
  serviceArea: { score: { max: 6 }, advice: { title: 'Add a service-area page',
    issue: 'No dedicated service-area page was found',
    why: 'Visitors (and search engines) need to know which towns and neighbourhoods are served.',
    improve: 'Add a page listing the areas served, with a separate page for each main area where there is real content to show.' } },
};
const CONFIDENCE = { telLink: 'high', quoteForm: 'medium', emergency: 'medium', serviceArea: 'medium' };
for (const c of plumbingHvacChecks) Object.assign(c, META[c.id], { confidence: CONFIDENCE[c.id] });
