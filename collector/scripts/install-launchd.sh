#!/bin/sh
# Installs the collector as a LaunchDaemon that runs as the current user from boot (no login needed,
# which suits a headless Mac mini). Re-run after pulling updates. Requires sudo for /Library/LaunchDaemons.
set -eu
cd "$(dirname "$0")/../.."
REPO=$(pwd)
USER_NAME=$(id -un)
HOME_DIR=$HOME
LABEL=com.airgradient.collector
PLIST=/Library/LaunchDaemons/$LABEL.plist
CONFIG="$HOME_DIR/.config/airgradient-collector/config.toml"

[ -f "$CONFIG" ] || { echo "missing $CONFIG (copy collector/config.example.toml)"; exit 1; }
(cd collector && uv sync --frozen --no-dev)
"$REPO/collector/.venv/bin/ag-collector" probe --config "$CONFIG" >/dev/null || { echo "sensor probe failed; fix sensor_url first"; exit 1; }
mkdir -p "$HOME_DIR/Library/Logs/airgradient-collector"

TMP=$(mktemp)
sed -e "s#__USER__#$USER_NAME#g" -e "s#__HOME__#$HOME_DIR#g" -e "s#__REPO__#$REPO#g" \
  collector/launchd/$LABEL.plist.template > "$TMP"
plutil -lint "$TMP" >/dev/null

sudo launchctl bootout system/$LABEL 2>/dev/null || true
sudo install -m 644 -o root -g wheel "$TMP" "$PLIST"
rm -f "$TMP"
sudo launchctl bootstrap system "$PLIST"
echo "installed; logs: ~/Library/Logs/airgradient-collector/collector.log"
echo "check:  sudo launchctl print system/$LABEL | grep -E 'state|pid'"
