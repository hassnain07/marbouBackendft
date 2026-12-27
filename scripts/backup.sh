#!/usr/bin/env bash
# MARBOU backup: pg_dump (custom format) + tar of the uploads/storage dir.
# Reads DATABASE_URL from the environment (password is passed via PGPASSWORD,
# never on the command line). Keeps the newest $BACKUP_KEEP backups.
set -euo pipefail

cd "$(dirname "$0")/.."

DB_URL="${DATABASE_URL:?DATABASE_URL must be set}"
STORAGE_DIR="${STORAGE_LOCAL_PATH:-./storage}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
BACKUP_KEEP="${BACKUP_KEEP:-7}"

mkdir -p "$BACKUP_DIR"
STAMP="$(date +%Y%m%d-%H%M%S)"
DUMP="$BACKUP_DIR/marbou-$STAMP.dump"
TAR="$BACKUP_DIR/uploads-$STAMP.tar"

# Split the URL so credentials never appear in a process argv
DB_USER="$(printf '%s' "$DB_URL" | sed -E 's#.*//([^:]+):.*#\1#')"
DB_PASS="$(printf '%s' "$DB_URL" | sed -E 's#.*://[^:]+:([^@]+)@.*#\1#')"
DB_HOST="$(printf '%s' "$DB_URL" | sed -E 's#.*@([^:/]+).*#\1#')"
DB_PORT="$(printf '%s' "$DB_URL" | sed -E 's#.*@[^:/]+:([0-9]+).*#\1#')"
DB_NAME="$(printf '%s' "$DB_URL" | sed -E 's#.*/([^/?]+)(\?.*)?$#\1#')"

export PGPASSWORD="$DB_PASS"

pg_dump -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" -d "$DB_NAME" -Fc -f "$DUMP"

tar -cf "$TAR" -C "$(dirname "$STORAGE_DIR")" "$(basename "$STORAGE_DIR")"

echo "backup dump=$DUMP"
echo "backup uploads=$TAR"

# Retention: keep the newest $BACKUP_KEEP pairs
ls -1t "$BACKUP_DIR"/marbou-*.dump | tail -n +"$((BACKUP_KEEP + 1))" | xargs -r rm -f --
ls -1t "$BACKUP_DIR"/uploads-*.tar | tail -n +"$((BACKUP_KEEP + 1))" | xargs -r rm -f --

echo "backup ok"
