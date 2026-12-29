#!/usr/bin/env bash
# Export VeriDoc AI Cloudflare D1 database to a timestamped SQL backup file.
# Usage: ./scripts/backup-d1.sh [output_dir]
set -euo pipefail

OUT_DIR="${1:-./backups}"
mkdir -p "$OUT_DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_FILE="$OUT_DIR/veridoc-ai-db-${STAMP}.sql"

echo "Exporting Cloudflare D1 database veridoc-ai-db -> ${OUT_FILE}"
npx wrangler d1 export veridoc-ai-db --remote --output="$OUT_FILE"
sha256sum "$OUT_FILE" > "${OUT_FILE}.sha256"
echo "Backup complete: ${OUT_FILE} ($(du -h "$OUT_FILE" | cut -f1))"
