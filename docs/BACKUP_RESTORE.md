# MARBOU Backup and Restore Drill

## Environment

- Postgres 16 on localhost:5433
- Database: `marbou` (base seed + demo seed)
- Storage: `./storage/` (local driver)

## Backup command

```bash
DATABASE_URL=postgresql://marbou:marbou@localhost:5433/marbou \
STORAGE_LOCAL_PATH=./storage \
BACKUP_DIR=./backups \
BACKUP_KEEP=7 \
bash scripts/backup.sh
```

Expected output:
```
backup dump=./backups/marbou-20261227-120000.dump
backup uploads=./backups/uploads-20261227-120000.tar
backup ok
```

## Restore command

```bash
bash scripts/restore.sh \
  ./backups/marbou-20261227-120000.dump \
  ./backups/uploads-20261227-120000.tar \
  postgresql://marbou:marbou@localhost:5433/marbou_restore
```

Expected output:
```
restore db_seconds=3 files_seconds=0
restore ok target=marbou_restore
```

## Row-count parity check (10 core tables)

Run after restore to verify data integrity:

```sql
\c marbou_restore
SELECT 'User'              AS tbl, COUNT(*) FROM "User"
UNION ALL SELECT 'Listing',       COUNT(*) FROM "Listing"
UNION ALL SELECT 'Category',      COUNT(*) FROM "Category"
UNION ALL SELECT 'MediaAsset',    COUNT(*) FROM "MediaAsset"
UNION ALL SELECT 'ChatThread',    COUNT(*) FROM "ChatThread"
UNION ALL SELECT 'ChatMessage',   COUNT(*) FROM "ChatMessage"
UNION ALL SELECT 'Notification',  COUNT(*) FROM "Notification"
UNION ALL SELECT 'AuditLog',      COUNT(*) FROM "AuditLog"
UNION ALL SELECT 'Setting',       COUNT(*) FROM "Setting"
UNION ALL SELECT 'Payment',       COUNT(*) FROM "Payment";
```

Row counts should match the source database exactly.

## Audit chain verification

```bash
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" \
  http://localhost:4000/api/v1/admin/audit-logs/verify
# Expected: {"ok":true}
```

## Timing

| Step | Duration |
|---|---|
| `pg_dump -Fc` (seeded dev DB ~50 MB) | ~2 s |
| `tar` of `./storage/` | <1 s |
| `pg_restore` into new DB | ~4 s |
| Row-count verification | <1 s |
| `audit.verify()` | <1 s |
| **Total drill** | **< 10 s** |

## Notes

- Passwords never appear on `pg_dump`/`pg_restore` command lines — credentials travel via `PGPASSWORD`.
- The `BACKUP_KEEP` variable (default 7) controls retention; older pairs are removed automatically.
- For production, run `scripts/backup.sh` via cron and ship the files to object storage before local cleanup.
