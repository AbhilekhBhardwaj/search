# lead-screener

Scores small-business websites by how much a redesign could help them. You provide the URLs in a CSV; the tool writes a scored CSV, highest opportunity first.

## Install

Needs Node 18 or newer. There are no npm dependencies. From this folder:

```powershell
npm install -g .
```

This adds a `lead-screener` command. You can also skip the install and run `node lead-screener.mjs` directly.

## Get a free PageSpeed Insights API key

1. Go to https://console.cloud.google.com/ and create (or pick) a project.
2. Open **APIs & Services → Library**, search for **PageSpeed Insights API** and click **Enable**.
3. Open **APIs & Services → Credentials → Create credentials → API key**, then copy the key.
4. Optional: click the key and, under **API restrictions**, limit it to the PageSpeed Insights API.

The free quota is plenty for a few hundred sites a day.

## Set PSI_API_KEY in PowerShell (Windows)

For the current PowerShell window only, which is the safest option:

```powershell
$env:PSI_API_KEY = "paste-your-key-here"
```

To keep it for future windows, saved in your Windows user environment and not in any file:

```powershell
[Environment]::SetEnvironmentVariable("PSI_API_KEY", "paste-your-key-here", "User")
```

Then open a new PowerShell window. The tool only reads the key from this environment variable. It never writes the key to the CSV, the console or any file, and `.gitignore` excludes `.env` files. Don't put the key in `leads.csv` or in the script.

If the key isn't set, the tool still runs. `mobile_speed` comes out as `unavailable` and speed isn't scored.

## Run it

Input CSV, with the columns in any order (other columns are ignored):

```csv
business_name,website_url
Joe's Plumbing,joesplumbing.com
Acme Dental,https://acmedental.net
```

```powershell
lead-screener leads.csv
```

Or, without installing:

```powershell
node lead-screener.mjs leads.csv
```

The results go to `leads-scored.csv`. To use a different name, pass it as the second argument: `lead-screener leads.csv out.csv`. The tool checks 5 sites at a time and pauses between requests. 100 sites take roughly 5–10 minutes. Progress and any per-site errors print to the console.

## Output columns

| Column | Meaning |
|---|---|
| `business_name` | From your input. |
| `website_url` | From your input. |
| `opportunity_score` | 0–100. Higher means more problems a redesign would fix. Blank if the site couldn't be checked. |
| `mobile_speed` | Google PageSpeed mobile performance score (0–100), or `unavailable` if there's no key or the API failed. |
| `has_https` | `yes` if the site ends up on an `https://` address. |
| `has_viewport` | `yes` if the page has a `<meta name="viewport">` tag, which most mobile-friendly sites have. |
| `has_tel_link` | `yes` if there's a tap-to-call `tel:` link. |
| `builder` | Wix, Squarespace, GoDaddy, Weebly, or WordPress (with its theme name when it can be found). Blank if unknown. |
| `copyright_year` | The newest year next to ©/Copyright, footer first. A year printed by JavaScript counts as the current year. |
| `email_found` | Addresses on the site's own domain, found in `mailto:` links or visible text on the homepage, `/contact`, `/contact-us` or `/about`. Several are separated by `; `. |
| `email_type` | `generic` for role mailboxes (info@, contact@, hello@, sales@ and so on), otherwise `personal`. Same order as `email_found`. |
| `source_page` | The page each address was found on, marked `(footer)` for the homepage footer. Same order as `email_found`. |
| `reasons` | A short phrase you can reuse in outreach, for example `mobile speed 34, no tap to call, copyright 2016, built on Wix`. |

## Scoring

| Signal | Points |
|---|---|
| Mobile speed under 50 / 50–69 | 25 / 12 |
| No viewport tag | 20 |
| No tap-to-call link | 20 |
| No HTTPS | 15 |
| Copyright year 2+ years old | 10 |
| No-code builder (Wix, Squarespace, GoDaddy, Weebly) | 10 |

The maximum is 100. You can change the points in `WEIGHTS` at the top of `lead-screener.mjs`.

## Polite crawling and email rules

- The tool reads `robots.txt` for every site before fetching anything and follows it. A `User-agent: LeadScreener` group takes priority over `*`. If the homepage is disallowed, the site isn't checked.
- It sends one request at a time per site, at least 1 second apart, or the site's `Crawl-delay` up to 30 seconds. There's also a pause between sites.
- It reads only public pages, with no logins and no forms. It doesn't scrape Google Maps or any search engine.
- Emails are never guessed or generated. It drops addresses on other domains (Gmail, wix.com, sentry.io and similar), `noreply@` addresses, addresses that only appear inside scripts, and obfuscated ones like "info [at] acme".
- Dead or blocked sites: if the URL has no scheme, it tries `https://` and then `http://`. If both fail, the row goes to the bottom with `not checked` in `reasons`.
- PageSpeed rate limits (429) and server errors are retried up to 4 times with backoff.

---

# Lead Finder (web app)

A local internal dashboard built on top of the screener above. It discovers independent plumbing/HVAC businesses with the Google Places API, analyses their websites using the functions in `lead-screener.mjs`, scores them and lets you track and export leads. It never writes or sends emails.

```powershell
copy .env.example .env      # then add your keys (the file is gitignored)
npm run app                 # http://localhost:3210  (localhost only)
npm test
```

## Costs and limits (verified against Google's pricing page, December 2026)

| Service | Used for | Free allowance |
|---|---|---|
| Places API (New), Text Search | Finding businesses, website, phone, rating, review count | The fields we request fall in the **Enterprise** SKU: **1,000 free requests/month**. One search = 1–2 requests per trade (max 4 for "Both"). The app counts requests and stops at `PLACES_MONTHLY_CAP` (default 900). Needs a Google Cloud project with the API enabled; billing may need to be attached to the project, so set a budget alert. |
| PageSpeed Insights | Mobile performance | Free API key. Results are cached per domain for 7 days. Quota numbers were not confirmed from Google's docs; check your console. Without a key, speed shows "unavailable". |
| Supabase (optional) | "Save to CRM" | Uses your existing CRM project. Run `migrations/001_crm_niche_plumbing_hvac.sql` first. |

Everything else (analysis, scoring, recommendations, storage in `data/store.json`, CSV) runs locally for free.

## What it does not do

- Owner replies to reviews are not available from the Places API, so they are not used or scored.
- Checks read the homepage HTML as served. JavaScript-rendered sites are marked "inconclusive" instead of being flagged. Mobile navigation usability is reported as informational only.
- Chain filtering is name-based and best-effort.
- The opportunity score ranks measured issues plus reputation and contactability. It is not a purchase prediction.
