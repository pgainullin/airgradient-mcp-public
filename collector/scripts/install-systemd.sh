#!/bin/sh
# Linux counterpart of install-launchd.sh: installs the collector as a systemd system service that
# runs as the current user from boot (no login needed). Re-run after pulling updates. Requires sudo.
# Logs: journalctl -u airgradient-collector -f
set -eu
cd "$(dirname "$0")/../.."
REPO=$(pwd)
USER_NAME=$(id -un)
HOME_DIR=$HOME
UNIT=airgradient-collector.service
CONFIG="$HOME_DIR/.config/airgradient-collector/config.toml"

command -v systemctl >/dev/null || { echo "systemctl not found (this script is for systemd-based Linux)"; exit 1; }
[ -f "$CONFIG" ] || { echo "missing $CONFIG (copy collector/config.example.toml)"; exit 1; }
(cd collector && uv sync --frozen --no-dev)
"$REPO/collector/.venv/bin/ag-collector" probe --config "$CONFIG" >/dev/null || { echo "sensor probe failed; fix sensor_url first"; exit 1; }

TMP=$(mktemp)
sed -e "s#__USER__#$USER_NAME#g" -e "s#__HOME__#$HOME_DIR#g" -e "s#__REPO__#$REPO#g" \
  collector/systemd/$UNIT.template > "$TMP"
sudo install -m 644 -o root -g root "$TMP" /etc/systemd/system/$UNIT
rm -f "$TMP"
sudo systemctl daemon-reload
sudo systemctl enable $UNIT
sudo systemctl restart $UNIT
echo "installed; logs: journalctl -u airgradient-collector -f"
echo "check:  systemctl status airgradient-collector"
