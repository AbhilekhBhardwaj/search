// Zero-dependency lint: syntax-checks every JavaScript file with `node --check`, then scans app/ and public/ for
// patterns this project bans (unsafe DOM writes, eval, inline scripts/handlers, and features it must not have).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const walk = (dir) => readdirSync(dir).flatMap((n) => {
  if (['node_modules', 'data', '.git'].includes(n)) return [];
  const p = path.join(dir, n);
  return statSync(p).isDirectory() ? walk(p) : [p];
});
const rel = (p) => path.relative(root, p).split(path.sep).join('/');
const files = walk(root);
const js = files.filter((f) => /\.(mjs|js)$/.test(f));
const problems = [];

for (const f of js) {
  const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
  if (r.status !== 0) problems.push(`${rel(f)}: syntax error\n${r.stderr.trim()}`);
}

// [pattern, why, applies to]
const BANNED = [
  [/\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write\(/, 'unsafe HTML injection (lead data is untrusted; use textContent)', /^(app|public)\//],
  [/\beval\(|new Function\(/, 'dynamic code execution', /^(app|public|lead-screener)/],
  [/<script(?![^>]*\bsrc=)[^>]*>/i, 'inline script (blocked by the content-security-policy)', /^public\/.*\.html$/],
  [/\son[a-z]+\s*=\s*["']/i, 'inline event handler (blocked by the content-security-policy)', /^public\/.*\.html$/],
  [/\b(nodemailer|sendgrid|mailgun|smtp)\b|sendMail\(/i, 'sending email is out of scope', /^(app|public)\//],
  [/\b(openai|anthropic|api\.openai\.com|generativelanguage)\b/i, 'AI APIs are out of scope', /^(app|public)\//],
  [/\bstripe\b|paypal|checkout\.session/i, 'payments are out of scope', /^(app|public)\//],
  // app/env.mjs is exempt: it only lists the old CRM key name so that it is redacted from logs if it is ever set.
  [/supabase|SERVICE_ROLE_KEY|\/rest\/v1\//i, 'the separate CRM must not be connected', /^(app\/(?!env\.mjs)|public\/)/],
];
for (const f of files.filter((x) => /\.(mjs|js|html|css)$/.test(x))) {
  const name = rel(f);
  const text = readFileSync(f, 'utf8');
  for (const [re, why, scope] of BANNED) {
    if (!scope.test(name)) continue;
    text.split('\n').forEach((line, i) => { if (re.test(line)) problems.push(`${name}:${i + 1}: ${why}: ${line.trim().slice(0, 100)}`); });
  }
}

if (problems.length) { console.error(problems.join('\n')); console.error(`\nlint: ${problems.length} problem(s)`); process.exit(1); }
console.log(`lint: ${js.length} JavaScript files parsed, banned-pattern scan clean`);
