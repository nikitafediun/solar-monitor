# Decisions

## 2026-12-07: Python 3.12 via uv

The Mac has only the system Python 3.9 (built against LibreSSL, which makes urllib3 warn) and no Homebrew. Python 3.12 was installed with uv into the user folder, no admin rights needed. `.venv` is created from that interpreter.

## 2026-12-07: What the collector reads (Phase 1)

Checked against real responses (redacted copies in `tests/fixtures/`).

- `station/latest` once per cycle: the station totals used by the planned `/status` command.
- `device/latest` for the INVERTER only, once per cycle. Its 68 data points include today's PV generation (`PVDailyPowerGenerationActive`), today's consumption (`DailyConsumption`), grid import/export, battery voltage/current/temperature and SOC. The station's other devices (one COLLECTOR, two BATTERY) are not read, to keep it to 2 calls per cycle.
- Device points are stored as key/unit/value rows instead of fixed columns, so no field name has to be guessed and new keys are kept automatically.
- Station and device lists are cached for 6 hours (`INVENTORY_REFRESH_HOURS`).
- Readings are deduplicated on the API's own timestamps (`lastUpdateTime`, `collectionTime`), so polling faster than the logger uploads does not create duplicate rows.

## 2026-12-07: No new dependencies for tests

HTTP is faked with a small `FakeSession` in `tests/conftest.py` instead of adding `responses` or `requests-mock`.
