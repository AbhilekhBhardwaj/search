// Dental website checks. A feature is "missing" only when the pages that would show it were actually read.
import { hasFormIn, snippet, fmtLink, findAttrMatch, triedText, mainContentText, proseMention } from './helpers.mjs';

const BOOKING_WIDGET_RE = /zocdoc|nexhealth|localmed|doctible|solutionreach|patientpop|lighthouse360|lh360|calendly|acuityscheduling|setmore|simplybook|appointy|getweave|demandforce|carestack|squareup\.com\/appointments/;
const BOOKING_PAGE_RE = /appointments?|book(ing)?|schedule|request[\s-]*(a[\s-]*)?(visit|consult\w*|appointment)|reserve/i;
const TREATMENT_RE = /\b(services|treatments?|procedures?)\b|implants?|invisalign|clear[\s-]aligners?|orthodont\w*|braces|whitening|veneers?|crowns?|bridges?|root[\s-]canals?|cosmetic|general[\s-]dentistry|family[\s-]dentistry|dentures?|periodont\w*|pediatric|children|sedation|emergency[\s-]dental|fillings?|extractions?|wisdom/i;
const HUB_RE = /\b(services|treatments?|procedures?)\b/i;
const NEW_PATIENT_RE = /new[\s-]*patients?|first[\s-]*(visit|appointment)|patient[\s-]*(info|information|center|centre|resources|forms|portal)|welcome|what[\s-]to[\s-]expect|regist(?:er|ration)|become[\s-]*a[\s-]*patient|private[\s-]*patients?/i;
const NEW_PATIENT_TEXT_RE = /\bnew patients?\b|\bfirst visit\b|\bwhat to expect\b|\bpatient registration\b|\bregist(?:er|ration)\b|\bbecome a patient\b|\bprivate patients?\b/i;
const NEW_PATIENT_STRONG_RE = /\bnew patients?\b/i; // the clearest wording; registration / first-visit wording is weaker
const INSURANCE_PAGE_RE = /insurance|payment|financing|fees|membership|dental[\s-]plans?|plans?[\s-]accepted|billing|cost/i;
const INSURANCE_TEXT_RE = /\b(we\s+(accept|work with|are in[\s-]network)|accept(s|ed)?|in[\s-]network|participat\w+|insurance (plans?|information|accepted|providers?))\b[^.]{0,80}\b(insurance|delta dental|cigna|metlife|aetna|guardian|humana|united ?healthcare|medicaid|medicare|ppo|hmo|dental plans?)\b|\bdelta dental\b|\bmetlife\b|\bcigna\b|\baetna\b/i;

