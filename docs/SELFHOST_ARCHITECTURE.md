# ServiceHub — Self-hosted VPS Architecture & Migration Sequence

Target: the existing Ubuntu VPS (`yellow-crocodile-28472`), sharing the box
with PT-on-WoC-Engine. Everything under Compose project `servicehub` —
own network, volumes, credentials. Nothing touches `/opt/ptwoc`.

## Topology

```
servicehub net (bridge, project-scoped)
├── servicehub-web    nginx static export        127.0.0.1:8090 (loopback)
├── servicehub-api    Node 22 + Fastify + pg     127.0.0.1:8091 (loopback)
└── servicehub-db     postgres:16-alpine         no published port
    └── volume servicehub-pgdata
(later) servicehub-files volume for uploads, cron sidecar
```

- Resource ceilings: web 256m/0.5c, api 384m/0.5c, db 512m/0.75c
  (~1.1 GiB total vs ~6.6 GiB free alongside ptwoc's ~2 GiB).
- Loopback-only bindings today; private access over SSH tunnel. Public
  ingress/TLS is a later, separately approved step.
- Secrets: `db.env` (POSTGRES_*) + `api.env` (DATABASE_URL, JWT_SECRET) are
  generated once on the VPS, root-owned mode 600, never in repo/CI.
- Releases: GHA builds `ghcr.io/jhingxpress/servicehub-{web,api}:sha-<sha>`,
  `docker save` → `servicehub-deploy load/activate` (digest-verified,
  scoped sudoers wrapper, serialized concurrency group).

## Permission model (replaces RLS)

JWT access tokens (HS256, 15 min) + rotating opaque refresh tokens
(sha256-hashed in `refresh_tokens`, 30 d, revoked on use/logout).
`users.role` = customer | provider | admin. Every route authorizes in code:
- customers: own `bookings` rows only;
- providers: rows where `provider.user_id = sub`;
- admin: everything (also gates `/v1/admin/*` later);
- file access: same ownership rules when the files endpoint lands
  (`kyc-documents`, `provider-documents` private; `service-images` public).
404 (not 403) for unauthorized object reads — mirrors RLS row invisibility.

## Realtime

Postgres LISTEN/NOTIFY → API SSE endpoint `/v1/events` (per-user +
per-booking topics, re-checks auth on subscribe). Replaces supabase-js
`postgres_changes` channels; same tables covered.

## Backups / restore

Nightly `pg_dump -Fc` inside db container → `servicehub-backups` volume →
rsync off-box to a repo-external location (script in deploy/, runs via
root cron on VPS). Restore = `pg_restore` into a fresh volume + redeploy.
Files volume tar'd alongside. Retention 14 d staging, 30 d prod.

## Mobile + web continuity

supabase-js is swapped for a thin `src/lib/api.ts` client (same store
interface: `authStore` keeps `signIn/signOut/session` shape). Mobile and
web hit the same `/v1/*` endpoints; native-only modules stay native-only.
Rollout keeps the hosted Supabase env vars until cutover — clients can
toggle via `EXPO_PUBLIC_API_BASE`.

## Sequence

1. Slice 1 (this PR): db + api + auth/bookings flow, synthetic staging.
2. File storage, realtime, messages/notifications.
3. Reviews/availability/onboarding/admin surface, reCAPTCHA verify.
4. PayMongo + cron jobs.
5. OAuth, public signup + abuse controls, password reset.
6. Prod migration rehearsal → cutover (PROD_MIGRATION_PLAN.md).

## Public access gate

Before any public listener: reCAPTCHA on signup/login, per-IP + per-account
rate limits (port `is_*_rate_limited` logic), email verification, and the
staging→prod cutover plan approved by Jhing/Botro.
