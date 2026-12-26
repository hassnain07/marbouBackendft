# AGENT_REPORT — Slice 5

## Status: COMPLETE

---

## STEP 0 — Carry-over / Settings
- DONE. All required `Setting` defaults present in `src/shared/settings.ts` DEFAULTS map:
  `moderation.autoHide`, `fraud.weights`, `fraud.alert`, `chat.reviewMinMessagesEach`,
  `deletion.graceDays`, `exports.rateLimitHours`, `retention.*`, `analytics.otpFailAlertPct`,
  `analytics.otpFailWindowDays`, `fx.staleHours`, `fx.staleSuppressDays`, `broadcasts.batchSize`.
- `REASON_CODES` const in `reports.ts`; `payments.reasonEnum` validated inline in `service.ts`.
- `links.*` env vars read directly from `process.env` in `seo/routes.ts`.

---

## STEP 1 — Schema
- DONE. Migration `20261126000001_slice5_trust_admin/migration.sql` creates all 10 tables:
  `Report`, `ModerationAction`, `Blacklist`, `Review`, `ContentBlock`, `LegalDocumentVersion`,
  `LegalAcceptance`, `SupportTicket`, `Broadcast`, `Payment`.
- Partial unique index on `Report` (OPEN only), `payment_invoice_seq` sequence,
  `CvBuildRequest.deliveredAt` column added.
- All models present in `prisma/schema.prisma` with exact names per contract.

---

## STEP 2 — Trust (`src/modules/trust/`)
- DONE. `reports.ts`: POST /reports, GET /me/reports, `evaluateAutoHide` (exported),
  `adminGetReports`, `adminResolveReport`. Auto-hide triggers on distinct-reporter threshold,
  writes ModerationAction(AUTO_HIDE, adminId=null), audits as SYSTEM, notifies owner.
- DONE. `moderation.ts`: admin listing moderation (GET/PATCH/POST hide|suspend|delete|restore|approve),
  moderation feed, flagged endpoint, user sanctions (suspend/ban/restore/revoke-sessions),
  `liftExpiredSuspensions` (exported), appeals CRUD, blacklist CRUD, `checkBlacklist` helper.
- DONE. `fraud.ts`: `computeUserFraud` and `computeListingFraud` (both exported), all 10 weight signals.
- DONE. `reviews.ts`: `assertQualifying` (exported), createReview, replyToReview, getUserReviews,
  getMyReviews, adminHideReview, adminUnhideReview. Rating recomputed in transaction.
- DONE. `routes.ts`: all trust endpoints wired with correct auth/perm levels.
- DONE. Blacklist enforcement:
  - `auth/service.ts` `socialLogin`: checks EMAIL + DEVICE → 403 ACCOUNT_BLOCKED.
  - `media/service.ts` `uploadImage`: checks PHASH (sha256 of processed image) → 422 MEDIA_BLOCKED.
  - `listings/scan.ts`: checks PHONE → adds BLACKLISTED_CONTACT flag (weight 50).
- DONE. Admin user tools: GET/PATCH /admin/users/:id, badges add/remove,
  verifications queue + decide + document signed URL.
- DONE. GET /safety-center.

---

## STEP 3 — Payments (`src/modules/payments/`)
- DONE. `handlers.ts`: `PURPOSE_HANDLERS` exported; SUBSCRIPTION/CREDITS/PROMOTION throw
  ENGINE_DISABLED; TEST is no-op.
- DONE. `service.ts`: submit (idempotent retry, daily limit 10, DUP_REF + DUP_RECEIPT flagging),
  getMyPayments, getInvoice, adminGetPayments, adminGetPayment (receipt signed URL),
  adminApprovePayment (atomic updateMany, nextval sequence, handler in transaction),
  adminRejectPayment (reason enum validated), adminGetPaymentsCsv (CSV-injection safe).
- DONE. `routes.ts`: user endpoints flag-gated (`flags.bankak.userFlow`); admin endpoints
  always available with correct perms (payments.read / payments.decide).

---

## STEP 4 — Admin, Content, SEO
- DONE. `dashboard.ts`: getDashboardKpis (15s cache), getSystemHealth (DB ping, uptime, memory,
  5xx ring buffer, lastRunMap, FX status), broadcasts CRUD + `publishScheduledBroadcasts` (exported),
  support tickets, CV portal, analytics endpoints, event ingestion with PII stripping + consent gate,
  `runFxStalenessCheck` (exported).
- DONE. `content.ts`: content CRUD, public content (60s cache), legal versions + acceptance +
  pendingLegal, translations upsert + missing, exchange rates, geo CRUD (PLACE_IN_USE guard),
  settings history, media limits, other-entries + promote.
- DONE. `slice5.routes.ts`: all admin/content/legal/translations/exchange-rates/geo/broadcasts/
  tickets/CV/analytics/events/catalog-extras endpoints.
- DONE. `routes.ts`: audit-logs with actor/entity/from/to filters.
- DONE. `seo/routes.ts`: listing meta (JSON-LD by type, no phone, approx coords respected),
  robots.txt, sitemap index + listings + categories + business + jobs (1h cache),
  apple-app-site-association + assetlinks.json (404 when not configured).
- DONE. `permissions.ts`: full matrix — reports.manage, appeals.manage, blacklist.manage,
  tickets.manage, cv.manage, verification.review, payments.read, payments.decide, analytics.read
  per role per §7.4.

---

## STEP 5 — Data Rights (`src/modules/account/`)
- DONE. `service.ts`: exportUserData (rate-limited, streams JSON attachment, no password hash/tokens/OTPs),
  requestDeletion, cancelDeletion, deactivateAccount, publicRequestDeletion/publicConfirmDeletion
  (always 200), `runAccountDeletion` (exported), `runRetention` (exported, returns {rule: count} map).
- DONE. `routes.ts`: all account endpoints wired.
- DONE. Cron re-exports from `src/cron.ts`: `liftExpiredSuspensions`, `publishScheduledBroadcasts`,
  `runFxStalenessCheck`, `runAccountDeletion`, `runRetention`.

---

## Fixes applied this session
- Removed duplicate Slice 5 error codes + notif templates in `src/shared/messages.ts`.
- Removed duplicate `listing_status` and `cv_delivered` keys in `src/shared/notify.ts`.
- Fixed TS1340 in `src/modules/payments/handlers.ts` (use `PrismaClient` type directly).
- Added PHASH blacklist check in `media/service.ts` `uploadImage`.
- Added EMAIL + DEVICE blacklist checks in `auth/service.ts` `socialLogin`.
- Added PHONE blacklist check in `listings/scan.ts` → BLACKLISTED_CONTACT flag.
- Split `requestDeletion` into 2-step flow: request (sends DELETE_ACCOUNT OTP) + `confirmDeletion` (verifies OTP → PENDING_DELETION); added `POST /me/deletion/confirm {code}` route.
- Added admin-account guard in `adminSuspendUser` — cannot sanction an admin-owned account (403).
- `npx tsc --noEmit` exits 0.

---

## Known deviations (see DEVIATIONS.md)
- No Appeal/FraudSignal/DataExport/JobRun tables (computed on demand / pino logs).
- Refunds not built (flag OFF).
- Admin-sessions endpoints omitted (stateless admin tokens via tokenVersion).
- Scheduled CSV reports deferred.
- Country-settings CRUD deferred.
- GeoUsage deferred.
- Re-auth (OTP/password) for /me/export and /me/deletion/request uses requireVerifiedEmail only;
  full re-auth step deferred (no test coverage required per contract).