export const dentalChecks = [
  { id: 'booking', label: 'Online appointment booking', describe: 'An online booking widget, or a booking/appointment page with a form.',
    async run(ctx) {
      if (ctx.jsRendered) return { status: 'inconclusive', evidence: ctx.jsEvidence };
      const widget = findAttrMatch(ctx.home.html, BOOKING_WIDGET_RE);
      if (widget) return { status: 'pass', confidence: 'high', evidence: `Booking widget on the homepage: ${widget}`, pages: [ctx.home.url] };
      const homeForm = hasFormIn(ctx.home.html);
      if (homeForm.found && /appointment|book|schedule/i.test(ctx.home.text)) return { status: 'pass', evidence: `${homeForm.detail} with appointment wording on the homepage`, pages: [ctx.home.url] };
      const accept = (p) => hasFormIn(p.html).found || !!findAttrMatch(p.html, BOOKING_WIDGET_RE);
      const { tried, good } = await ctx.inspect(BOOKING_PAGE_RE, { max: 2, accept });
      if (good.length) { const p = good[0].page; return { status: 'pass', evidence: `${findAttrMatch(p.html, BOOKING_WIDGET_RE) ? `Booking widget (${findAttrMatch(p.html, BOOKING_WIDGET_RE)})` : hasFormIn(p.html).detail} on ${p.url}`, pages: tried.map((t) => t.page.url) }; }
      const external = ctx.home.links.find((l) => !ctx.isInternal(l.url) && BOOKING_PAGE_RE.test(l.text));
      if (external) return { status: 'inconclusive', evidence: `A link ${fmtLink(external)} points to an external site (${external.url.host}) that was not inspected, so online booking could not be confirmed or ruled out`, pages: [ctx.home.url] };
      const stop = ctx.cannotConclude(tried);
      if (stop) return { ...stop, pages: tried.map((t) => t.page.url) };
      return { status: 'issue', evidence: tried.length ? `Inspected ${triedText(tried)}: no booking form or known booking widget found` : `No appointment/booking link, form or widget found among ${ctx.internalLinks.length} internal links on the homepage`, pages: [ctx.home.url, ...tried.map((t) => t.page.url)] };
    } },

  { id: 'treatmentPages', label: 'Treatment pages', describe: 'Separate pages describing treatments (implants, whitening, etc.) or a services hub that lists them.',
    async run(ctx) {
      if (ctx.jsRendered) return { status: 'inconclusive', evidence: ctx.jsEvidence };
      const cands = ctx.candidates(TREATMENT_RE, { limit: 20 });
      // Read the services hub first (if any), then another treatment page, so only readable pages count.
      const ordered = [...cands.filter((c) => HUB_RE.test(c.url.pathname + ' ' + c.text)), ...cands.filter((c) => !HUB_RE.test(c.url.pathname + ' ' + c.text))];
      const tried = [], verified = [];
      for (const link of ordered) {
        if (tried.length >= 2) break;
        const page = await ctx.fetchPage(link.url.href);
        tried.push({ link, page });
        if (page.ok && !page.thin) verified.push({ link, page });
      }
      const names = verified.map((v) => fmtLink(v.link)).join(', ');
      if (verified.length >= 2 || (verified.length === 1 && cands.length >= 3)) {
        return { status: 'pass', evidence: `${cands.length} treatment/service link(s) found; read ${verified.length} page(s): ${names}`, pages: tried.map((t) => t.page.url) };
      }
      if (verified.length === 1) return { status: 'info', evidence: `Only one treatment page was found and read: ${names}`, pages: tried.map((t) => t.page.url) };
      const stop = ctx.cannotConclude(tried);
      if (stop) return { ...stop, pages: tried.map((t) => t.page.url) };
      return { status: 'issue', evidence: tried.length ? `Treatment links exist but their pages returned errors: ${tried.map((t) => `${t.link.url.pathname} (${t.page.reason})`).join(', ')}` : `No links to treatment or service pages found among ${ctx.internalLinks.length} internal links`, pages: [ctx.home.url, ...tried.map((t) => t.page.url)] };
    } },

  { id: 'newPatient', label: 'New-patient information', describe: 'A page or section for new patients (first visit, forms, what to expect).',
    async run(ctx) {
      if (ctx.jsRendered) return { status: 'inconclusive', evidence: ctx.jsEvidence };
      const { tried, good } = await ctx.inspect(NEW_PATIENT_RE, { max: 2, accept: (p) => !p.thin && NEW_PATIENT_TEXT_RE.test(`${p.text} ${p.url}`) });
      if (good.length) {
        const g = good[0], same = ctx.sameAsHome(g.page);
        const content = proseMention(mainContentText(g.page.html), NEW_PATIENT_TEXT_RE); // wording in the page's own prose, not its menus
        const strong = !!content && NEW_PATIENT_STRONG_RE.test(`${g.link.text} ${g.link.url.pathname}`) && NEW_PATIENT_STRONG_RE.test(content);
        const confidence = same || !content ? 'low' : strong ? 'high' : 'medium'; // wording found only in navigation is low at most
        const note = same ? ' (the link leads back to the homepage itself, so this is a section of one page)' : !content ? ' (the wording appears only in navigation or menus, not in the page content)' : confidence === 'medium' ? ' (registration or first-visit wording, not an explicit new-patient page)' : '';
        return { status: 'pass', confidence, evidence: `Link ${fmtLink(g.link)} leads to a page about new patients: ${content || snippet(g.page.text, NEW_PATIENT_TEXT_RE) || g.page.url}${note}`, pages: tried.map((t) => t.page.url) };
      }
      const stop = ctx.cannotConclude(tried);
      if (stop) return { ...stop, pages: tried.map((t) => t.page.url) };
      const mention = snippet(ctx.home.text, NEW_PATIENT_TEXT_RE);
      if (mention) return { status: 'info', evidence: `The homepage mentions new patients ("${mention}") but no dedicated new-patient page was found`, pages: [ctx.home.url] };
      return { status: 'issue', evidence: `No new-patient page link found among ${ctx.internalLinks.length} internal links, and no new-patient wording on the homepage`, pages: [ctx.home.url, ...tried.map((t) => t.page.url)] };
    } },

  { id: 'insurance', label: 'Insurance information', describe: 'Information on accepted insurance, payment or financing.',
    async run(ctx) {
      if (ctx.jsRendered) return { status: 'inconclusive', evidence: ctx.jsEvidence };
      const homeHit = snippet(ctx.home.text, INSURANCE_TEXT_RE);
      if (homeHit) return { status: 'pass', confidence: 'high', evidence: `Homepage says: ${homeHit}`, pages: [ctx.home.url] };
      const { tried, good } = await ctx.inspect(INSURANCE_PAGE_RE, { max: 2, accept: (p) => !p.thin && (INSURANCE_TEXT_RE.test(p.text) || /insurance|financing|payment/i.test(p.text)) });
      if (good.length) {
        const g = good[0], same = ctx.sameAsHome(g.page), named = INSURANCE_TEXT_RE.test(g.page.text);
        const confidence = !same && named ? 'high' : 'low'; // a bare word like "payment" or "financing" is weak evidence
        const note = same ? ' (the link leads back to the homepage itself)' : named ? '' : ' (only a generic keyword; no named insurer or "we accept" wording)';
        return { status: 'pass', confidence, evidence: `Link ${fmtLink(g.link)} leads to a page with insurance/payment information: ${snippet(g.page.text, /insurance|financing|payment/i) || g.page.url}${note}`, pages: tried.map((t) => t.page.url) };
      }
      const stop = ctx.cannotConclude(tried);
      if (stop) return { ...stop, pages: tried.map((t) => t.page.url) };
      return { status: 'issue', evidence: tried.length ? `Inspected ${triedText(tried)}: no insurance or payment information found` : `No insurance or payment page link found among ${ctx.internalLinks.length} internal links, and no insurance wording on the homepage`, pages: [ctx.home.url, ...tried.map((t) => t.page.url)] };
    } },
];

