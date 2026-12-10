// Local JSON file store (free, no database needed). Leads are keyed by Google place id, which also dedupes
// repeat searches. Your own fields (saved, status, notes, dates) survive re-discovery.
//
// Files (next to each other, in data/ by default):
//   store.json  leads, PageSpeed cache. Versioned (schemaVersion). Written shortly after a change and on exit.
//   usage.json  Places request counters. Written SYNCHRONOUSLY (and fsynced) before every billed request, and kept in
//               its own file so losing or resetting store.json can never reset the usage counters.
import { mkdirSync, readFileSync, existsSync, renameSync, openSync, writeSync, fsyncSync, closeSync, copyFileSync, constants } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { legacyTrades } from './niches.mjs';

export const SCHEMA_VERSION = 3;
export const STATUSES = ['New', 'Contacted', 'Interested', 'Won', 'Lost'];
// Schema v3 replaced the old seven statuses. The original value is kept on the lead as `legacyStatus`.
export const LEGACY_STATUS_MAP = { 'Not Contacted': 'New', Emailed: 'Contacted', Replied: 'Contacted', 'Call Booked': 'Interested', Quoted: 'Interested', Won: 'Won', Lost: 'Lost' };
export const migrateStatus = (s) => (STATUSES.includes(s) ? s : LEGACY_STATUS_MAP[s] || 'New');
const PSI_TTL_MS = 7 * 24 * 3600 * 1000;
export const ANALYSIS_TTL_MS = 7 * 24 * 3600 * 1000;
const USER_FIELDS = ['saved', 'status', 'legacyStatus', 'notes', 'outreachDate', 'nextFollowUp', 'crmId', 'discoveredAt']; // crmId: kept from older versions, no longer used

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const TRANSIENT = new Set(['EPERM', 'EBUSY', 'EACCES']); // Windows: another process (virus scanner, indexer) has the file open

// Renames can fail briefly on Windows while a scanner holds the target open. Retry for up to ~1s, then give up (fail closed).
export function renameWithRetry(from, to, rename = renameSync, sleep = sleepSync) {
  for (let attempt = 0; ; attempt++) {
    try { return rename(from, to); }
    catch (err) {
      if (!TRANSIENT.has(err.code) || attempt >= 14) throw err;
      sleep(Math.min(5 * 2 ** attempt, 100));
    }
  }
}

// Write to a temp file, fsync it, then rename over the target, so a crash leaves either the old or the new file.
function writeAtomicSync(file, text) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  const fd = openSync(tmp, 'w');
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  renameWithRetry(tmp, file);
}

function readJson(file, what, hint) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (err) { throw new Error(`Could not read ${what} (${file}): ${err.message}. ${hint}`); }
}

const assocKey = (a) => `${a.niche}/${a.category}`;
export function mergeAssociations(...lists) {
  const m = new Map();
  for (const list of lists) for (const a of list || []) m.set(assocKey(a), { niche: a.niche, category: a.category });
  return [...m.values()];
}

// Upgrades an old store object in memory. Never drops data: unknown fields are kept.
//   v1 (no schemaVersion): leads had `trades` only, score/analysis were overwritten in place, usage lived in store.json.
//   v2: leads have `associations` and `history`; usage is in usage.json.
//   v3: statuses are New/Contacted/Interested/Won/Lost; the previous value is kept in `legacyStatus`.
export function migrateStore(data) {
  const from = data.schemaVersion ?? 1;
  if (from > SCHEMA_VERSION) throw new Error(`store.json is schema version ${from}, newer than this app understands (${SCHEMA_VERSION}). Update the app instead of opening it with an older one.`);
  const out = { ...data, leads: { ...(data.leads || {}) }, psi: data.psi || {} };
  if (from < 2) {
    for (const [id, l] of Object.entries(out.leads)) {
      out.leads[id] = {
        ...l,
        associations: l.associations || (l.trades || []).map((category) => ({ niche: 'plumbing_hvac', category })),
        history: l.history || [],
      };
    }
  }
  if (from < 3) {
    for (const [id, l] of Object.entries(out.leads)) {
      const status = migrateStatus(l.status);
      out.leads[id] = { ...l, status, ...(l.status !== undefined && l.status !== status ? { legacyStatus: l.status } : {}) };
    }
  }
  out.schemaVersion = SCHEMA_VERSION;
  return { data: out, from };
}

