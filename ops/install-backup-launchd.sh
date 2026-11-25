#!/bin/sh
# Installs the daily D1 backup job (LaunchDaemon running as the current user). Requires sudo.
#   ops/install-backup-launchd.sh [dev|prod]   (default dev)
set -eu
cd "$(dirname "$0")/.."
LABEL=com.airgradient.d1-backup
ENV=${1:-dev}
case "$ENV" in dev|prod) ;; *) echo "unknown environment '$ENV' (expected dev or prod)" >&2; exit 2;; esac
TMP=$(mktemp)
sed -e "s#__USER__#$(id -un)#g" -e "s#__HOME__#$HOME#g" -e "s#__REPO__#$(pwd)#g" -e "s#__ENV__#$ENV#g" ops/$LABEL.plist.template > "$TMP"
plutil -lint "$TMP" >/dev/null
mkdir -p "$HOME/Library/Logs/airgradient-collector"
sudo launchctl bootout system/$LABEL 2>/dev/null || true
sudo install -m 644 -o root -g wheel "$TMP" /Library/LaunchDaemons/$LABEL.plist
rm -f "$TMP"
sudo launchctl bootstrap system /Library/LaunchDaemons/$LABEL.plist
echo "installed $LABEL: daily 04:15 export of $ENV to ~/Backups/airgradient-d1/$ENV"
