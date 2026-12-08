// Lookup of check definitions by scope ('universal' or a niche id). Scoring and recommendations use this so the
// definitions in app/checks/*.mjs stay the single source of truth.
import { NICHES } from '../niches.mjs';
import { UNIVERSAL_CHECKS, WEBSITE_PRESENCE } from './universal.mjs';

export function findCheck(scope, id) {
  if (scope === 'universal') return id === WEBSITE_PRESENCE.id ? WEBSITE_PRESENCE : UNIVERSAL_CHECKS.find((c) => c.id === id) || null;
  return NICHES[scope]?.checks.find((c) => c.id === id) || null;
}
