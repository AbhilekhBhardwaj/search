// Explainable opportunity score (0-100). It ranks how many improvable, measured issues a lead has plus how
// established and reachable the business is. It is NOT a prediction of whether the business will buy.
export const WEIGHTS = { mobile: 25, conversion: 25, technical: 15, reputation: 20, contactability: 15 };
export const CATEGORY_LABELS = {
  mobile: 'Mobile experience', conversion: 'Conversion issues', technical: 'Technical performance',
  reputation: 'Business reputation', contactability: 'Contactability',
};
export const HIGH_THRESHOLD = 60;
export const MEDIUM_THRESHOLD = 35;

export function scoreLead(lead) {
  const cats = Object.fromEntries(Object.keys(WEIGHTS).map((k) => [k, { max: WEIGHTS[k], points: 0, reasons: [] }]));
  const add = (cat, pts, text) => { cats[cat].points += pts; cats[cat].reasons.push({ points: pts, text }); };
  const note = (cat, text) => cats[cat].reasons.push({ points: 0, text });
  const an = lead.analysis;
  const c = an?.checks || {};

  if (!lead.website) {
    add('conversion', 25, lead.listedProfileUrl
      ? 'Google lists a social/directory page instead of its own website'
      : 'No website listed on the Google Business Profile (a site may exist elsewhere)');
    note('mobile', 'Not scored: no website to check');
    note('technical', 'Not scored: no website to check');
  } else if (!an?.checked) {
    for (const k of ['mobile', 'conversion', 'technical']) note(k, `Not scored: website not analysed (${an?.reason || 'no analysis yet'})`);
  } else {
    const issue = (k) => c[k]?.status === 'issue';
    if (issue('viewport')) add('mobile', 15, c.viewport.evidence);
    if (issue('telLink')) add('mobile', 10, c.telLink.evidence);
    for (const k of ['telLink']) if (c[k]?.status === 'inconclusive') note('mobile', `${k}: inconclusive (${c[k].evidence})`);

    if (issue('quoteForm')) add('conversion', 10, c.quoteForm.evidence);
    if (issue('cta')) add('conversion', 10, c.cta.evidence);
    if (issue('contactVisibility')) add('conversion', 5, c.contactVisibility.evidence);
    for (const k of ['quoteForm', 'cta', 'contactVisibility']) if (c[k]?.status === 'inconclusive') note('conversion', `${k}: inconclusive (${c[k].evidence})`);

    const s = c.speed;
    if (!s || s.status === 'unavailable') note('technical', `Speed not scored: ${s?.evidence || 'not measured'}`);
    else if (s.value < 50) add('technical', 10, s.evidence);
    else if (s.value < 70) add('technical', 5, s.evidence);
    if (issue('https')) add('technical', 8, c.https.evidence);
    if (issue('brokenLinks')) add('technical', 4, c.brokenLinks.evidence);
    if (issue('copyright')) add('technical', 3, c.copyright.evidence);
  }

  if (lead.rating != null && lead.rating >= 4.3) {
    add('reputation', Math.min(10, Math.round(6 + ((lead.rating - 4.3) / 0.7) * 4)), `Google rating ${lead.rating} (4.3+ counts as established)`);
  }
  if (lead.reviewCount >= 30) {
    add('reputation', 5 + Math.min(5, Math.round((Math.log10(lead.reviewCount / 30) / Math.log10(100 / 30)) * 5)), `${lead.reviewCount} Google reviews (30+ counts as established)`);
  }
  note('reputation', 'Owner replies to reviews are not available from the Places API, so they are not scored');

  const emails = an?.emails || [];
  if (emails.length) add('contactability', 10, `Public email found: ${emails[0].email} (source: ${emails[0].sourceUrl})`);
  else note('contactability', 'No public email found on the homepage, /contact or /about');
  if (lead.phone) add('contactability', 3, `Phone number listed: ${lead.phone}`);
  if (lead.website) add('contactability', 2, 'Website listed');

  let total = 0;
  for (const k of Object.keys(cats)) { cats[k].points = Math.min(cats[k].points, cats[k].max); total += cats[k].points; }
  const band = total >= HIGH_THRESHOLD ? 'high' : total >= MEDIUM_THRESHOLD ? 'medium' : 'low';
  return { total, band, categories: cats };
}
