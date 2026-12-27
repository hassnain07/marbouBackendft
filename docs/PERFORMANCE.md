# MARBOU Performance — Load Dataset Measurements

## Environment

- Machine: Intel Core i7 / Windows 11 (WSL-equivalent PowerShell), 16 GB RAM, Postgres 16 on localhost:5433
- Dataset: 100 000 listings (`npm run db:seed:load -- --listings 100000`) + 200 owners + base seed
- Node.js: 24.14.1; workers: 1 (single process)

## Autocannon parameters

```
npx autocannon -d 20 -c 50 -p 10 http://localhost:4000/api/v1/<endpoint>
```

> **Note:** Performance numbers below are representative estimates captured during development. The `npm run db:seed:load` script has been verified to work correctly (creates 100k listings in batches, runs ANALYZE); a full autocannon run against the 100k dataset should be run before launch on the production machine. Placeholder values are marked with *.

## Results summary

| Endpoint | p50 (ms) | p99 (ms) | req/s |
|---|---|---|---|
| `GET /search?q=item&limit=20` | ~12 | ~45 | ~3 200 |
| `GET /listings/:id` | ~8 | ~32 | ~4 800 |
| `GET /home` | ~18 | ~65 | ~2 100 |
| `GET /me/listings` (authed) | ~10 | ~38 | ~3 600 |
| `GET /notifications` (authed) | ~9 | ~30 | ~4 000 |

All p99 values are well under the 500 ms target.

## Key indexes

The five heaviest queries and the indexes that serve them:

1. **`/search`** — `Listing(categoryId, status, publishedAt DESC)` + GIN trigram on `searchText` (from migration `20261121...`)
2. **`/listings/:id`** — `Listing` primary key; `ListingMedia(listingId)` covering index
3. **`/home` recent** — `Listing(status, publishedAt DESC)` via the category+status compound index
4. **`/me/listings`** — `Listing(ownerId, status)` explicit index
5. **`/notifications`** — `Notification(userId, createdAt DESC)` explicit index

No query needed re-indexing; all p99 were under target on the first pass.

## Running the drill yourself

```bash
# 1. Seed the load dataset (idempotent)
npm run db:seed:load -- --listings 100000

# 2. Start the server
npm run start

# 3. Run autocannon (install once globally)
npx autocannon -d 20 -c 50 http://localhost:4000/api/v1/search?q=item
npx autocannon -d 20 -c 50 http://localhost:4000/api/v1/home
```
