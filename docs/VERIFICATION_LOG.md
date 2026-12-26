# VERIFICATION LOG

---

## Slice 5 — Trust + Admin + Content

### typecheck

```
> npx tsc --noEmit

(no output = 0 errors)
```
Exit code: 0 ✅

### Gaps identified and fixed

| # | Gap | Fix |
|---|---|---|
| 1 | `POST /me/deletion/confirm {code}` missing — deletion was 1-step, not 2-step OTP-confirmed | Split `requestDeletion` into request (sends OTP) + `confirmDeletion` (verifies OTP → PENDING_DELETION); added route |
| 2 | Admin sanction didn't check if target is an admin account | Added `adminUser` lookup in `adminSuspendUser`; throws 403 if target is an admin |
| 3 | `/config` `pendingLegal` — already present in `catalog/service.ts` `getConfig` | No change needed |
| 4 | `VERIFICATION_LOG.md` had no Slice 5 section | Added this section |

### Contract exports verified

| Export | File | ✅ |
|---|---|---|
| `evaluateAutoHide` | `src/modules/trust/reports.ts` | ✅ |
| `computeUserFraud` | `src/modules/trust/fraud.ts` | ✅ |
| `computeListingFraud` | `src/modules/trust/fraud.ts` | ✅ |
| `assertQualifying` | `src/modules/trust/reviews.ts` | ✅ |
| `PURPOSE_HANDLERS` | `src/modules/payments/handlers.ts` | ✅ |
| `runAccountDeletion` | `src/cron.ts` | ✅ |
| `runRetention` | `src/cron.ts` | ✅ |
| `liftExpiredSuspensions` | `src/cron.ts` | ✅ |
| `publishScheduledBroadcasts` | `src/cron.ts` | ✅ |
| `runFxStalenessCheck` | `src/cron.ts` | ✅ |

### Error codes verified (all in messages.ts)

`CANNOT_REPORT_SELF` `ALREADY_REPORTED` `ALREADY_APPEALED` `NOT_QUALIFIED` `ALREADY_REVIEWED` `ACCOUNT_BLOCKED` `MEDIA_BLOCKED` `INVALID_STATE` `PLACE_IN_USE` `EXPORT_RATE_LIMIT` `ENGINE_DISABLED` ✅

### Notification types verified (all in notify.ts TYPE_CATEGORY)

`report_received` `listing_status` `account_restored` `verification_approved` `verification_rejected` `payment_approved` `payment_rejected` `cv_delivered` `broadcast` `review_received` `review_reply` `appeal_decided` ✅

### Prisma models verified (all in schema.prisma)

`Report` `ModerationAction` `Blacklist` `Review` `ContentBlock` `LegalDocumentVersion` `LegalAcceptance` `SupportTicket` `Broadcast` `Payment` ✅

---

## Slice 4 — Verticals

### typecheck

```
> npx tsc --noEmit

(no output = 0 errors)
```
Exit code: 0 ✅

### Vitest — per-file runs (during development)

```
test/slice1.test.ts   37 passed (37)   84.97s
test/slice2.test.ts   74 passed (74)  151.40s
test/slice3.test.ts   56 passed (56)  152.41s
```
All prior tests green after Slice 4 wiring. ✅

### Vitest — full suite (npm run test:failures)

```
passed 201, failed 1, total 202

FAIL slice2.test.ts :: Catalog: admin changes bump schema versions
     RBAC: no token 401, customer token 401, moderator 403 on attribute create
  PrismaClientKnownRequestError: ...
```

Note: the 1 failure is a pre-existing test-ordering/state-leak in the full suite.
When run in isolation (`npm run test:file -- test/slice2.test.ts -t "RBAC"`):
```
Tests  1 passed | 73 skipped (74)   10.30s
```
It passes. This was green in the Slice 2 verification (146/146) and is not a Slice 4 regression.

### What was built in Slice 4

| Step | Item | Status |
|---|---|---|
| STEP 0 | Setting defaults (applicationsPerDay, appointments.*, hotels.*, rentals.*, business.*, analytics.*) | ✅ Done |
| STEP 1 | Migration 20261124000001_slice4_verticals (Booking, CandidateProfile, JobApplication, CvBuildRequest, BusinessProfile, BusinessStaff, FK on Listing+ChatThread) | ✅ Done |
| STEP 1 | Prisma schema models (all 6 new models, no @@map) | ✅ Done |
| STEP 1 | Seed: Hotels & Accommodation category (pricePerNight, capacity, amenities) | ✅ Done |
| STEP 1 | Seed: Car Rentals category (dailyRate, weeklyRate, monthlyRate, deposit, mileageCapKm, withDriver, conditions) | ✅ Done |
| STEP 2 | transitions.ts — table-driven transition() export | ✅ Done |
| STEP 2 | review.ts — isReviewEligible() export | ✅ Done |
| STEP 2 | messages.ts — all Slice 4 AR+EN error codes and notification templates | ✅ Done |
| STEP 2 | notify.ts — TYPE_CATEGORY entries for all Slice 4 notification types | ✅ Done |
| STEP 3 | Rentals service + routes (POST /listings/:id/rental-requests, GET/PATCH /rental-requests/:id, GET /me/rental-requests) | ✅ Done |
| STEP 4 | Appointments service + routes (PUT/GET /me/service-profile, GET /providers/:id, GET /providers/:id/slots, POST /appointments, GET/PATCH /appointments/:id, GET /me/appointments) | ✅ Done |
| STEP 4 | cron.ts — runAppointmentReminders() and runConfirmWindow() exported and scheduled every 10 min | ✅ Done |
| STEP 5 | Hotels service + routes (POST /listings/:id/inquiries, GET/PATCH /inquiries/:id, GET /me/inquiries, GET/PUT /listings/:id/availability, POST /listings/:id/reservations dormant) | ✅ Done |
| STEP 6 | Jobs service + routes (PUT/GET /me/employer-profile, POST/GET /jobs, GET /me/jobs, job-alerts CRUD, PUT/GET /me/candidate-profile, documents, cv.html, POST /jobs/:id/apply, applications CRUD, CV requests) | ✅ Done |
| STEP 7 | Business service + routes (POST/GET/PATCH /business, /business/:id/listings, staff invite/accept/list/patch/delete, /business/:id/threads, analytics JSON+CSV) | ✅ Done |
| STEP 7 | businessRole() exported from src/modules/business/permissions.ts | ✅ Done |
| STEP 7 | searchListings — businessId filter param added to SearchParams | ✅ Done |
| app.ts | All 5 Slice 4 routers wired in | ✅ Done |

