# Original-app compatibility matrix (staging web / VPS API)

Baseline: `main` `f6668257` (product) vs `web-preview-support` (implementation).
Web uses `src/lib/apiFacade.ts` (supabase-js-compatible facade over `/v1/*`);
native builds still use hosted Supabase via `src/lib/supabase.ts`.

Legend: ✅ works on VPS · ⚠️ degraded/stubbed · ❌ broken on web · 🚫 not provisioned (table/RPC absent → screen renders empty)

## Per-capability coverage

| Surface used by screens | VPS status |
|---|---|
| `from(t).select` where t ∈ REST whitelist (users, categories, providers, services, service_images, service_options, provider_views, favorite_providers, reviews, saved_locations, availability, bookings, provider_checklist, provider_performance, provider_score, featured_requests, featured_payments, messages, notifications) | ✅ row-scoped server-side; filters/order/embeds client-side |
| `from(t)` where t ∉ whitelist (provider_documents, provider_verification_logs, provider_categories, payments, reports, moderation_log, staff_action_log, booking_incident_reports, servicehub_tips, provider_stats, provider_platform_fees, provider_analytics, provider_live_locations, escalations, disputes) | 🚫 table not provisioned → empty |
| `from('bookings').insert` | ✅ txn insert + provider notification + photo_urls claim; **client_key contract honored**: same key + same payload → 200 original row; same key + changed details → 409; different key → separate booking. Keyless callers keep natural-key dedupe (2-min pending window) |
| `from('bookings').update({status})` | ✅ transition matrix + auth + recipient notification in txn |
| `from('notifications').insert` (client `createNotification`) | ✅ recipient must share booking; dedupes vs API-emitted notifications |
| `from('notifications').update({is_read})` | ✅ caller-scoped, eq/type + data->>booking_id filters |
| `from('messages').insert` | ✅ sender forced to caller, receiver derived, chat_message notification in txn |
| `rpc('mark_messages_read')` | ✅ implemented |
| `rpc('get_provider_conversations')` | ✅ implemented — thread list w/ last message + unread count |
| `rpc` (all others: refresh_provider_score, refresh_provider_checklist, get_provider_fee_balance, is_staff_email, is_account_locked, log_login_attempt, log_registration_attempt, is_registration_rate_limited, admin_*) | ⚠️ `{}` stub — screens render defaults |
| `storage.from(*).upload/getPublicUrl` | ✅ → `/v1/uploads` + `?k=` capability URLs |
| `storage.createSignedUrl` | ⚠️ works for same-session uploads and stored capability URLs; foreign paths return empty (chat-media images degrade) |
| `storage.download / .remove` | ⚠️ stub |
| `channel()` realtime | ⚠️ no-op — **no live updates**; screens refetch on focus; ChatRoom polls newest-row every 4s while open (web only, native keeps realtime) |
| `functions.invoke` | ❌ all fail: verify-recaptcha, create-staff, reset-staff-password, notify-featured-approved, create-*-checkout (tips, platform fee, featured) |
| `auth.signInWithPassword / getSession / refreshSession / signOut / getUser` | ✅ (static login page writes the facade session contract) |
| `auth.signUp / signInWithOAuth / resetPasswordForEmail / updateUser / resend / exchangeCodeForSession` | ❌ disabled on web backend |

## Flow status

### Customer (web)
| Flow | Status | Notes |
|---|---|---|
| Sign in (static page) | ✅ | Bypasses original auth stack — see "Flags" |
| Session restore / refresh / sign-out | ✅ | |
| Browse home/services/categories (HomeScreen, SearchScreen, AllCategoriesScreen, CategoryListScreen, ProviderListScreen) | ✅ | catalog tables whitelisted |
| Book with photo (BookingScreen) | ✅ | upload → `/v1/uploads`; `?k=` URL in photo_urls; claimed at insert |
| Booking detail / history | ✅ | realtime badge ⚠️ (no channel) — refetch on focus |
| Chat (ChatRoomScreen/ChatListScreen) | ✅ text | mark-read via rpc; web polls 4s in-room; ⚠️ image msgs only render for same-session uploads |
| Notifications (NotificationCenterScreen) | ✅ | |
| Reviews, favorites, saved locations | ✅ | owner-scoped writes |
| Saved map/discovery (MapDiscovery/MapboxDiscovery, LiveTracking) | ⚠️ | maps shimmed (`react-native-maps.web`); provider_live_locations 🚫 |
| Sign up / OAuth / forgot-reset password | ❌ | stubbed (product decision: public signup) |
| reCAPTCHA v3 (RecaptchaV3 WebView, verify-recaptcha fn) | ❌ | WebView shimmed + invoke fails — flag |

