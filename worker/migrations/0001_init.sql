-- AirGradient MCP: initial schema.
-- Timestamps are ISO 8601 UTC strings with a trailing Z (e.g. 2026-10-14T07:45:00Z),
-- which sort lexicographically in time order.

CREATE TABLE monitors (
  id                    TEXT PRIMARY KEY,           -- e.g. "living-room"; lowercase, [a-z0-9-]
  label                 TEXT NOT NULL,
  location              TEXT,
  enabled               INTEGER NOT NULL DEFAULT 1,
  serial_no             TEXT,                       -- reported by the device
  model                 TEXT,                       -- e.g. I-9PSL
  firmware              TEXT,
  last_measured_at_utc  TEXT,
  last_received_at_utc  TEXT,
  collector_version     TEXT,
  collector_backlog     INTEGER,                    -- pending readings in the collector outbox
  collector_oldest_pending_utc TEXT,
  collector_reported_at_utc    TEXT,
  created_at_utc        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE TABLE readings (
  monitor_id       TEXT NOT NULL REFERENCES monitors(id),
  measured_at_utc  TEXT NOT NULL,
  received_at_utc  TEXT NOT NULL,
  co2_ppm          REAL,
  pm1_ugm3         REAL,
  pm25_ugm3        REAL,
  pm10_ugm3        REAL,
  temperature_c    REAL,
  humidity_pct     REAL,
  voc_index        REAL,
  nox_index        REAL,
  raw_json         TEXT,
  PRIMARY KEY (monitor_id, measured_at_utc)
) WITHOUT ROWID;

-- Secondary index for jobs that scan by arrival time (hourly roll-up of late replays).
CREATE INDEX readings_received ON readings (received_at_utc);

-- Hourly aggregates, kept longer than raw readings.
CREATE TABLE readings_hourly (
  monitor_id   TEXT NOT NULL REFERENCES monitors(id),
  hour_utc     TEXT NOT NULL,                       -- start of hour, e.g. 2026-10-14T07:00:00Z
  sample_count INTEGER NOT NULL,
  co2_ppm_avg REAL, co2_ppm_min REAL, co2_ppm_max REAL,
  pm1_ugm3_avg REAL, pm1_ugm3_min REAL, pm1_ugm3_max REAL,
  pm25_ugm3_avg REAL, pm25_ugm3_min REAL, pm25_ugm3_max REAL,
  pm10_ugm3_avg REAL, pm10_ugm3_min REAL, pm10_ugm3_max REAL,
  temperature_c_avg REAL, temperature_c_min REAL, temperature_c_max REAL,
  humidity_pct_avg REAL, humidity_pct_min REAL, humidity_pct_max REAL,
  voc_index_avg REAL, voc_index_min REAL, voc_index_max REAL,
  nox_index_avg REAL, nox_index_min REAL, nox_index_max REAL,
  PRIMARY KEY (monitor_id, hour_utc)
) WITHOUT ROWID;

-- Allowlisted identities. Humans are keyed by the upstream IdP's immutable `sub`;
-- service identities by a generated id. Email is for administration only.
CREATE TABLE principals (
  subject_id     TEXT PRIMARY KEY,
  kind           TEXT NOT NULL CHECK (kind IN ('human', 'service')),
  email          TEXT,
  label          TEXT,
  enabled        INTEGER NOT NULL DEFAULT 1,
  created_at_utc TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE TABLE grants (
  subject_id TEXT NOT NULL REFERENCES principals(subject_id),
  monitor_id TEXT NOT NULL REFERENCES monitors(id),
  scope      TEXT NOT NULL CHECK (scope IN ('read')),
  PRIMARY KEY (subject_id, monitor_id, scope)
) WITHOUT ROWID;

-- Bearer credentials for service identities. Only a SHA-256 hash of the secret is stored.
CREATE TABLE service_credentials (
  credential_id    TEXT PRIMARY KEY,
  subject_id       TEXT NOT NULL REFERENCES principals(subject_id),
  secret_sha256    TEXT NOT NULL,
  enabled          INTEGER NOT NULL DEFAULT 1,
  created_at_utc   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  expires_at_utc   TEXT NOT NULL,
  last_used_at_utc TEXT
);

-- Collector credentials, each bound to one monitor. The HMAC secret lives in the Worker secret
-- INGEST_KEY_<KEY_ID>; this table controls binding and enablement.
CREATE TABLE ingestion_keys (
  key_id         TEXT PRIMARY KEY,
  monitor_id     TEXT NOT NULL REFERENCES monitors(id),
  enabled        INTEGER NOT NULL DEFAULT 1,
  created_at_utc TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE TABLE audit_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  time       TEXT NOT NULL,
  subject_id TEXT,
  action     TEXT NOT NULL,
  monitor_id TEXT,
  outcome    TEXT NOT NULL,
  detail     TEXT
);
CREATE INDEX audit_events_time ON audit_events (time);

-- Small key/value store for scheduled-job bookkeeping (roll-up watermark, alert state).
CREATE TABLE job_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
