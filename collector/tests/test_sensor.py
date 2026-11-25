from datetime import datetime, timezone

from ag_collector.sensor import normalise, sample_time

# Documented example from airgradienthq/arduino docs/local-server.md (I-9PSL, firmware 3.1.3).
DOC_EXAMPLE = {
    "wifi": -46, "serialno": "a1b2c3d4e5f6", "rco2": 447, "pm01": 3, "pm02": 7, "pm10": 8,
    "pm003Count": 442, "atmp": 25.87, "atmpCompensated": 24.47, "rhum": 43, "rhumCompensated": 49,
    "tvocIndex": 100, "tvocRaw": 33051, "noxIndex": 1, "noxRaw": 16307, "boot": 6, "bootCount": 6,
    "ledMode": "pm", "firmware": "3.1.3", "model": "I-9PSL", "monitorDisplayCompensatedValues": True,
}


def test_maps_documented_fields_preferring_compensated_values():
    m = normalise(DOC_EXAMPLE, "2026-10-14T07:00:00Z")
    assert m.values == {
        "co2_ppm": 447, "pm1_ugm3": 3, "pm25_ugm3": 7, "pm10_ugm3": 8,
        "temperature_c": 24.47, "humidity_pct": 49, "voc_index": 100, "nox_index": 1,
    }
    assert m.device == {"serial_no": "a1b2c3d4e5f6", "model": "I-9PSL", "firmware": "3.1.3"}
    assert m.raw is DOC_EXAMPLE


def test_prefers_pm02_compensated_when_present():
    m = normalise({**DOC_EXAMPLE, "pm02Compensated": 5.5}, "2026-10-14T07:00:00Z")
    assert m.values["pm25_ugm3"] == 5.5


def test_missing_sensors_and_sentinels_become_null_never_guessed():
    raw = {"rco2": -1, "pm02": 4, "atmp": -1000, "tvocIndex": 0, "rhum": True}
    m = normalise(raw, "2026-10-14T07:00:00Z")
    assert m.values["co2_ppm"] is None          # sentinel
    assert m.values["temperature_c"] is None    # sentinel
    assert m.values["voc_index"] is None        # warm-up 0 is outside the index range
    assert m.values["humidity_pct"] is None     # wrong type
    assert m.values["nox_index"] is None        # absent (e.g. model without NOx sensor)
    assert m.values["pm25_ugm3"] == 4
    assert set(m.out_of_range) == {"co2_ppm", "temperature_c", "voc_index"}


def test_sample_time_floors_to_the_minute_in_utc():
    t = datetime(2026, 10, 14, 9, 45, 59, 999000, tzinfo=timezone.utc)
    assert sample_time(t) == "2026-10-14T09:45:00Z"