const sameJson = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// If the analysis time, score or recommendations changed, the previous result is archived first.
const snapshotNeeded = (prev, next) =>
  (prev.analysis || prev.score) && !(sameJson(prev.analysis?.checkedAt, next.analysis?.checkedAt) && sameJson(prev.score, next.score) && sameJson(prev.recommendations, next.recommendations));

const snapshotOf = (l) => structuredClone({
  recordedAt: l.updatedAt || l.analysis?.checkedAt || null,   // when this result was produced
  supersededAt: new Date().toISOString(),                      // when a newer one replaced it
  analysisAt: l.analysis?.checkedAt ?? null,
  analysis: l.analysis ?? null, score: l.score ?? null, recommendations: l.recommendations ?? null,
  inputs: { rating: l.rating ?? null, reviewCount: l.reviewCount ?? null, website: l.website ?? null, phone: l.phone ?? null },
});

// True only for a real calendar date written as YYYY-MM-DD (rejects 2026-02-31, 2026-13-01, 2025-02-29).
export function isCalendarDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

export function createStore(file = fileURLToPath(new URL('../data/store.json', import.meta.url))) {
  const usageFile = path.join(path.dirname(file), 'usage.json');
  let data = { schemaVersion: SCHEMA_VERSION, leads: {}, psi: {} };
  let legacyUsage = null;

  if (existsSync(file)) {
    const raw = readJson(file, 'the lead store', 'Fix or delete it to continue.');
    const { data: migrated, from } = migrateStore(raw);
    data = migrated;
    if (from < SCHEMA_VERSION) {
      // Keep an untouched copy of the old file before the first rewrite. Never overwritten if it already exists.
      try { copyFileSync(file, `${file}.v${from}.bak`, constants.COPYFILE_EXCL); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      legacyUsage = { months: raw.usage || {}, days: raw.usageDaily || {} };
      delete data.usage; delete data.usageDaily;
      writeAtomicSync(file, JSON.stringify(data, null, 2));
    }
  }

  // Usage counters. A damaged usage file is an error, not a reset: guessing zero could allow unexpected billing.
  let usage = { schemaVersion: 1, months: {}, days: {} };
  if (existsSync(usageFile)) {
    const u = readJson(usageFile, 'the usage counters', 'The app will not start without it. If you delete it, usage resets to zero, so first check your usage in the Google Cloud console.');
    usage = { schemaVersion: 1, months: u.months || {}, days: u.days || {} };
  }
  if (legacyUsage) { // fold counters from an old store.json in, keeping the larger value
    for (const [k, v] of Object.entries(legacyUsage.months)) usage.months[k] = Math.max(usage.months[k] || 0, Number(v) || 0);
    for (const [k, v] of Object.entries(legacyUsage.days)) usage.days[k] = Math.max(usage.days[k] || 0, Number(v) || 0);
    writeAtomicSync(usageFile, JSON.stringify(usage, null, 2));
  }

  let timer = null;
  const flush = () => { clearTimeout(timer); writeAtomicSync(file, JSON.stringify({ ...data, schemaVersion: SCHEMA_VERSION }, null, 2)); };
  const persist = () => { clearTimeout(timer); timer = setTimeout(() => { try { flush(); } catch (e) { console.error('Could not save leads:', e.message); } }, 200); };
  const month = () => new Date().toISOString().slice(0, 7);
  const day = () => new Date().toISOString().slice(0, 10);

  return {
    flush,
    get: (id) => data.leads[id] || null,
    all: () => Object.values(data.leads),
    upsert(lead) {
      const prev = data.leads[lead.id];
      const merged = { saved: false, status: 'New', notes: '', outreachDate: null, nextFollowUp: null, discoveredAt: new Date().toISOString(), history: [], ...lead };
      if (prev) {
        for (const k of USER_FIELDS) if (prev[k] !== undefined) merged[k] = prev[k];
        // Earlier analyses are archived, never overwritten; the newest stays on the lead itself.
        merged.history = [...(prev.history || [])];
        if (snapshotNeeded(prev, merged)) merged.history.push(snapshotOf(prev));
      }
      // Earlier niche/category associations are never lost.
      merged.associations = mergeAssociations(prev?.associations, lead.associations);
      merged.trades = legacyTrades(merged.associations); // legacy field for the current UI/CSV
      data.leads[lead.id] = merged;
      persist();
      return merged;
    },
    // Tracking fields only. The whole patch is validated first and applied only if every field is valid, so a rejected
    // update leaves the stored lead exactly as it was. Types are checked, not coerced.
    update(id, patch) {
      const l = data.leads[id];
      if (!l) return null;
      const bad = (message) => Object.assign(new Error(message), { status: 400 });
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw bad('Update must be a JSON object');
      if ('saved' in patch && typeof patch.saved !== 'boolean') throw bad('saved must be true or false');
      if ('status' in patch && (typeof patch.status !== 'string' || !STATUSES.includes(patch.status))) throw bad('Unknown status');
      if ('notes' in patch && typeof patch.notes !== 'string') throw bad('notes must be text');
      for (const k of ['outreachDate', 'nextFollowUp']) {
        if (!(k in patch)) continue;
        const v = patch[k];
        if (v === null || v === '') continue; // clears the date
        if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw bad('Dates must be YYYY-MM-DD');
        if (!isCalendarDate(v)) throw bad(`${v} is not a real calendar date`);
      }
      // ---- all fields valid: apply ----
      if ('saved' in patch) l.saved = patch.saved;
      if ('status' in patch) {
        l.status = patch.status;
        if (patch.status === 'Contacted' && !l.outreachDate) l.outreachDate = new Date().toISOString().slice(0, 10);
        if (patch.status !== 'New') l.saved = true; // tracking implies saving
      }
      for (const k of ['outreachDate', 'nextFollowUp']) if (k in patch) l[k] = patch[k] || null;
      if ('notes' in patch) l.notes = patch.notes.slice(0, 4000);
      persist();
      return l;
    },
    // Analysis history is append-only: it is only ever extended by upsert() and is handed out as a copy.
    history: (id) => (data.leads[id] ? structuredClone(data.leads[id].history || []) : null),
    psiCache: {
      get(host) { const h = data.psi[host]; return h && Date.now() - Date.parse(h.at) < PSI_TTL_MS ? h : null; },
      set(host, v) { data.psi[host] = v; persist(); },
    },
    placesUsage: () => usage.months[month()] || 0,
    placesUsageDay: () => usage.days[day()] || 0,
    // Persisted to disk (fsync) BEFORE this returns, and therefore before the request is sent. If the write fails
    // this throws, the request is not sent and nothing is counted: fail closed, never undercount.
    countPlacesRequest() {
      const m = month(), d = day();
      const next = { ...usage, months: { ...usage.months, [m]: (usage.months[m] || 0) + 1 }, days: { ...usage.days, [d]: (usage.days[d] || 0) + 1 } };
      for (const k of Object.keys(next.days).sort().slice(0, -40)) delete next.days[k]; // keep ~40 days
      try { writeAtomicSync(usageFile, JSON.stringify(next, null, 2)); }
      catch (err) { throw new Error(`Could not save the usage counter, so the request was not sent (${err.code || err.message}).`); }
      usage = next;
    },
  };
}
