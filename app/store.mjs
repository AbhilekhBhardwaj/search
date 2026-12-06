// Local JSON file store (free, no database needed). Leads are keyed by Google place id, which also dedupes
// repeat searches. Your own fields (saved, status, notes, dates) survive re-discovery.
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const STATUSES = ['Not Contacted', 'Emailed', 'Replied', 'Call Booked', 'Quoted', 'Won', 'Lost']; // same as the CRM
const PSI_TTL_MS = 7 * 24 * 3600 * 1000;
export const ANALYSIS_TTL_MS = 7 * 24 * 3600 * 1000;
const USER_FIELDS = ['saved', 'status', 'notes', 'outreachDate', 'nextFollowUp', 'crmId', 'discoveredAt'];

export function createStore(file = fileURLToPath(new URL('../data/store.json', import.meta.url))) {
  let data = { leads: {}, psi: {}, usage: {}, usageDaily: {} };
  if (existsSync(file)) {
    try { data = { leads: {}, psi: {}, usage: {}, usageDaily: {}, ...JSON.parse(readFileSync(file, 'utf8')) }; }
    catch (err) { throw new Error(`Could not read ${file}: ${err.message}. Fix or delete it to continue.`); }
  }
  let timer = null;
  const flush = () => {
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    renameSync(tmp, file);
  };
  const persist = () => { clearTimeout(timer); timer = setTimeout(flush, 200); };
  const month = () => new Date().toISOString().slice(0, 7);
  const day = () => new Date().toISOString().slice(0, 10);

  return {
    flush,
    get: (id) => data.leads[id] || null,
    all: () => Object.values(data.leads),
    upsert(lead) {
      const prev = data.leads[lead.id];
      const merged = { saved: false, status: 'Not Contacted', notes: '', outreachDate: null, nextFollowUp: null, crmId: null, discoveredAt: new Date().toISOString(), ...lead };
      if (prev) for (const k of USER_FIELDS) if (prev[k] !== undefined) merged[k] = prev[k];
      data.leads[lead.id] = merged;
      persist();
      return merged;
    },
    update(id, patch) {
      const l = data.leads[id];
      if (!l) return null;
      if ('saved' in patch) l.saved = !!patch.saved;
      if ('status' in patch) {
        if (!STATUSES.includes(patch.status)) throw new Error('Unknown status');
        l.status = patch.status;
        if (patch.status === 'Emailed' && !l.outreachDate) l.outreachDate = new Date().toISOString().slice(0, 10);
        if (patch.status !== 'Not Contacted') l.saved = true; // tracking implies saving
      }
      for (const k of ['outreachDate', 'nextFollowUp']) {
        if (k in patch) {
          if (patch[k] && !/^\d{4}-\d{2}-\d{2}$/.test(patch[k])) throw new Error('Dates must be YYYY-MM-DD');
          l[k] = patch[k] || null;
        }
      }
      if ('notes' in patch) l.notes = String(patch.notes).slice(0, 4000);
      persist();
      return l;
    },
    setCrmId(id, crmId) { if (data.leads[id]) { data.leads[id].crmId = crmId; persist(); } },
    psiCache: {
      get(host) { const h = data.psi[host]; return h && Date.now() - Date.parse(h.at) < PSI_TTL_MS ? h : null; },
      set(host, v) { data.psi[host] = v; persist(); },
    },
    placesUsage: () => data.usage[month()] || 0,
    placesUsageDay: () => data.usageDaily[day()] || 0,
    countPlacesRequest() {
      data.usage[month()] = (data.usage[month()] || 0) + 1;
      data.usageDaily[day()] = (data.usageDaily[day()] || 0) + 1;
      for (const d of Object.keys(data.usageDaily).sort().slice(0, -40)) delete data.usageDaily[d]; // keep ~40 days
      persist();
    },
  };
}