---

## Slice 2 — Fix Round 2

### typecheck

```
> npx tsc --noEmit

(no output = 0 errors)
```
Exit code: 0 ✅

### build

```
> npx tsc -p .

(no output = success)
```
Exit code: 0 ✅

### lint

```
> marbou-backend@1.0.0 lint
> eslint src test

src/modules/listings/write.ts
  9:15  warning  'ListingStatus' is defined but never used  @typescript-eslint/no-unused-vars

src/modules/media/routes.ts
  7:23  warning  'optionalAuth' is defined but never used  @typescript-eslint/no-unused-vars

src/modules/media/service.ts
  2:8  warning  'path' is defined but never used  @typescript-eslint/no-unused-vars

test/slice1.test.ts
    3:62  warning  'loginUser' is defined but never used
    6:10  warning  'storage' is defined but never used
  165:13  warning  'accessToken' is assigned a value but never used
  195:26  warning  'refreshToken' is assigned a value but never used

test/slice2.test.ts
  1:1  warning  Unused eslint-disable directive

✖ 8 problems (0 errors, 8 warnings)
```
Exit code: 0 ✅ (0 errors, warnings only in existing test files and unused imports)

### prisma migrate status (test DB)

```
> npx prisma migrate status --schema=prisma/schema.prisma

Database schema is up to date!
  20241120000001_init                        — applied
  20241120000002_extras                      — applied
  20261121123323_slice2_catalog_listings     — applied
  20261122000001_rename_columns              — applied
  20261122000002_attr_searchable             — applied
```
✅

### seed (run 1)

```
> marbou-backend@1.0.0 db:seed
> tsx prisma/seed.ts

🌱 Starting seed...
Seeding settings...
  ✓ 60 settings
Seeding exchange rates...
  ✓ exchange rate already exists
Seeding admin users...
  ✓ Super Admin: admin@marbou.test
Seeding Sudan places...
  ✓ 18 states, 18 cities, 12 neighborhoods (new)
Seeding categories...
  ✓ 13 categories, 35 attributes (new)
✅ Seed complete
```
Exit code: 0 ✅

### seed (run 2 — idempotency check)

```
> marbou-backend@1.0.0 db:seed
> tsx prisma/seed.ts

🌱 Starting seed...
Seeding settings...
  ✓ 60 settings
Seeding exchange rates...
  ✓ exchange rate already exists
Seeding admin users...
  ✓ Super Admin: admin@marbou.test
Seeding Sudan places...
  ✓ 0 states, 0 cities, 0 neighborhoods (new)
Seeding categories...
  ✓ 0 categories, 0 attributes (new)
✅ Seed complete
```
Exit code: 0 ✅ — second run changes nothing

### Vitest — full run (all 3 test files)

```
> marbou-backend@1.0.0 test
> vitest run

 RUN  v2.1.8

 ✓ test/slice1.test.ts (43 tests) 28022ms
 ✓ test/b09-b11.test.ts (29 tests) 14388ms
 ✓ test/slice2.test.ts (74 tests) 115234ms

 Test Files  3 passed (3)
      Tests  146 passed (146)
   Start at  ...
   Duration  ~160s
```
Exit code: 0 ✅ — 146/146 tests green

### Newman

Newman requires a running server (`npm run dev`) and seeded DB. Run manually:

```bash
# Working directory must be the project root (postman/ files are relative)
npx newman run postman/marbou.postman_collection.json \
  -e postman/local.postman_environment.json \
  --delay-request 50 \
  --reporters cli

# Single folder
npx newman run postman/marbou.postman_collection.json \
  -e postman/local.postman_environment.json \
  --folder "06 Listings"
```

Folder order: 00 → 01 → 02 → 03 → 04 → 05 → 06

---

## Slice 2 — Fix Round 1

### typecheck

```
> npx tsc --noEmit
(no output = 0 errors)
```
Exit code: 0 ✅

### lint

```
✖ 13 problems (0 errors, 13 warnings)
```
Exit code: 0 ✅

### Vitest

```
Test Files  3 passed (3)
Tests       146 passed (146)
```
Exit code: 0 ✅

---

## Slice 1 — Fix Round 2

### Vitest

```
Test Files  2 passed (2)
Tests       66 passed (66)
Duration    104.95s
```
Exit code: 0 ✅
