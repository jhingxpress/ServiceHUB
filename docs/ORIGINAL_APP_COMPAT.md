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
| `from('bookings').insert` | ✅ txn insert + provider notification + photo_urls claim; **no client_key** → lost-response retry duplicates (same as original hosted app) |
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

## Flags for review before merge
1. **Standalone web login bypasses the original auth pipeline**: no reCAPTCHA v3, no lockout/rate-limit (`checkLoginAllowed` fails open on `isApiBackend`, `logLoginAttempt` skipped), no unverified-email/must-change-password flows. `public/index.html` + `securityService.ts`.
2. **Admin/staff RPCs silently no-op** — moderation actions appear to succeed but do nothing.
3. **Realtime entirely stubbed** — badge counters, chat, booking status, moderation kick-out all require refetch. SSE/WebSocket slice needed.
4. **Photo capability URLs (`?k=`)** approximate the original public bucket; revoke-on-leak = rotate key. Original bucket was *fully* public — staging is stricter for bearer requests (party check) but any holder of the URL can fetch.
5. **REST bookings insert has no idempotency key** — original had none either; Lite path does (`client_key`).
6. **Non-booking notifications 403** — `createNotification` outside a booking context (KYC, tips, featured) is rejected; createNotification swallows errors so screens don't break, but recipients never see them.
7. **Chat image messages** render only when `image_url` was uploaded in-session or stored as capability URL.
