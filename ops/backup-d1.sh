#!/bin/sh
# Daily D1 export to the machine running it. Run by ops/com.airgradient.d1-backup.plist (or by hand).
#   ops/backup-d1.sh [dev|prod]        (default dev)
# Needs a Cloudflare API token with D1 edit: CLOUDFLARE_API_TOKEN in the environment, or
# ~/.config/airgradient-collector/cloudflare.env (export CLOUDFLARE_API_TOKEN=...), or the
# repo's git-ignored .env (the bare token, or CLOUDFLARE_API_TOKEN=...).
# D1 Time Travel also allows point-in-time restore for the last 30 days (paid) / 7 days (free);
# these exports are the independent, off-Cloudflare copy.
set -eu
ENV=${1:-dev}
case "$ENV" in dev|prod) ;; *) echo "unknown environment '$ENV' (expected dev or prod)" >&2; exit 2;; esac
cd "$(dirname "$0")/.."
REPO=$(pwd)
DEST=${AG_BACKUP_DIR:-$HOME/Backups/airgradient-d1/$ENV}
KEEP_DAYS=${AG_BACKUP_KEEP_DAYS:-30}
if [ -z "${CLOUDFLARE_API_TOKEN:-}" ] && [ -f "$HOME/.config/airgradient-collector/cloudflare.env" ]; then
  . "$HOME/.config/airgradient-collector/cloudflare.env"
fi
if [ -z "${CLOUDFLARE_API_TOKEN:-}" ] && [ -f "$REPO/.env" ]; then
  CLOUDFLARE_API_TOKEN=$(sed -n 's/^\(export \)\{0,1\}CLOUDFLARE_API_TOKEN=//p' "$REPO/.env" | head -1)
  [ -n "$CLOUDFLARE_API_TOKEN" ] || CLOUDFLARE_API_TOKEN=$(tr -d ' \r\n' < "$REPO/.env")
fi
: "${CLOUDFLARE_API_TOKEN:?set CLOUDFLARE_API_TOKEN}"
export CLOUDFLARE_API_TOKEN

mkdir -p "$DEST" && chmod 700 "$DEST"
OUT="$DEST/airgradient-$ENV-$(date -u +%Y%m%dT%H%M%SZ).sql"
(cd worker && node scripts/wrangler.mjs d1 export DB --remote --env "$ENV" --output "$OUT")
chmod 600 "$OUT"
gzip -9 "$OUT"
find "$DEST" -name 'airgradient-*.sql.gz' -mtime +"$KEEP_DAYS" -delete
echo "backup written: $OUT.gz ($(wc -c < "$OUT.gz") bytes)"
