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