// Scoring (conversion points, 35 in total with the shared checks in app/niches.mjs) and advice for each check.
const META = {
  booking: { score: { max: 12, overlap: 'primary' }, advice: { title: 'Add online appointment booking',
    issue: 'No online booking widget or appointment request form was found',
    why: 'Patients often look for appointments outside office hours; booking or requesting online lets them act straight away.',
    improve: 'Add an online booking widget or an appointment request form, linked from the header and the homepage.' } },
  treatmentPages: { score: { max: 8 }, advice: { title: 'Add pages for individual treatments',
    issue: 'No separate treatment pages were found',
    why: 'People look for specific treatments such as implants or whitening; a page for each explains what is offered.',
    improve: 'Add a page for each main treatment with what it involves, who it suits and how to book.' } },
  newPatient: { score: { max: 6 }, advice: { title: 'Add new-patient information',
    issue: 'No new-patient page or section was found',
    why: 'New patients want to know what to expect, what to bring and whether the practice is accepting patients.',
    improve: 'Add a new-patient page covering the first visit, downloadable forms and how to book.' } },
  insurance: { score: { max: 5 }, advice: { title: 'Add insurance and payment information',
    issue: 'No insurance or payment information was found',
    why: 'Cost and insurance are common questions before someone books.',
    improve: 'Add a page or section listing accepted insurers, payment options and financing, where offered.' } },
};
for (const c of dentalChecks) Object.assign(c, META[c.id], { confidence: 'medium' });