### Provider (web)
| Flow | Status | Notes |
|---|---|---|
| Dashboard (DashboardScreen/ProviderDashboardScreen) | ✅ partial | rpc get_provider_fee_balance → ⚠️ empty; create-featured-checkout ❌ |
| Booking requests/jobs (BookingRequestsScreen, ActiveJobsScreen) | ✅ | no realtime — focus refetch only |
| Job status transitions (ProviderBookingDetailScreen) | ✅ | accept→reject→on_the_way→arrived→in_progress→completed all preserved; notification in txn; client's own createNotification dedupes |
| View booking photo | ✅ | `?k=` URL from photo_urls |
| Provider messages (ProviderMessagesScreen) | ✅ | get_provider_conversations returns threads w/ unread counts; inbox refreshes on focus (no realtime) |
| Services CRUD (AddService, ManageServices, ServiceOptions, AddService storage) | ⚠️ | service_images table exists but services insert is not in INSERT whitelist → writes 403; reads OK |
| Earnings/analytics (Earnings, EarningsSummary, HistoricalAnalytics, ProviderAnalytics) | ⚠️ | provider_analytics/provider_stats 🚫; provider_performance/score/checklist rows OK; refresh rpcs stubbed |
| Platform fees (PlatformFeeBalanceScreen) | ❌ | rpc stub + checkout invoke fails |
| Onboarding/KYC (ProviderApplication, ProfileSetup, ProviderOnboarding) | ⚠️ | kyc/provider-documents uploads OK via facade, but provider_documents/verification_logs tables 🚫 → status never recorded |
| Schedule/availability, incident reports | ⚠️ | availability table ✅; booking_incident_reports 🚫 |

### Admin/staff (web)
| Flow | Status | Notes |
|---|---|---|
| Admin dashboards (read-only lists on whitelisted tables) | 🚫 mostly | admin tables (moderation_log, staff_action_log, payments, reports…) not provisioned → empty |
| Admin RPCs (admin_ban_user, suspend_provider, revoke_verification, hide_review, remove_chat_image) | ⚠️ stub `{}` | silently no-op — flag: UI claims success |
| Staff management (create-staff, reset-staff-password, notify-featured-approved) | ❌ | invoke fails |
| Staff login (is_staff_email rpc, staffAuditService) | ⚠️ | rpc stub; audit log table 🚫 |

## Hosted-dependency inventory → VPS replacement plan

| Hosted dependency | Used by (original features) | VPS replacement | Status / product decision |
|---|---|---|---|
| Supabase Auth (GoTrue) | login, session, refresh, sign-out | `/v1/auth/*` JWT + rotating refresh tokens | ✅ done for sign-in/refresh/sign-out |
| Supabase Auth — signup / OAuth / password reset | Create account, Google sign-in, Forgot password | none yet — needs mailer + public signup decision | ❌ **product decision** |
| Supabase Postgres + RLS | every screen's queries | `/v1/rest/:table` with server-side row scoping | ✅ for whitelisted tables; admin/moderation/KYC tables pending |
| Supabase Realtime (`postgres_changes`) | live badges, chat updates, inbox refresh, moderation kick-out | stub → planned SSE/WebSocket gateway; ChatRoom polls as interim | ⚠️ **product decision** (build realtime service) |
| Supabase Storage `booking-photos` | BookingScreen attachments | `/v1/uploads` + `?k=` capability URLs | ✅ done |
| Supabase Storage `chat-media` | chat image messages | `/v1/uploads`; the message insert binds the photo to the booking as a `kind='chat'` attachment and `<Image>` fetches it with the participant Bearer token — chat media requires authenticated participant access (`?k=` alone is not honored for chat rows / message-referenced photos). Identical bytes shared as a booking photo and a chat attachment stay **separate rows** — the booking photo keeps its `?k=` capability. | ✅ done |
| Supabase Storage `kyc`, `provider-documents`, `service-images`, avatars/covers | KYC upload, provider docs, service images, profile photos | same `/v1/uploads` + tables need provisioning | ⚠️ upload works, metadata tables pending |
| Edge fn `verify-recaptcha` + reCAPTCHA v3 WebView | login/signup bot protection | none (security service fails open) | ❌ **product decision** |
| Edge fns `create-*-checkout` (tips, platform fee, featured) + Stripe | tip collection, platform-fee payment, featured listing purchase | none — needs payment-gateway decision (Stripe vs local) | ❌ **product decision** |
| Edge fns `create-staff`, `reset-staff-password`, `notify-featured-approved` | staff admin | VPS admin endpoints | ❌ pending |
| RPCs `admin_*` (ban, suspend, revoke, hide review, remove image) | admin moderation | VPS admin RPC implementations | ⚠️ stub `{}` silently no-ops |
| Expo push (expo-notifications) | native push alerts | native only — unaffected by web; if self-hosting push, needs FCM/Expo key decision | ⚠️ native-only; decision if push required |
| OSRM `router.project-osrm.org` / OSM tiles | provider map, live tracking, ETA | still third-party free services — keep or self-host OSRM | ⚠️ external dep remains |
| Mapbox/Google maps components | MapDiscovery, LiveTracking | shimmed on web (`react-native-maps.web`) | ⚠️ maps render shimmed on web |

