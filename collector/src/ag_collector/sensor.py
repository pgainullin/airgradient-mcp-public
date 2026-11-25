"""Reads the AirGradient local API and normalises a measurement.

Field names follow the firmware's documented GET /measures/current response
(airgradienthq/arduino docs/local-server.md). Where the firmware reports a compensated
value (atmpCompensated, rhumCompensated, pm02Compensated) it is preferred; the full device
JSON is kept as `raw` so the choice is auditable.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

import httpx

# Plausible ranges; anything outside (including firmware error sentinels such as -1) becomes null.
RANGES: dict[str, tuple[float, float]] = {
    "co2_ppm": (300, 10000),
    "pm1_ugm3": (0, 1000),
    "pm25_ugm3": (0, 1000),
    "pm10_ugm3": (0, 1000),
    "temperature_c": (-40, 85),
    "humidity_pct": (0, 100),
    "voc_index": (1, 500),
    "nox_index": (1, 500),
}

# Output column -> device fields, in order of preference.
FIELD_MAP: dict[str, tuple[str, ...]] = {
    "co2_ppm": ("rco2",),
    "pm1_ugm3": ("pm01",),
    "pm25_ugm3": ("pm02Compensated", "pm02"),
    "pm10_ugm3": ("pm10",),
    "temperature_c": ("atmpCompensated", "atmp"),
    "humidity_pct": ("rhumCompensated", "rhum"),
    "voc_index": ("tvocIndex",),
    "nox_index": ("noxIndex",),
}


@dataclass
class Measurement:
    measured_at_utc: str
    values: dict[str, float | None]
    raw: dict[str, Any]
    device: dict[str, str | None] = field(default_factory=dict)
    out_of_range: list[str] = field(default_factory=list)

    def to_payload(self) -> dict[str, Any]:
        return {"measured_at_utc": self.measured_at_utc, **self.values, "raw": self.raw}


def sample_time(now: datetime | None = None) -> str:
    """The idempotency timestamp: the poll time floored to the minute, UTC.

    Two polls in the same minute (e.g. after a restart) map to the same key and are de-duplicated.
    """
    now = now or datetime.now(timezone.utc)
    return now.astimezone(timezone.utc).replace(second=0, microsecond=0).strftime("%Y-%m-%dT%H:%M:%SZ")


def _number(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if not math.isfinite(value):
        return None
    return float(value)


def normalise(raw: dict[str, Any], measured_at_utc: str) -> Measurement:
    values: dict[str, float | None] = {}
    out_of_range: list[str] = []
    for column, sources in FIELD_MAP.items():
        value = None
        for name in sources:
            if name in raw:
                value = _number(raw[name])
                break
        if value is not None:
            lo, hi = RANGES[column]
            if not lo <= value <= hi:
                out_of_range.append(column)
                value = None
        values[column] = value
    device = {
        "serial_no": raw.get("serialno") if isinstance(raw.get("serialno"), str) else None,
        "model": raw.get("model") if isinstance(raw.get("model"), str) else None,
        "firmware": raw.get("firmware") if isinstance(raw.get("firmware"), str) else None,
    }
    return Measurement(measured_at_utc, values, raw, device, out_of_range)


class SensorError(Exception):
    pass


def fetch_current(client: httpx.Client, sensor_url: str) -> dict[str, Any]:
    try:
        res = client.get(f"{sensor_url}/measures/current", timeout=10)
        res.raise_for_status()
        data = res.json()
    except (httpx.HTTPError, ValueError) as e:
        raise SensorError(f"sensor read failed: {e}") from e
    if not isinstance(data, dict):
        raise SensorError("sensor returned non-object JSON")
    return data
