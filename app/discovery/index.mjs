// Discovery provider registry. Add a provider (e.g. OpenStreetMap) by importing it here; select it with
// DISCOVERY_PROVIDER in .env. Only google-places exists today.
import { provider as googlePlaces } from './google-places.mjs';

export { COUNTRIES } from './countries.mjs';

const PROVIDERS = { [googlePlaces.id]: googlePlaces };

export function getProvider(id = googlePlaces.id) {
  const p = PROVIDERS[id];
  if (!p) throw new Error(`Unknown DISCOVERY_PROVIDER "${id}". Available: ${Object.keys(PROVIDERS).join(', ')}`);
  return p;
}