## Flags for review before merge
1. **Standalone web login bypasses the original auth pipeline**: no reCAPTCHA v3, no lockout/rate-limit (`checkLoginAllowed` fails open on `isApiBackend`, `logLoginAttempt` skipped), no unverified-email/must-change-password flows. `public/index.html` + `securityService.ts`.
2. **Admin/staff RPCs silently no-op** — moderation actions appear to succeed but do nothing.
3. **Realtime entirely stubbed** — badge counters, chat, booking status, moderation kick-out all require refetch. SSE/WebSocket slice needed.
4. **Photo capability URLs (`?k=`)** approximate the original public bucket for non-chat photos (pre-booking uploads, photo_urls-bound attachments); revoke-on-leak = rotate key. Original bucket was *fully* public — staging is stricter: party check on bearer requests, and chat media (photos referenced by messages) drops the capability path entirely and requires authenticated participant access.
5. **REST bookings insert idempotency** — with `client_key` (original app now sends one per intentional submission; retries reuse it, any field change re-mints): replay → original booking, changed details → 409, distinct keys → distinct bookings. **Without a key** (older builds, Lite, other callers): natural-key dedupe on (customer, provider, service, schedule, address) within a 2-min pending window — same payload returns the existing row; a deliberately *different* payload still inserts.
6. **Non-booking notifications 403** — `createNotification` outside a booking context (KYC, tips, featured) is rejected; createNotification swallows errors so screens don't break, but recipients never see them.
7. **Chat image messages** render via `image_url` `/v1/photos/<id>` refs fetched with the participant Bearer token (`<Image headers>` + viewer/`getSizeWithHeaders`); stored references normalize onto the durable booking-bound attachment (unlinked same-byte duplicates are re-pointed by migration 011; migration 012 splits attachment access into `kind='booking'`/`'chat'` rows so a shared picture's booking copy keeps `?k=` while the chat copy stays participant-only — messages referencing a booking row resolve onto a minted/reused chat twin).

## Verification evidence (latest)
- **REST booking insert parity**: txn insert + provider notification + `?k=` photo claiming — same business rules as `POST /v1/bookings`; natural-key dedupe (advisory lock + 2min pending window) returns the original booking on retry — no dup row/notification (smoke: `REST booking retry returns same id`, `retry did not add a notification`).
- **Photo access**: assigned provider opens `?k=` URL; unrelated accounts 404 (smoke-covered).
- **Auth races fixed**: in-flight refresh dedupe within a tab; `navigator.locks('servicehub-refresh')` serializes refreshes across tabs incl. the static login page; a refresh response landing after sign-out/rotation cannot resurrect or clobber a session. Two-tab browser test: forced expiry in both → both stay signed in; sign-out during an in-flight refresh → session stays cleared.
- **Android**: `assembleDebug` green **and full emulator e2e green** (`android-build` workflow, runs for `e4fe075`/`306b23b`): release APK → launch → email/password sign-in → dashboard → Top Providers 'See all' → provider storefront → 'Book Service' → saved-location chip → 'Confirm Booking' → confirmation. Logcat confirms `EXPO_PUBLIC_API_BASE=https://134.255.225.158:8443/api` — the app runs **entirely on the VPS**. GPS on the hosted emulator never produces a fix (all providers `last location=null` even after `emu geo fix`), so the flow uses the seeded `saved_locations` row's chip — which also exercised the new REST PATCH/DELETE + column-parity path. iOS: no `ios/` directory — typecheck only, runtime paths unverified.
- **saved_locations parity (migration 009)**: VPS table originally had `user_id/label/is_primary`; the app reads/writes `customer_id/name/is_default`. 009 adds the app columns + backfill; generic insert and owner-scoped PATCH/DELETE mirror `name↔label`, `is_default↔is_primary` so either column family sees consistent rows. **UI-verified on Android (`0655493`, run #51)**: create via modal (manual lat/lng — no GPS needed), edit address, set-default badge moves, rows survive force-stop/relaunch, chip selectable in the booking form, UI delete + confirm removes the row from both the list and the booking picker.
- **REST PATCH id-scoping bug found+fixed by the e2e**: the facade lifts `eq('id',x)` out of `filters[]` into `body.id`, but the saved_locations/notifications PATCH branches ignored it — `update().eq('id', row)` patched **every** row the caller owned ('Set Default' flipped all cards to default; an edit would too). Fixed `98178ce`; verified by the badge-move check going green on run #51.
- **Write-path hardening (`194cb19`, `0760040`, migration 010)**: (1) set-default is atomic — one owner-scoped txn (advisory lock → clear own defaults → apply update; `rowCount=0` → ROLLBACK 404, previous default preserved); covers card 'Set Default', create-with-default, and edit-with-default. (2) Insert derives **both** `user_id` and `customer_id` from the session (client values ignored); 010 repairs any pre-existing mismatches (`customer_id=user_id`, `label=name`, `is_primary=is_default` where null). (3) PATCH filters fail closed — facade preserves `op`; server validates col (`id`, `customer_id`, `is_default`, `is_primary` + notif `type`/`booking_id`) and `eq`-only before writing; anything else → 403, no write. `SavedLocationsScreen.handleSetDefault` now alerts on PATCH failure instead of silently refetching. Smoke regression checks cover rejected-filter no-op, id-scoped one-row update, app-style clear-default, and missing-id 404.
- **Write-path hardening pt 2 (`4196970`)**: (1) the screen now sends only the atomic id-scoped patch on the VPS backend — the preliminary clear-default requests were removed from `handleSetDefault`/`handleSave` (legacy Supabase keeps clear-then-set); a default-setting PATCH without an id scope → 400. (2) Facade fails closed before the network: `patchGuard` preserves eq predicates (incl. explicit id) and rejects neq/gt/in/or/is/like/etc. — `patch-guard.test.ts` (33 assertions, runs in migration-test) proves rejected ops never produce a request. (3) notifications PATCH honors the app's `user_id`/`is_read` eq filters — the earlier allowlist was 403ing the mark-read calls (regression caught here). Smoke adds single-target 400, concurrent-switch-leaves-one-default, and notif filter acceptance checks.
- **UI-verified on Android (`4196970`, run #57)**: full saved-locations CRUD through Jhing's screens green end-to-end on the hardened server — create-with-default, edit, badge moves on switch (single PATCH), **failed-switch path: stale card → 404 → 'Could not set default' alert → previous default preserved**, restart persistence, booking-chip select, delete, picker absence. Deploy #118 green; `__SH_REV__=4196970` verified.
- **Write-guard closure (`1219ddc`, `c471a6c`)**: `patchGuard` rejects every non-eq op on writes (incl. `order`/`limit`/`range`/`offset` — a dropped limit would silently widen the write), conflicting `eq('id')` values, and malformed/empty ids (uuid shape — all REST ids are uuid). `saved_locations` DELETE now validates + enforces supported eq predicates in its WHERE (unmatched extra condition → `deleted:0`, row intact; unsupported → 403). Guard tests: 48 assertions in migration-test. Smoke adds unmatched/rejected/matching delete-predicate checks. **UI-verified on Android run #59** — full CRUD incl. failed-switch preservation. Deploy #120 green; `__SH_REV__=c471a6c` verified.
- **Atomic booking-status transitions (`d7c3219`, deployed `76a681f`)**: both PATCH routes now share `applyBookingTransition` — the legality check lives inside the UPDATE's `status = ANY()` under the row lock, so a concurrent winner makes the loser match 0 rows → 409 with **no** notification written (previously both racers committed and both notified). Smoke covers Accept/Reject races on each route, a cross-route race, concurrent duplicate Accept, and a REST replay — exactly one commit + one `booking_status` notification each.
- **Provider booking workflow, UI-verified on Android (`375ce2c`, run #64)**: a pending booking seeded via `POST /v1/rest/bookings` (customer1→provider1, API setup only), then the entire provider side through Jhing's screens on the VPS — provider sign-in → Requests tab → 'Review Request' → ProviderBookingDetail → 'Accept Booking' → 'Mark On The Way' → 'Mark Arrived' → 'Start Job' → 'Mark as Completed' (each Alert-confirmed), then REST-verified `status=completed` + the customer's `booking_status` notification. **Extended on run #67 (`76a681f`)**: after the provider completes, the customer signs back into the original UI → My Bookings → Completed filter → taps the booking → detail shows the COMPLETED banner + 'Service completed successfully'. No compat fixes needed — the provider chain maps clean onto the server transition machine. Driver fixes along the way: re-mint the customer token at the seed stage (run-start token had expired ~40min in), seed the `location` field the card renders (address-only seeds showed an empty location line), and wait-for-list + seek-from-top (the first dump raced the fetch and the downward scroll passed card #1).
- **Retry-safe chat sends (`bdb3f74`, `12c7968`)**: `POST /v1/rest/messages` (the app's actual send path) now carries the same `client_key` contract as the dedicated endpoint — `ON CONFLICT DO NOTHING` on `(booking_id,sender_id,client_key)`; identical retry → 200 replay of the committed row, reused key + changed payload → 409, notification stays in the same transaction. ChatRoomScreen mints one key per intentional send bound to the payload signature — retained across retries, cleared on success (a deliberate same-text resend is a new row), re-minted on edit. `newClientKey` moved to `src/utils/clientKey.ts` (shared with BookingScreen). Smoke: lost-response replay (same id, no re-notify), same-key/diff-content 409, new-key separation, 4-way concurrent-retry race → one 201, one row, one notification. Poll fix: the 4s probe previously compared only the newest server row to the last local row — a message committed with an earlier `created_at` (written while our own send's response was in flight) never became "newest" and stayed invisible forever; the probe now diffs the thread's id set so any unknown row triggers a refetch (run 48924810335 proved the gap live).
- **Booking chat, UI-verified on Android (`0ecfd36`, android-build run for `0ecfd36`)**: the completed booking's thread exercised both directions through the original ChatRoom screen — customer opens it via Messages tab (seed sent via `POST /v1/bookings/:id/messages` as API setup), sends c→p via the UI input, an API-injected p→c message surfaces in the **open room without refresh** via the facade's 4s poll (native realtime channel stays a stub), history survives close/reopen, provider signs in → Messages → conversation → UI reply p→c, then the customer reopens and `mark_messages_read` + `markChatNotificationsRead` flip both `messages.is_read` and the thread's `chat_message` notifications (API-verified). One confirmed gap fixed: `POST /v1/rest/messages` (the app's actual insert path) lacked the `CHAT_STATUSES` gate the dedicated endpoint enforces — pending/rejected bookings could receive messages via REST; now routed through `loadChatBooking` (smoke: REST insert → 403 pending / 201 accepted). Driver hardening for emulator flakes: room occasionally drops to the thread list mid-attempt (recovered by re-opening on the room marker) and the KAV resize blurs the input ~50ms after first focus (double-tap + settle before typing).
- **Perf (40KB/s, cold, on `67ce31b`)**: login usable ~0.03s; dashboard usable 36.0s / 61.7s / 33.0s (median 36s, vs 63.5s before fonts left the path); transferred 602KB / 916KB / 584KB vs 877KB before. Font requests before usable: 0 / 2 / 0 — the +8s post-nav-ready registration still let two TTFs land mid-boot once; moved to +20s (30s absolute fallback). System-font fallback covers first paint; Poppins still loads for steady state. Remaining bottleneck: 452KB main bundle + 82KB navigator chunk; duplicate `notifications` fetch on dashboard mount (~17KB ×2).
- **client_key contract (web + REST)**: original BookingScreen mints one key per intentional submission and reuses it across retries of the identical payload; `/v1/rest/bookings` replays the original row (200) or 409s a changed-payload reuse; different keys create separate bookings; keyless callers keep the 2-min natural-key dedupe. Smoke-covered on staging (6 checks).
