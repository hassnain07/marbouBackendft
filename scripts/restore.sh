#!/usr/bin/env bash
# MARBOU restore: restore a pg_dump custom dump into a target database and
# untar the uploads archive into the configured storage directory.
# Usage: scripts/restore.sh <dump> <uploads.tar> <target_database_url>
set -euo pipefail

cd "$(dirname "$0")/.."

DUMP="${1:?usage: restore.sh <dump> <uploads.tar> <target_db_url>}"
TAR="${2:?usage: restore.sh <dump> <uploads.tar> <target_db_url>}"
TARGET_URL="${3:?usage: restore.sh <dump> <uploads.tar> <target_db_url>}"
STORAGE_DIR="${STORAGE_LOCAL_PATH:-./storage}"

DB_USER="$(printf '%s' "$TARGET_URL" | sed -E 's#.*//([^:]+):.*#\1#')"
DB_PASS="$(printf '%s' "$TARGET_URL" | sed -E 's#.*://[^:]+:([^@]+)@.*#\1#')"
DB_HOST="$(printf '%s' "$TARGET_URL" | sed -E 's#.*@([^:/]+).*#\1#')"
DB_PORT="$(printf '%s' "$TARGET_URL" | sed -E 's#.*@[^:/]+:([0-9]+).*#\1#')"
DB_NAME="$(printf '%s' "$TARGET_URL" | sed -E 's#.*/([^/?]+)(\?.*)?$#\1#')"

export PGPASSWORD="$DB_PASS"

START="$(date +%s)"
pg_restore -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" -d "$DB_NAME" --clean --if-exists --no-owner "$DUMP"
MID="$(date +%s)"

mkdir -p "$STORAGE_DIR"
tar -xf "$TAR" -C "$(dirname "$STORAGE_DIR")"
END="$(date +%s)"

echo "restore db_seconds=$((MID - START)) files_seconds=$((END - MID))"
echo "restore ok target=$DB_NAME"
