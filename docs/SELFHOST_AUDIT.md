# ServiceHub — Hosted-Supabase Dependency Audit

Source: `supabase/schema.sql` (21 tables, 67 RLS policies, 17 functions/triggers),
125 migrations, 12 Edge Functions, and all `src/` call sites. Every dependency
below is mobile + web shared code unless noted.

## Data layer (`supabase.from(...)`, ~150 call sites)

| Feature surface | Tables | Replacement |
|---|---|---|
| Auth profile + roles | `users` | Postgres `users` + ServiceHub API |
| Catalog | `categories`, `services`, `service_options`, `service_images` | Postgres + API |
| Provider ops | `providers`, `provider_documents`, `provider_gallery`, `provider_badges`, `provider_stats`, `provider_verification_logs`, `availability` | Postgres + API |
| Customer | `favorite_providers`, saved locations (users columns) | Postgres + API |
| Bookings | `bookings` | Postgres + API (slice 1) |
| Reviews | `reviews`, `review_media` | Postgres + API |
| Chat | `messages` | Postgres + API + realtime channel |
| Notifications | `notifications` | Postgres + API + realtime |
| Payments | `payments` | Postgres + API + PayMongo webhooks |
| Moderation | `reports`, `disputes`, `booking_incident_reports` | Postgres + API |
| Marketing | featured/platform-fee tables | Postgres + API + cron |

## RPCs (16) — become API service functions

`admin_activate_user`, `admin_ban_user`, `admin_hide_review`,
`admin_remove_chat_image`, `admin_revoke_verification`,
`admin_suspend_provider`, `get_provider_conversations`,
`get_provider_fee_balance`, `is_account_locked`,
`is_registration_rate_limited`, `is_staff_email`, `log_login_attempt`,
`log_registration_attempt`, `mark_messages_read`,
`refresh_provider_checklist`, `refresh_provider_score`.

## RLS / roles (67 policies)

Roles: `customer`, `provider`, `admin` (+ staff emails). Policies gate every
table by `auth.uid()` / role. Re-implemented as authorization middleware +
per-route ownership checks in the ServiceHub API (slice 1 implements the
`bookings` select/update policies: owning customer, assigned provider, admin).
Admin `security definer` RPCs become admin-only API routes.

## Triggers / scheduled jobs

- DB triggers: notification fan-out on booking/message/review events,
  provider stats/checklist/score refresh, denormalized customer fields.
  → move to API-side event emitters + `provider_stats` recompute.
- Scheduled Edge jobs: `expire-featured-providers`,
  `notify-platform-fee-reminders` → cron in the API container.

## Auth

- Email+password (`signInWithPassword` w/ captchaToken), `signUp` (13 sites),
  `signOut` (54), `getSession`/`onAuthStateChange` (22), `resetPasswordForEmail`,
  Google OAuth (5 sites). GoTrue stores bcrypt hashes → migratable directly.
  → API: `/v1/auth/login|refresh|logout` (slice 1), signup + Google OAuth
  (google token verify) + password reset (SMTP) in later slices.

## Storage (4 buckets)

`booking-photos`, `kyc-documents`, `provider-documents`, `service-images`
via `utils/storageUpload.ts`. → API file endpoints on a dedicated volume
(`servicehub-files`) with signed-URL style authorization (private buckets)
or public read for `service-images`.

## Realtime

`postgres_changes` subscriptions on `bookings`, `messages`, `notifications`,
`providers`, `disputes`, `reports`, `booking_incident_reports`; custom
channels `admin-badges`, `staff-badges`. → SSE endpoint on the API
(LISTEN/NOTIFY or polling fallback); same re-auth semantics.

## Edge Functions (12)

| Function | Replacement |
|---|---|
| `verify-recaptcha` | API middleware (Google siteverify call) |
| `create-featured-checkout`, `create-platform-fee-checkout`, `create-servicehub-tip-checkout` | API routes → PayMongo API |
| `paymongo-webhook` | API route (signature verify) |
| `create-staff`, `reset-staff-password`, `delete-test-users` | admin API routes / ops script |
| `expire-featured-providers`, `notify-platform-fee-reminders` | cron inside api container |
| `notify-featured-approved`, `send-push-notification` | API → Expo Push API |

## External integrations (kept, not replaced)

| Integration | Note |
|---|---|
| reCAPTCHA v3 | Site key in bundle (EXPO_PUBLIC_*); secret server-side. Needs `localhost` domain until public DNS exists. |
| Google sign-in | OAuth client; web redirect URL changes to API callback. |
| PayMongo | Checkouts + webhook secret stay server-side. |
| Expo push | `send-push-notification` proxy → direct Expo Push API call. |
| Email | Was Supabase Auth SMTP → needs SMTP creds (decision for Jhing) or a mail API. |
| Maps | Mapbox/Leaflet web (works), react-native-maps mobile (unchanged, native only). |
| Notifications | Expo notifications SDK, unchanged client-side. |

## Slices

1. **Slice 1 (this PR):** Postgres + API: login, refresh, logout, `/v1/me`,
   service browsing, booking create/list/get, provider status transitions,
   booking authorization. Synthetic staging seed only.
2. Storage (private file endpoints), realtime (SSE), messages/notifications.
3. Reviews, availability, provider onboarding/admin RPC surface, reCAPTCHA.
4. PayMongo checkouts + webhooks, featured/platform-fee cron.
5. Google OAuth, signup + abuse controls (rate limits, captcha), password reset.
6. Prod data migration + cutover (see PROD_MIGRATION_PLAN.md).
