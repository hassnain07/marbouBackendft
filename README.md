# MARBOU Backend

Arabic-first classifieds marketplace API for Sudan (Express 5-style Node 22 + TypeScript + Prisma + PostgreSQL). Slices 1–6 are complete: identity, catalog/listings, discovery/chat, verticals (rentals, appointments, hotels, jobs, business), trust/payments/admin/content, and hardening (OpenAPI export, Docker, seeds, security pass, CI, backup/restore).

## What MARBOU is

A REST API (prefix `/api/v1`) powering buy/sell/rent listings, chat with offers, service appointments, hotel inquiries, a jobs board with CV portal, business profiles with staff roles, reports/moderation/appeals, Bankak payment queue, Arabic/English messages, admin CMS (banners/help/legal/translations/FX/geo), analytics, SEO surfaces, and data-rights export/deletion/retention.

## Prerequisites

- Node.js 22 LTS
- PostgreSQL 16 with the `pg_trgm` extension
- (optional) Docker + docker compose for containerised runs

## Run locally (5 commands)

```bash
cp .env.example .env          # then replace the placeholder secrets with 32+ char values
docker compose up -d db       # or point DATABASE_URL at your own Postgres 16
npx prisma migrate deploy     # apply the schema
npm run db:seed               # settings, categories, places, super admin
npm run dev                   # API on http://localhost:4000 (docs at /docs)
```

Admin bootstrap: `admin@marbou.test` / `Admin#12345` (created by the seed; only when `SEED_DEMO_ADMINS=true` do extra role admins appear — never in production). First admin login requires the TOTP step; local `.env` sets `DEV_TOTP_FIXED_CODE=000000` so Postman/CI can complete 2FA.

## Environment variables

Every variable is listed with a safe default in [`.env.example`](./.env.example). The key set is kept in lock-step with `src/config/env.ts` (a hardening test asserts parity). Highlights:

| Variable | Purpose |
|---|---|
| `NODE_ENV`, `PORT` | runtime mode and HTTP port |
| `DATABASE_URL` | Postgres 16 connection string |
| `JWT_USER_SECRET`, `JWT_ADMIN_SECRET`, `OTP_PEPPER`, `ADMIN_TOTP_ENC_KEY`, `ANALYTICS_SALT` | 32+ char secrets; the process refuses to boot in production with placeholders |
| `CORS_ORIGINS`, `PUBLIC_WEB_URL`, `PUBLIC_API_URL` | origins and canonical URL bases |
| `RUN_CRON`, `TRUST_PROXY` | scheduler toggle; proxy trust (number or CIDR CSV) |
| `RATE_LIMIT_*`, `LIMITS_STORAGE_MB_PER_USER` | rate limits per surface and upload quota |
| `STORAGE_DRIVER`, `STORAGE_LOCAL_PATH`, `STORAGE_PUBLIC_URL` | local storage driver |
| `EMAIL_DRIVER`/`SMTP_URL`, `SMS_DRIVER`, `WHATSAPP_DRIVER`, `PUSH_DRIVER`/`FCM_SERVICE_ACCOUNT` | adapter drivers (see below) |
| `AUTH_MOCK`, `GOOGLE_CLIENT_IDS`, `FACEBOOK_APP_ID`, `APPLE_CLIENT_ID` | social login |
| `DEV_HELPERS`, `DEV_TOTP_FIXED_CODE`, `SEED_*`, `BCRYPT_ROUNDS`, `FFPROBE_PATH`, `SENTRY_DSN` | helpers, seeding, hashing cost, video probe, error tracking |

## Adapters

All third parties are behind small driver switches; default drivers are local/no-op so the stack runs offline:

| Concern | Variable | Drivers | Notes |
|---|---|---|---|
| File storage | `STORAGE_DRIVER` | `local` | writes under `STORAGE_LOCAL_PATH`, serves `/files` and signed `/media/private/:token` |
| Email | `EMAIL_DRIVER` | `console` \| `smtp` | `smtp` requires `SMTP_URL` |
| SMS / WhatsApp OTP | `SMS_DRIVER`, `WHATSAPP_DRIVER` | `mock` \| `http` | `http` posts to your gateway |
| Push | `PUSH_DRIVER` | `console` \| `fcm` | `fcm` needs `FCM_SERVICE_ACCOUNT` JSON |
| Social login | `AUTH_MOCK`, provider IDs | mock/real | mock tokens in dev/test |
| Video probe | `FFPROBE_PATH` | bundled ffprobe | override for system ffprobe |

## Seeding

- `npm run db:seed` — settings defaults, category taxonomy, Sudan places, exchange rates, super admin (idempotent).
- `npm run db:seed:demo` — demo dataset: users across roles, 60 listings across verticals, threads/messages, a completed rental and a confirmed appointment, a job application, reports, one pending and one approved payment (idempotent; refuses in production).
- `npm run db:seed:load -- --listings 100000` — bulk load dataset for performance runs (createMany batches, realistic spread, `ANALYZE` at the end; see `docs/PERFORMANCE.md`).

## Tests

- `npm run lint`, `npm run typecheck`, `npm run build`
- `npm run test` — full Vitest suite (uses the `marbou_test` database; `npm run test:setup` prepares it)
- `npm run test:file -- test/<file>.ts -t "<name>"` — one file / one test
- `npm run test:failures` — full suite with a failures-only summary

Newman (acceptance): with the API running on the seeded dev DB —

```bash
npm run postman:run          # slices 1–3 collections
npm run postman:slice4
npm run postman:slice5
```

OpenAPI: `npm run openapi:export` writes `openapi.json` (3.1) from the route registry; `GET /api/v1/openapi.json` serves it outside production. CI fails when the committed file drifts.

## Backup and restore

```bash
DATABASE_URL=... npm run backup                                   # pg_dump -Fc + storage tar into ./backups (keeps BACKUP_KEEP)
npm run restore -- backups/marbou-<stamp>.dump backups/uploads-<stamp>.tar <target_db_url>
```

Passwords travel via `PGPASSWORD`, never argv. The completed drill (timings, row counts of ten core tables, `audit.verify()` on the restored DB) is documented in `docs/BACKUP_RESTORE.md`.

## Troubleshooting

- **Boot refuses in production** — a secret is still the `.env.example` placeholder or under 32 chars, or `AUTH_MOCK`/`DEV_HELPERS`/`SEED_DEMO_ADMINS` is on. Fix the env and restart.
- **`similar()` SQL errors** — the `pg_trgm` extension is missing: `CREATE EXTENSION pg_trgm;` (compose mounts `scripts/init-extensions.sql` automatically).
- **Postman 2FA fails locally** — set `DEV_TOTP_FIXED_CODE=000000` and `DEV_HELPERS=true` (dev/test only).
- **429s during a local Newman run** — raise the `RATE_LIMIT_*` env values; strict windows are per-IP.
- **Signed media links 404** — `PUBLIC_API_URL` must match the origin you call the API on; links are absolute and expire in 5 minutes.
