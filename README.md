# solar-monitor

Read-only monitoring for a home Deye hybrid solar system (8 kW inverter, 10 kWh battery) through the official Deye Cloud OpenAPI. A collector stores readings in SQLite; a Telegram bot for status and alerts comes next.

Status: Phase 1 (collector) done. See `CLAUDE.md` for the full plan.

## How it works

```
Deye inverter --(Wi-Fi logger, every ~5 min)--> Deye Cloud
                                                    |
                         HTTPS, read-only OpenAPI   v
                     solar_monitor.collector  -->  data/solar.db (SQLite)
```

Each collection cycle makes two API calls:

| Call | What is stored |
|---|---|
| `POST /v1.0/station/latest` | Station totals: PV, load, grid, battery power, battery SOC (table `station_readings`) |
| `POST /v1.0/device/latest` (inverter only) | All 68 data points the inverter reports, as key/unit/value (table `device_points`) |

The station and device lists are cached and re-read every 6 hours. The access token (valid about 60 days) is kept in memory and renewed before it expires. Every HTTP request, retries included, is counted per day in the `api_calls` table.

Safety and quota rules built into the client:

- Only monitoring endpoints are allowed; control endpoints (`/order/...`, `/strategy/...`) are refused before any request is made.
- Exponential backoff on HTTP 429, 5xx and network errors (honours `Retry-After`).
- Poll interval below 2 minutes is rejected. At the default 5 minutes the loop uses about 580 calls a day (~17,500 a month) against a published limit of about 100,000 a month.
- Raw JSON of every reading is kept, so nothing is lost if parsing changes later.

## Setup (macOS)

Needs Python 3.11 or newer. Without Homebrew, [uv](https://docs.astral.sh/uv/) can install it in your user folder:

```bash
curl -LsSf https://astral.sh/uv/install.sh | sh
~/.local/bin/uv python install 3.12
```

Then, in the project folder:

```bash
"$(~/.local/bin/uv python find 3.12)" -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
```

Fill in `.env` with your Deye Cloud developer app (App ID, App Secret) and your Deye Cloud e-mail and password. The password is sent only as its SHA-256 hash, as the API requires.

## Usage

```bash
python -m solar_monitor.collector --once    # one cycle, prints a summary
python -m solar_monitor.collector           # loop every POLL_INTERVAL_MINUTES (Ctrl+C to stop)
python -m solar_monitor.collector --stats   # API call counts and latest reading, no API calls
```

Example `--once` output:

```
station: battery 52%, PV 0 W, load 665 W, battery power 777 W, grid n/a (updated 2026-12-07 20:13)
saved: 1 new station reading(s), 1 new device reading(s); API calls this cycle: 5
```

## Tests

```bash
pytest
```

Tests use redacted real API responses from `tests/fixtures/` and a fake HTTP session; they never touch the network.

## Layout

```
src/solar_monitor/deye_client.py   read-only API client: token cache, retries, call counter
src/solar_monitor/storage.py       SQLite schema and queries
src/solar_monitor/collector.py     CLI: --once, loop, --stats
tests/                             pytest suite, fixtures are redacted real responses
docs/DEYE_API_NOTES.md             what the API really returns
docs/DECISIONS.md                  decisions and why
data/                              git-ignored: database and raw API dumps
```

## Limitations

- Readings are only as fresh as the cloud: the logger uploads every 3 to 5 minutes.
- `--once` starts a new process, so it requests a new token each time (5 calls per run instead of 2). Use the loop mode for continuous collection.
- `gridPower`, `purchasePower` and `chargePower` come back as `null` from `station/latest` on this system; the inverter's device points (`TotalGridPower`, `DailyEnergyPurchased`, ...) carry those values.
- Business (organisation) accounts may need a `companyId` when requesting a token. Not needed for this account and not implemented.
