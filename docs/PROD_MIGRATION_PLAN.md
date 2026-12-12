# ServiceHub — Production Data Migration Plan (no execution yet)

Hosted Supabase stays live until approved cutover. Nothing here runs during
the staging deployment.

## Inventory needed from Jhing

- Supabase project dashboard/service-role export access for:
  - `auth.users` dump (id, email, encrypted_password, email_confirmed_at,
    raw_user_meta_data, created_at) — service-role or dashboard export.
  - All `public.*` tables (21) — `pg_dump` of the public schema data.
  - Storage objects: `booking-photos`, `kyc-documents`,
    `provider-documents`, `service-images` (S3 API endpoint + keys).
- Row counts per table + object counts/sizes per bucket for verification.

## Passwords / identities

GoTrue stores `encrypted_password` as bcrypt (`$2a$10$…`). The new
`users.password_hash` is bcrypt-compatible → **hashes migrate verbatim; no
password reset required** for email/password users. Google-OAuth-only
accounts have no password → keep OAuth sign-in or force one reset at first
login (decision point). Preserve `auth.users.id` → `users.id` 1:1 so all FK
references (bookings, providers, messages…) migrate by direct copy.

## Rehearsal

1. Export auth.users + public data + storage objects (staging copy).
2. Load into a fresh `servicehub-pgdata` on VPS; run count/diff checks:
   per-table row counts, FK spot-checks, bucket object counts, file sizes.
3. Login test with 3 real (non-sensitive) accounts incl. one OAuth user.
4. Time the export→import to size the cutover window.

## Cutover (requires approval)

1. Announce window; set hosted app to read-only/maintenance.
2. Final delta export (incremental bookings/messages since rehearsal).
3. Import delta → verify counts → flip `EXPO_PUBLIC_API_BASE` + DNS.
4. Monitor; keep hosted Supabase untouched for N days as rollback.

## Rollback

Hosted project is never modified → rollback = repoint clients/DNS back to
Supabase. VPS data discarded or kept as archive.

## Out of scope for first staging deploy

Migrations of live data, storage object imports, DNS/TLS, public listeners.
