#!/bin/sh
# Stores the collector's ingestion HMAC secret, read from the terminal without echo.
#   store-secret.sh <key-id>             -> ~/.config/airgradient-collector/ingest-key.secret (mode 600)
#   store-secret.sh <key-id> --keychain  -> login keychain (service airgradient-collector, account <key-id>)
# The file is the default because a LaunchDaemon cannot read a locked login keychain.
set -eu
KEY_ID=${1:?usage: store-secret.sh <key-id> [--keychain]}
printf "Paste the secret for %s: " "$KEY_ID"
stty -echo; read -r SECRET; stty echo; echo
[ ${#SECRET} -ge 32 ] || { echo "secret too short"; exit 1; }
if [ "${2:-}" = "--keychain" ]; then
  security add-generic-password -U -s airgradient-collector -a "$KEY_ID" -w "$SECRET"
  echo "stored in keychain; set secret_source = \"keychain\" in config.toml"
else
  DIR="$HOME/.config/airgradient-collector"
  mkdir -p "$DIR" && chmod 700 "$DIR"
  (umask 077 && printf '%s' "$SECRET" > "$DIR/ingest-key.secret")
  echo "stored in $DIR/ingest-key.secret (mode 600)"
fi
