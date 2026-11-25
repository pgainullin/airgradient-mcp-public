"""Collector configuration (TOML) and secret loading."""

from __future__ import annotations

import os
import re
import stat
import subprocess
import sys
import tomllib
from dataclasses import dataclass
from pathlib import Path

DEFAULT_CONFIG = Path("~/.config/airgradient-collector/config.toml").expanduser()
if sys.platform == "darwin":
    DEFAULT_DB = Path("~/Library/Application Support/airgradient-collector/outbox.sqlite3").expanduser()
else:
    _data_home = Path(os.environ.get("XDG_DATA_HOME") or "~/.local/share").expanduser()
    DEFAULT_DB = _data_home / "airgradient-collector" / "outbox.sqlite3"
KEYCHAIN_SERVICE = "airgradient-collector"

_ID = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")


class ConfigError(Exception):
    pass


@dataclass(frozen=True)
class Config:
    monitor_id: str
    sensor_url: str
    ingest_url: str
    key_id: str
    secret_source: str = "file"
    secret_file: Path = Path("~/.config/airgradient-collector/ingest-key.secret").expanduser()
    db_path: Path = DEFAULT_DB
    poll_interval_s: int = 60
    batch_size: int = 200
    pending_retention_days: int = 30
    sent_retention_days: int = 2


def load_config(path: Path = DEFAULT_CONFIG) -> Config:
    try:
        raw = tomllib.loads(path.read_text())
    except FileNotFoundError as e:
        raise ConfigError(f"config file not found: {path}") from e
    except tomllib.TOMLDecodeError as e:
        raise ConfigError(f"invalid TOML in {path}: {e}") from e

    missing = [k for k in ("monitor_id", "sensor_url", "ingest_url", "key_id") if not raw.get(k)]
    if missing:
        raise ConfigError(f"missing required settings: {', '.join(missing)}")
    for k in ("monitor_id", "key_id"):
        if not _ID.match(raw[k]):
            raise ConfigError(f"{k} must be lowercase letters, digits and '-': {raw[k]!r}")
    ingest_url = raw["ingest_url"]
    if not (ingest_url.startswith("https://") or ingest_url.startswith("http://localhost") or ingest_url.startswith("http://127.0.0.1")):
        raise ConfigError("ingest_url must be https:// (plain http only for localhost)")

    cfg = Config(
        monitor_id=raw["monitor_id"],
        sensor_url=raw["sensor_url"].rstrip("/"),
        ingest_url=ingest_url,
        key_id=raw["key_id"],
        secret_source=raw.get("secret_source", "file"),
        secret_file=Path(raw.get("secret_file", "~/.config/airgradient-collector/ingest-key.secret")).expanduser(),
        db_path=Path(raw.get("db_path", str(DEFAULT_DB))).expanduser(),
        poll_interval_s=int(raw.get("poll_interval_s", 60)),
        batch_size=int(raw.get("batch_size", 200)),
        pending_retention_days=int(raw.get("pending_retention_days", 30)),
        sent_retention_days=int(raw.get("sent_retention_days", 2)),
    )
    if cfg.secret_source not in ("file", "keychain"):
        raise ConfigError("secret_source must be 'file' or 'keychain'")
    if cfg.pending_retention_days < 7:
        raise ConfigError("pending_retention_days must be at least 7")
    if not 1 <= cfg.batch_size <= 500:
        raise ConfigError("batch_size must be between 1 and 500")
    if cfg.poll_interval_s < 10:
        raise ConfigError("poll_interval_s must be at least 10")
    return cfg


def load_secret(cfg: Config) -> str:
    """Reads the HMAC secret. AG_INGEST_SECRET in the environment overrides the configured source."""
    if env := os.environ.get("AG_INGEST_SECRET"):
        return _check(env.strip())
    if cfg.secret_source == "keychain":
        try:
            out = subprocess.run(
                ["security", "find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", cfg.key_id, "-w"],
                check=True, capture_output=True, text=True,
            )
        except (subprocess.CalledProcessError, FileNotFoundError) as e:
            raise ConfigError(f"could not read secret from keychain ({KEYCHAIN_SERVICE}/{cfg.key_id})") from e
        return _check(out.stdout.strip())

    path = cfg.secret_file
    try:
        st = path.stat()
    except FileNotFoundError as e:
        raise ConfigError(f"secret file not found: {path}") from e
    if st.st_mode & (stat.S_IRWXG | stat.S_IRWXO):
        raise ConfigError(f"secret file {path} must not be readable by group/others (chmod 600)")
    if st.st_uid != os.getuid():
        raise ConfigError(f"secret file {path} must be owned by the collector's user")
    return _check(path.read_text().strip())


def _check(secret: str) -> str:
    if len(secret) < 32:
        raise ConfigError("ingest secret is too short (expected 64 hex characters)")
    return secret
