// Optional push of a saved lead into the existing Novaforge CRM (Supabase "leads" table) via the REST API.
// The service-role key stays on the server. Nothing is sent unless you click "Save to CRM".
// Requires migrations/001_crm_niche_plumbing_hvac.sql to have been run in the CRM's Supabase project.
const TIMEOUT_MS = 15_000;

export function crmConfigured(env) { return !!(env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY); }

export async function pushToCrm(lead, env) {
  if (!crmConfigured(env)) throw Object.assign(new Error('CRM is not configured (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY).'), { status: 400 });
  const base = env.SUPABASE_URL.replace(/\/$/, '');
  const headers = { apikey: env.SUPABASE_SERVICE_ROLE_KEY, authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, 'content-type': 'application/json' };
  const call = async (url, init) => {
    const res = await fetch(url, { ...init, headers: { ...headers, ...(init?.headers || {}) }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`CRM ${res.status}: ${body?.message || res.statusText}`.split(env.SUPABASE_SERVICE_ROLE_KEY).join('[key]'));
    return body;
  };

  // Avoid duplicates: same website, else same business name + city.
  const q = encodeURIComponent;
  const byWebsite = lead.website ? await call(`${base}/rest/v1/leads?select=id&website_url=eq.${q(lead.website)}&limit=1`) : [];
  const byName = byWebsite.length ? byWebsite : await call(`${base}/rest/v1/leads?select=id&business_name=eq.${q(lead.name)}&city=eq.${q(lead.city)}&limit=1`);
  if (byName.length) return { id: byName[0].id, duplicate: true };

  const reasons = Object.values(lead.score?.categories || {}).flatMap((c) => c.reasons.filter((r) => r.points > 0).map((r) => `+${r.points} ${r.text}`));
  const notes = [
    `Lead Finder score ${lead.score?.total}/100 (${lead.score?.band}) — a ranking of measured issues, not a purchase prediction.`,
    `Address: ${lead.address}`, lead.rating != null ? `Google: ${lead.rating} (${lead.reviewCount} reviews)` : null,
    lead.mapsUrl ? `Maps: ${lead.mapsUrl}` : null,
    lead.analysis?.emails?.[0] ? `Email source: ${lead.analysis.emails[0].sourceUrl}` : null,
    reasons.length ? `Reasons: ${reasons.join('; ')}` : null,
    lead.notes || null,
  ].filter(Boolean).join('\n');
  const niche = lead.trades?.length > 1 ? 'Plumbing' : lead.trades?.[0] === 'hvac' ? 'HVAC' : 'Plumbing';
  const body = await call(`${base}/rest/v1/leads`, {
    method: 'POST', headers: { prefer: 'return=representation' },
    body: JSON.stringify({
      business_name: lead.name, niche, city: lead.city, contact_email: lead.analysis?.emails?.[0]?.email || null,
      phone: lead.phone, website_url: lead.website, status: lead.status, last_contacted_date: lead.outreachDate,
      next_followup_date: lead.nextFollowUp, notes,
    }),
  });
  return { id: body[0].id, duplicate: false };
}
