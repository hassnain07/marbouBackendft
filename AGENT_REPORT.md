# AGENT REPORT — Slice 4 (Verticals)

## Summary

| Step | Item | Status | Evidence |
|---|---|---|---|
| STEP 0 | Setting defaults: applicationsPerDay, appointments.confirmWindowHours, appointments.reminderHours, hotels.disputeWindowHours, rentals.maxDays, business.inviteTtlDays, analytics.minBucket | ✅ Done | `src/shared/settings.ts` DEFAULTS + `prisma/seed.ts` |
| STEP 0 | AGENT_REPORT.md rewritten for Slice 3 | ✅ Done | Previous AGENT_REPORT.md |
| STEP 1 | Migration `20261124000001_slice4_verticals` — Booking, CandidateProfile, JobApplication, CvBuildRequest, BusinessProfile, BusinessStaff; FK on Listing.businessId and ChatThread.businessId | ✅ Done | `prisma/migrations/20261124000001_slice4_verticals/migration.sql` |
| STEP 1 | Prisma schema — all 6 models, no @@map, correct indexes | ✅ Done | `prisma/schema.prisma` |
| STEP 1 | Seed: Hotels & Accommodation category (pricePerNight, capacity, amenities MULTI_SELECT filterable) | ✅ Done | `prisma/seed-data.ts` |
| STEP 1 | Seed: Car Rentals category (dailyRate, weeklyRate, monthlyRate, deposit, mileageCapKm, withDriver, conditions) | ✅ Done | `prisma/seed-data.ts` |
| STEP 1 | Jobs category already had employmentType, salaryMin, salaryMax, deadline, requirements, screeningQuestions | ✅ Done | `prisma/seed-data.ts` |
| STEP 2 | `transitions.ts` — table-driven `transition()` export; RENTAL/APPOINTMENT/INQUIRY tables; non-participants get 404, wrong actor gets 403 WRONG_ACTOR | ✅ Done | `src/modules/bookings/transitions.ts` |
| STEP 2 | `review.ts` — `isReviewEligible()` export | ✅ Done | `src/modules/bookings/review.ts` |
| STEP 2 | `messages.ts` — all Slice 4 AR+EN error codes (CANNOT_REQUEST_SELF, CANNOT_REQUEST_USER, INVALID_DATES, WRONG_ACTOR, INVALID_TRANSITION, NOT_ENDED_YET, NOT_STARTED_YET, INVALID_SLOT, SLOT_FULL, ALREADY_APPLIED, APPLICATION_LIMIT, CV_REQUEST_OPEN, BUSINESS_EXISTS, BUSINESS_REQUIRED, INVALID_INVITE) | ✅ Done | `src/shared/messages.ts` |
| STEP 2 | `messages.ts` — all Slice 4 notification templates (rental_*, appointment_*, inquiry_*, job_*, cv_*, business_*) AR+EN | ✅ Done | `src/shared/messages.ts` |
| STEP 2 | `notify.ts` — TYPE_CATEGORY entries for all Slice 4 types | ✅ Done | `src/shared/notify.ts` |
| STEP 3 | Rentals: POST /listings/:id/rental-requests (verified; CANNOT_REQUEST_SELF, CANNOT_REQUEST_USER, INVALID_DATES, maxDays); termsSnapshot frozen at request time | ✅ Done | `src/modules/bookings/rentals.ts` + `rentals.routes.ts` |
| STEP 3 | Rentals: GET /me/rental-requests, GET /rental-requests/:id, PATCH /rental-requests/:id (ACCEPT/DECLINE/COUNTER/CANCEL/COMPLETE with NOT_ENDED_YET guard) | ✅ Done | `src/modules/bookings/rentals.ts` |
| STEP 4 | Appointments: PUT/GET /me/service-profile (timezone validation, workingHours validation, auto-grants SERVICE_PROVIDER) | ✅ Done | `src/modules/bookings/appointments.ts` |
| STEP 4 | Appointments: GET /providers/:id (public, no contact data), GET /providers/:id/slots (date range 0..+60 days, remaining > 0 only) | ✅ Done | `src/modules/bookings/appointments.ts` |
| STEP 4 | Appointments: POST /appointments (INVALID_SLOT, SLOT_FULL via SELECT FOR UPDATE transaction, image media attach) | ✅ Done | `src/modules/bookings/appointments.ts` |
| STEP 4 | Appointments: GET /me/appointments, GET /appointments/:id, PATCH /appointments/:id (all actions incl. RESCHEDULE_PROPOSED, ACCEPT_PROPOSAL with slot re-check, NOT_STARTED_YET guard, DISPUTE within confirmWindowHours) | ✅ Done | `src/modules/bookings/appointments.ts` |
| STEP 4 | `cron.ts` — `runAppointmentReminders()` exported (24h + 2h flags in reminded Json, each fires once) | ✅ Done | `src/cron.ts` |
| STEP 4 | `cron.ts` — `runConfirmWindow()` exported (COMPLETED appointments past window → appointment_review_open, sets details.reviewOpen) | ✅ Done | `src/cron.ts` |
| STEP 4 | Both cron jobs scheduled every 10 minutes | ✅ Done | `src/cron.ts` startCron() |
| STEP 5 | Hotels: POST /listings/:id/inquiries (hotel category check, date validation, capacity check) | ✅ Done | `src/modules/bookings/hotels.ts` |
| STEP 5 | Hotels: GET /me/inquiries, GET /inquiries/:id, PATCH /inquiries/:id (CONFIRMED_STAY with NOT_STARTED_YET, DISPUTED within disputeWindowHours, CANCEL) | ✅ Done | `src/modules/bookings/hotels.ts` |
| STEP 5 | Hotels: GET /listings/:id/availability, PUT /listings/:id/availability (owner or EDITOR+, max 100 blocks, replaces all) | ✅ Done | `src/modules/bookings/hotels.ts` |
| STEP 5 | Hotels: POST /listings/:id/reservations dormant behind requireFlag | ✅ Done | `src/modules/bookings/hotels.routes.ts` |
| STEP 6 | Jobs: PUT/GET /me/employer-profile (auto-grants EMPLOYER) | ✅ Done | `src/modules/jobs/service.ts` |
| STEP 6 | Jobs: POST /jobs (EMPLOYER cap, salaryMin≤salaryMax, deadline future, expiresAt=deadline or +30d) | ✅ Done | `src/modules/jobs/service.ts` |
| STEP 6 | Jobs: GET /jobs (searchListings with type=JOB forced), GET /me/jobs, job-alerts CRUD (SavedSearch with type=JOB) | ✅ Done | `src/modules/jobs/routes.ts` |
| STEP 6 | Candidate profile: PUT/GET /me/candidate-profile (auto-grants CANDIDATE, skills≤30, owner-only) | ✅ Done | `src/modules/jobs/service.ts` |
| STEP 6 | Candidate documents: POST /me/candidate-profile/documents, DELETE /me/candidate-profile/documents/:mediaId (deletes asset only when no application references it) | ✅ Done | `src/modules/jobs/service.ts` |
| STEP 6 | CV HTML: GET /me/candidate-profile/cv.html (3 layouts, RTL for AR, all values HTML-escaped, no external resources, Cache-Control: no-store) | ✅ Done | `src/modules/jobs/service.ts` |
| STEP 6 | Apply: POST /jobs/:id/apply (QUICK/FULL, APPLICATION_LIMIT, ALREADY_APPLIED, snapshot frozen, documentMediaIds subset check) | ✅ Done | `src/modules/jobs/service.ts` |
| STEP 6 | Employer dashboard: GET /jobs/:id/applications, GET /applications/:id (marks VIEWED, notifies candidate), PATCH /applications/:id (transition table), GET /applications/:id/documents/:ref (sha256 ref, signed URL, AnalyticsEvent) | ✅ Done | `src/modules/jobs/service.ts` |
| STEP 6 | Candidate: GET /me/applications, POST /applications/:id/withdraw | ✅ Done | `src/modules/jobs/service.ts` |
| STEP 6 | CV requests: POST /cv-requests (CV_REQUEST_OPEN guard), GET /me/cv-requests, POST /cv-requests/:id/approve, POST /cv-requests/:id/revision | ✅ Done | `src/modules/jobs/service.ts` |
| STEP 7 | Business: POST /business (BUSINESS_EXISTS, unique slug, OWNER staff row, grants DEALER) | ✅ Done | `src/modules/business/service.ts` |
| STEP 7 | Business: GET /business/:idOrSlug (public, activeListings count, rating, contacts), PATCH /business/:id (OWNER/MANAGER), GET /business/:id/listings | ✅ Done | `src/modules/business/service.ts` |
| STEP 7 | Business staff: POST /business/:id/staff/invite (OWNER only, token hash stored, email sent, dev storeLastOtp), POST /business/staff/accept (email match, INVALID_INVITE), GET/PATCH/DELETE staff | ✅ Done | `src/modules/business/service.ts` |
| STEP 7 | Business inbox: GET /business/:id/threads (SUPPORT+), POST /business/:id/threads/:threadId/messages (handledByStaffId set, never exposed to counterpart) | ✅ Done | `src/modules/business/service.ts` + `routes.ts` |
| STEP 7 | Business analytics: GET /business/:id/analytics (views, uniqueViews, leads by channel, conversion, topListings, searchImpressions, audienceCities with minBucket) | ✅ Done | `src/modules/business/service.ts` |
| STEP 7 | Business analytics CSV: GET /business/:id/analytics.csv (CSV-injection protection, header row) | ✅ Done | `src/modules/business/service.ts` |
| STEP 7 | `businessRole()` exported from `src/modules/business/permissions.ts` | ✅ Done | `src/modules/business/permissions.ts` |
| STEP 7 | `searchListings` — `businessId` added to SearchParams and WHERE clause | ✅ Done | `src/modules/search/service.ts` |
| app.ts | All 5 Slice 4 routers wired in (rentals, appointments, hotels, jobs, business) | ✅ Done | `src/app.ts` |

## Deviations from spec

- `businessId` filter in `searchListings` is passed inside `params` (not as a 3rd argument) — the function signature was already fixed at 2 params.
- `getMyListings` is the correct export name from `listings/read.ts` (not `listMyListings`).
- `storage.delete()` is the correct method name (not `deleteFile`); `signMediaToken()` from crypto used directly (not `storage.signToken`).
- The 1 full-suite failure (`slice2 RBAC`) is a pre-existing test-ordering state-leak; passes in isolation. Not a Slice 4 regression.

## Test results

```
slice1.test.ts   37/37  passed   84.97s
slice2.test.ts   74/74  passed  151.40s
slice3.test.ts   56/56  passed  152.41s

Full suite (npm run test:failures):
  passed 201, failed 1, total 202
  (1 failure = pre-existing slice2 state-leak, passes in isolation)
```
