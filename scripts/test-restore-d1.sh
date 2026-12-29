#!/usr/bin/env bash
# Verify a D1 SQL backup file by restoring it into an isolated local SQLite DB and checking core tables.
# Usage: ./scripts/test-restore-d1.sh ./backups/veridoc-ai-db-YYYYMMDDTHHMMSSZ.sql
set -euo pipefail

BACKUP_FILE="${1:?Pass path to D1 .sql backup file}"
if [ ! -f "$BACKUP_FILE" ]; then
  echo "ERROR: Backup file not found: $BACKUP_FILE" >&2
  exit 1
fi

if [ -f "${BACKUP_FILE}.sha256" ]; then
  sha256sum -c "${BACKUP_FILE}.sha256"
fi

TMP_DB="$(mktemp /tmp/veridoc_restore_test.XXXXXX.sqlite)"
trap 'rm -f "$TMP_DB"' EXIT

python3 - "$BACKUP_FILE" "$TMP_DB" <<'PY'
import sqlite3, sys

sql_path, db_path = sys.argv[1], sys.argv[2]
conn = sqlite3.connect(db_path)
with open(sql_path, "r", encoding="utf-8") as f:
    conn.executescript(f.read())

tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
required = {"organizations", "org_memberships", "documents", "extractions", "audit_logs"}
missing = required - tables
if missing:
    raise SystemExit(f"Restore verification FAILED — missing tables: {sorted(missing)}")

for tbl in sorted(required):
    cnt = conn.execute(f"SELECT COUNT(*) FROM {tbl}").fetchone()[0]
    print(f"  OK {tbl}: {cnt} row(s)")
print("Restore dry-run verification PASSED.")
PY
