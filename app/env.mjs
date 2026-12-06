// Tiny .env loader (no dependencies). Real environment variables win over the file. .env is gitignored.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function loadEnv() {
  try {
    const text = readFileSync(fileURLToPath(new URL('../.env', import.meta.url)), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
      if (!m || line.trim().startsWith('#')) continue;
      const v = m[2].replace(/^(['"])(.*)\1$/, '$2');
      if (process.env[m[1]] === undefined) process.env[m[1]] = v;
    }
  } catch { /* no .env file: fine */ }
}

// Secrets must never reach logs, API responses, saved files or error messages. Replaces any configured secret value.
const SECRET_NAMES = ['GOOGLE_PLACES_API_KEY', 'PSI_API_KEY', 'SUPABASE_SERVICE_ROLE_KEY'];
export function redactSecrets(text, env = process.env) {
  let out = String(text ?? '');
  for (const n of SECRET_NAMES) { const v = env[n]; if (v && v.length >= 4) out = out.split(v).join(`[${n}]`); }
  return out;
}
