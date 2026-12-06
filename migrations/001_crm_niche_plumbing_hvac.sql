-- Run once in the Novaforge CRM's Supabase SQL editor BEFORE using "Save to CRM" in the Lead Finder.
-- Additive only: existing niches, rows and policies are untouched.
-- (Postgres cannot use a new enum value in the same transaction that adds it, so run this on its own.)
alter type niche add value if not exists 'Plumbing';
alter type niche add value if not exists 'HVAC';
