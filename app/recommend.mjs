// Rule-based recommendations. Each one is tied to a recorded observation (its evidence); no AI, no guesses.
export function recommend(lead) {
  const recs = [];
  const an = lead.analysis;
  const push = (title, action, evidence) => recs.push({ title, action, evidence });
  if (!lead.website) {
    push('Create a dedicated website',
      'Publish a simple mobile-friendly site with services, service area, phone number and a quote request form, then link it from the Google Business Profile.',
      lead.listedProfileUrl ? `Google lists ${lead.listedProfileUrl} instead of its own site` : 'No website on the Google listing');
    return recs;
  }
  if (!an?.checked) return recs;
  const c = an.checks;
  const is = (k) => c[k]?.status === 'issue';
  if (is('viewport')) push('Make the site mobile-responsive', 'Add a viewport meta tag and responsive layout so the page fits phone screens.', c.viewport.evidence);
  if (is('telLink')) push('Add tap-to-call', 'Turn the phone number into a tel: link, ideally in a sticky header or button for mobile visitors.', c.telLink.evidence);
  if (is('contactVisibility')) push('Show the phone number in the header', 'Put the phone number (and a call button on mobile) at the top of every page.', c.contactVisibility.evidence);
  if (is('cta')) push('Add a clear call-to-action above the fold', 'Add a prominent button such as "Get a free quote" or "Call now" in the header and hero area.', c.cta.evidence);
  if (is('quoteForm')) push('Add a short quote-request form', 'Add a 3-5 field form (name, phone, issue, address) so visitors can request service without calling.', c.quoteForm.evidence);
  if (c.speed?.value != null && c.speed.value < 70) push('Improve mobile load speed', 'Compress and resize images, defer non-essential scripts and review hosting/caching, then re-test with PageSpeed Insights.', c.speed.evidence);
  if (is('https')) push('Serve the site over HTTPS', 'Install an SSL certificate and redirect all HTTP URLs to HTTPS.', c.https.evidence);
  if (is('brokenLinks')) push('Fix broken links', 'Repair or redirect the failing internal links so visitors do not hit error pages.', c.brokenLinks.evidence);
  if (is('copyright')) push('Refresh outdated footer details', 'Update the copyright year and review the rest of the footer content.', c.copyright.evidence);
  return recs;
}
