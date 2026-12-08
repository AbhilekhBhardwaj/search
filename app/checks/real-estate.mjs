// Real estate website checks. A feature is "missing" only when the pages that would show it were actually read.
// Many agent sites embed listings through third-party widgets that load with JavaScript; those are inconclusive.
import { hasFormIn, snippet, fmtLink, findAttrMatch, triedText, stripTags } from './helpers.mjs';

const LISTING_PAGE_RE = /\b(listings?|propert(y|ies)|homes?[\s-]for[\s-]sale|for[\s-](sale|rent)|search[\s-]*(homes|properties|listings)|buy|rent|idx|mls|new[\s-]homes|featured)\b/i;
const IDX_WIDGET_RE = /idxbroker|ihomefinder|showcaseidx|realtyna|placester/;
const PRICE_RE = /[$£€]\s?\d{2,3}(?:,\d{3})+|[$£€]\s?\d{3,4}k\b/g;
const BEDBATH_RE = /\b\d+(?:\.\d)?\s*(?:bed(?:room)?s?|bd|bath(?:room)?s?|ba)\b/gi;
const SEARCH_FIELD_RE = /price|bed|bath|property[_\s-]?type|location|city|zip|postcode|neighbou?rhood/i;
const VALUATION_PAGE_RE = /valuation|valu(e|ing)|worth|appraisal|sell(ing)?[\s-]*(your|my|a)?[\s-]*(home|house|property)|sell[\s-]with|list[\s-]*(your|my)[\s-]*(home|property)|\bcma\b|market[\s-]analysis/i;
const VALUATION_TEXT_RE = /(home|house|property)\s+(valuation|value)|what('|’)?s my (home|house|property) worth|sell (your|my) (home|house|property)|free (home |market )?(valuation|appraisal|evaluation|analysis)/i;
const AGENT_PAGE_RE = /\b(our[\s-]*)?(agents?|team|realtors?|brokers?|staff|people|professionals|advisors?)\b|meet[\s-]*(the|our|us)|about/i;
const AGENT_ROLE_RE = /\b(realtor\w*|real estate (agent|broker|professional)|licensed (agent|broker|realtor)|sales (agent|associate|representative)|broker|associate|negotiator|estate agent)\b/gi;
const CONTACT_PAGE_RE = /contact|enquir|inquir|get[\s-]in[\s-]touch|reach[\s-]us|message|request[\s-]info/i;

// Evidence that a page shows property listings or a property search.
function listingEvidence(page) {
  const widget = findAttrMatch(page.html, IDX_WIDGET_RE);
  if (widget) return `IDX/listings widget (${widget})`;
  for (const m of page.html.matchAll(/<iframe\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)) {
    try { const u = new URL(m[1], page.url); if (u.host !== new URL(page.url).host && /idx|mls|listing|propert|homes|search/i.test(u.href)) return `embedded listings frame from ${u.host}`; } catch { /* bad src */ }
  }
  for (const f of page.html.matchAll(/<form\b[\s\S]*?<\/form>/gi)) {
    const names = [...f[0].matchAll(/(?:name|placeholder|aria-label|id)\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]);
    const kinds = new Set(names.map((n) => n.match(SEARCH_FIELD_RE)?.[0]?.toLowerCase()).filter(Boolean));
    if (kinds.size >= 2) return `property search form (fields: ${[...kinds].join(', ')})`;
  }
  const prices = page.text.match(PRICE_RE) || [], rooms = page.text.match(BEDBATH_RE) || [];
  if (prices.length >= 3 && rooms.length >= 2) return `${prices.length} listing prices and ${rooms.length} bed/bath figures in the page text (e.g. ${prices[0]})`;
  return null;
}

export const realEstateChecks = [
  { id: 'listings', label: 'Property listings or search', describe: 'Property listings, a property search form, or an embedded listings (IDX) widget.',
    async run(ctx) {
      if (ctx.jsRendered) return { status: 'inconclusive', evidence: ctx.jsEvidence };
      const homeHit = listingEvidence(ctx.home);
      if (homeHit) return { status: 'pass', evidence: `Homepage has ${homeHit}`, pages: [ctx.home.url] };
      const { tried, good } = await ctx.inspect(LISTING_PAGE_RE, { max: 2, accept: (p) => !!listingEvidence(p) });
      if (good.length) { const g = good[0]; return { status: 'pass', evidence: `${fmtLink(g.link)} page has ${listingEvidence(g.page)}`, pages: tried.map((t) => t.page.url) }; }
      const stop = ctx.cannotConclude(tried);
      if (stop) return { ...stop, pages: tried.map((t) => t.page.url) };
      if (tried.some((t) => t.page.ok)) return { status: 'inconclusive', evidence: `Listing-related pages were read (${tried.map((t) => t.page.url).join(', ')}) but no listings were visible in the served HTML; they may load through JavaScript or a widget`, pages: tried.map((t) => t.page.url) };
      return { status: 'issue', evidence: `No listings or search link found among ${ctx.internalLinks.length} internal links, and no listings, search form or IDX widget on the homepage`, pages: [ctx.home.url, ...tried.map((t) => t.page.url)] };
    } },

  { id: 'valuation', label: 'Property valuation or sell-your-home enquiry', describe: 'A valuation or sell-your-home page or form.',
    async run(ctx) {
      if (ctx.jsRendered) return { status: 'inconclusive', evidence: ctx.jsEvidence };
      const homeForm = hasFormIn(ctx.home.html);
      const homeText = snippet(ctx.home.text, VALUATION_TEXT_RE);
      if (homeText && homeForm.found) return { status: 'pass', evidence: `Homepage says "${homeText}" and has a ${homeForm.detail}`, pages: [ctx.home.url] };
      const { tried, good } = await ctx.inspect(VALUATION_PAGE_RE, { max: 2, accept: (p) => !p.thin && (hasFormIn(p.html).found || VALUATION_TEXT_RE.test(p.text)) });
      if (good.length) {
        const g = good[0], form = hasFormIn(g.page.html);
        return form.found ? { status: 'pass', evidence: `${fmtLink(g.link)} page has a ${form.detail}`, pages: tried.map((t) => t.page.url) }
          : { status: 'info', evidence: `${fmtLink(g.link)} page mentions valuation ("${snippet(g.page.text, VALUATION_TEXT_RE)}") but no form was detected; it may link to the contact page`, pages: tried.map((t) => t.page.url) };
      }
      const stop = ctx.cannotConclude(tried);
      if (stop) return { ...stop, pages: tried.map((t) => t.page.url) };
      if (homeText) return { status: 'info', evidence: `The homepage mentions it ("${homeText}") but no valuation page or form was found`, pages: [ctx.home.url] };
      return { status: 'issue', evidence: `No valuation or sell-your-home page link found among ${ctx.internalLinks.length} internal links, and no such wording on the homepage`, pages: [ctx.home.url, ...tried.map((t) => t.page.url)] };
    } },

  { id: 'agents', label: 'Agent profiles', describe: 'A team or agent page with named people and roles.',
    async run(ctx) {
      if (ctx.jsRendered) return { status: 'inconclusive', evidence: ctx.jsEvidence };
      const { tried, good } = await ctx.inspect(AGENT_PAGE_RE, { max: 2, accept: (p) => !p.thin && (p.text.match(AGENT_ROLE_RE) || []).length >= 1 });
      if (good.length) {
        const g = good[0], roles = (g.page.text.match(AGENT_ROLE_RE) || []).length, heads = [...g.page.html.matchAll(/<h[2-4]\b[^>]*>([\s\S]*?)<\/h[2-4]>/gi)].filter((m) => stripTags(m[1]).length > 2).length;
        return { status: 'pass', evidence: `${fmtLink(g.link)} page names ${roles} role mention(s) (e.g. "${snippet(g.page.text, AGENT_ROLE_RE, 40)}") and has ${heads} sub-headings`, pages: tried.map((t) => t.page.url) };
      }
      const stop = ctx.cannotConclude(tried);
      if (stop) return { ...stop, pages: tried.map((t) => t.page.url) };
      const homeRole = snippet(ctx.home.text, AGENT_ROLE_RE, 40);
      if (homeRole) return { status: 'info', evidence: `The homepage mentions a role ("${homeRole}") but no team or agent page was found`, pages: [ctx.home.url] };
      return { status: 'issue', evidence: tried.length ? `Inspected ${triedText(tried)}: no agent or broker roles found` : `No team, agents or about page link found among ${ctx.internalLinks.length} internal links`, pages: [ctx.home.url, ...tried.map((t) => t.page.url)] };
    } },

  { id: 'contactForm', label: 'Contact or enquiry form', describe: 'A contact or enquiry form on the homepage or the likely contact page.',
    async run(ctx) {
      if (ctx.jsRendered) return { status: 'inconclusive', evidence: ctx.jsEvidence };
      const f = hasFormIn(ctx.home.html);
      if (f.found) return { status: 'pass', evidence: `${f.detail} on ${ctx.home.url}`, pages: [ctx.home.url] };
      const { tried, good } = await ctx.inspect(CONTACT_PAGE_RE, { max: 2, accept: (p) => hasFormIn(p.html).found });
      if (good.length) { const p = good[0].page; return { status: 'pass', evidence: `${hasFormIn(p.html).detail} on ${p.url}`, pages: tried.map((t) => t.page.url) }; }
      const stop = ctx.cannotConclude(tried);
      if (stop) return { ...stop, pages: tried.map((t) => t.page.url) };
      return { status: 'issue', evidence: tried.length ? `Inspected ${triedText(tried)}: no contact or enquiry form found` : `No contact or enquiry page link or form found among ${ctx.internalLinks.length} internal links on the homepage`, pages: [ctx.home.url, ...tried.map((t) => t.page.url)] };
    } },
];

// Scoring (conversion points, 35 in total with the shared checks in app/niches.mjs) and advice for each check.
const META = {
  listings: { score: { max: 10 }, advice: { title: 'Show property listings or a property search',
    issue: 'No property listings, search form or listings widget was found',
    why: 'Many visitors come to browse properties; if they cannot see listings, they may go to property portals instead.',
    improve: 'Show current listings or add a property search, for example through an IDX/MLS feed or a curated listings page.' } },
  valuation: { score: { max: 10 }, advice: { title: 'Add a valuation or sell-your-home enquiry',
    issue: 'No valuation or sell-your-home page or form was found',
    why: 'Sellers look for a quick way to ask what their property is worth, and a valuation request is a common first step.',
    improve: 'Add a "What is my home worth?" page with a short enquiry form.' } },
  agents: { score: { max: 5 }, advice: { title: 'Add agent profiles',
    issue: 'No team or agent profile page was found',
    why: 'Buyers and sellers choose a person as much as an agency, and profiles help build trust.',
    improve: 'Add a team page with a photo, role, short bio and contact details for each agent.' } },
  contactForm: { score: { max: 6, overlap: 'primary' }, advice: { title: 'Add a contact or enquiry form',
    issue: 'No contact or enquiry form was found',
    why: 'A form gives visitors who prefer not to phone an easy way to get in touch.',
    improve: 'Add an enquiry form on the homepage and on a dedicated contact page.' } },
};
for (const c of realEstateChecks) Object.assign(c, META[c.id]);
