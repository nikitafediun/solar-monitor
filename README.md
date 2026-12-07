# solar-monitor

Read-only monitoring for a home Deye hybrid solar system (8 kW inverter, 10 kWh battery) through the official Deye Cloud OpenAPI. A collector stores readings in SQLite and a Telegram bot answers `/status` and `/today` and sends alerts.

Status: Phase 2 (Telegram bot) done. See `CLAUDE.md` for the full plan.

## How it works

```
Deye inverter --(Wi-Fi logger, every ~5 min)--> Deye Cloud
                                                    |
                         HTTPS, read-only OpenAPI   v
                     solar_monitor.collector  -->  data/solar.db (SQLite)
                              ^                           |
                              | every 5 min               v
                     solar_monitor.bot  <------  status.py / alerts.py
                              |
                              v
                       Telegram (owner's chat only)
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

## Cloudflare Workers version (in progress)

The project is moving to Cloudflare's free plan so it runs 24/7 without the Mac. The TypeScript Worker lives in `worker/`; the Python version in `src/` stays as the reference implementation.

```
Deye inverter --(Wi-Fi logger)--> Deye Cloud
                                      ^
                 read-only HTTPS,     |  2 calls per run
                 token cached in D1   |
   Cron Trigger */5 * * * *  -->  Worker (worker/src/index.ts)  -->  D1 "solar-monitor"
                                                                     readings, kv, api_calls
```

Done so far:
- stage 1: the cron collector (2 Deye calls per run, token and device list cached in D1);
- stage 2: the Telegram bot on a webhook (`/status`, `/today`, `/ping`, buttons Статус / Сегодня / Батарея / График / «Открыть дашборд»), alerts (battery below 30 %, grid lost and back, no data for 20 minutes), failure alerts (Deye not answering, login rejected, 80 % of the monthly quota, D1 write errors) and a daily summary at 21:00 Europe/Kyiv.
- stage 3: the dashboard as a Telegram Mini App (`/app`): battery ring, sun/house/grid cards, battery chart for 24 h or 7 days, Telegram theme colours, and a demo mode with made-up data (`/app?demo=1`);
- stage 4: the dashboard API answers only to the owner: Telegram's signed `initData` is checked (HMAC-SHA256 with the bot token, under 24 h old, `user.id` = `TELEGRAM_ALLOWED_CHAT_ID`).

Coming next: `/health` with a freshness check, operations guide, screenshots.

Setup, from `worker/` (Node.js 22.12+):

```bash
npm install
npx wrangler login
npx wrangler d1 migrations apply solar-monitor --remote
npx wrangler deploy
npx wrangler secret put DEYE_APP_ID        # then DEYE_APP_SECRET, DEYE_EMAIL, DEYE_PASSWORD
```

Secrets are only set with `wrangler secret put`; nothing secret is in `wrangler.jsonc` or git. Until all four Deye secrets exist, cron runs are skipped without calling Deye.

Check it:

```bash
npm test                                    # vitest in local workerd, fake fetch, local D1
npx wrangler tail solar-monitor             # live logs: one JSON line per run
npx wrangler d1 execute solar-monitor --remote --command "SELECT datetime(fetched_at,'unixepoch') AS t, battery_soc, consumption_power, grid_relay FROM readings ORDER BY id DESC LIMIT 5"
```

### Telegram bot on the Worker

The webhook is `POST /telegram`. It answers only when the `X-Telegram-Bot-Api-Secret-Token` header matches `TELEGRAM_WEBHOOK_SECRET`, and only to `TELEGRAM_ALLOWED_CHAT_ID`. A redelivered update (same `update_id`) is answered once. Alerts are saved as "sent" only after Telegram accepted them, so a repeated cron run neither duplicates nor loses a message.

Telegram allows either polling or a webhook, not both. Stop the Python bot first (Ctrl+C in its window), then from the project folder:

```bash
./worker/scripts/setup-telegram.sh https://<your-worker>.workers.dev   # secrets from .env, random webhook secret, setWebhook, commands
./worker/scripts/setup-telegram.sh --off                               # back to the Python bot
```

Settings are plain vars in `worker/wrangler.jsonc`: `TIMEZONE` (Europe/Kyiv; Deye's own `regionTimezone` is an installer setting and is wrong here), `BATTERY_ALERT_PERCENT`, `BATTERY_RESERVE_PERCENT`, `STALE_DATA_MINUTES`, `DAILY_SUMMARY_HOUR`, `DEYE_MONTHLY_QUOTA`.

### Dashboard (Telegram Mini App)

Open it with the «Открыть дашборд» button under any bot answer. Opened in a normal browser it shows only a hint, because real data needs Telegram's signature. `https://<your-worker>.workers.dev/app?demo=1` shows the same screen with made-up data (used for the screenshots).

### If Deye rejects the login

Deye locks an account after a few wrong passwords. So when the token request is refused, the Worker writes a `collect_paused` flag to D1 and every later cron run stops before calling Deye (log line `collect_paused`). To recover, from the project folder:

```bash
./worker/scripts/push-deye-secrets.sh       # copies DEYE_* from .env into Worker secrets; prints key names only
cd worker && npx wrangler d1 execute solar-monitor --remote --command "DELETE FROM kv WHERE key = 'collect_paused'"
```

The next cron run (within 5 minutes) tries once more. If it is refused again, the flag comes back and nothing else happens.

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

## Telegram bot

1. In Telegram, open **@BotFather**, send `/newbot`, choose a name and a username ending in `bot`. BotFather replies with a token like `123456789:AA...`.
2. Run `./scripts/set_token.sh` and paste the token. Input is hidden; the script writes only the `TELEGRAM_BOT_TOKEN=` line of `.env` and prints nothing.
3. Open your new bot in Telegram and send `/start` (type it; the Start button is only shown the first time).
4. Run `python -m solar_monitor.bot --whoami`. It prints the chat ids that wrote to the bot; put yours into `.env` as `TELEGRAM_ALLOWED_CHAT_ID=...`.
5. Run `./run.sh`. It starts the bot, which sends "Бот запущен", answers `/status`, `/today`, `/help`, collects data every `POLL_INTERVAL_MINUTES` and sends alerts. One command runs everything; there is no separate collector process. Ctrl+C stops it. The log goes to the terminal and to `data/logs/bot.log` (rotated at 1 MB, 3 files kept).

Every update whose chat id is not `TELEGRAM_ALLOWED_CHAT_ID` is dropped before any command runs.

`/status` shows PV, home load, battery SOC and direction, an **approximate** battery runtime, grid state, today's PV energy and how old the data is. The runtime is `(SOC − BATTERY_RESERVE_PERCENT) × capacity ÷ drain`. Drain is the measured battery discharge power while the battery is discharging (it is about 110 W above the house load here: inverter losses), otherwise load − PV. Capacity is the inverter's `BatteryRatedCapacity × BatteryVoltage` (about 10.4 kWh here) unless `BATTERY_CAPACITY_KWH` is set. The formula is printed next to the number.

Alerts (state and cooldown stored in SQLite, so restarts do not resend them):

| Alert | When | Repeats |
|---|---|---|
| Low battery | SOC below `BATTERY_ALERT_PERCENT`; clears at threshold + `BATTERY_RECOVER_MARGIN` | every `ALERT_REPEAT_MINUTES` |
| Grid lost / restored | inverter `GridRelayStatus` changes to / from `Break` (restore message includes outage length) | once per change |
| No new data | newest cloud timestamp older than `STALE_DATA_MINUTES` (the cloud lags 5 to 7 min) | every `ALERT_REPEAT_MINUTES` |

The generator line appears only when the inverter reports voltage or frequency on its GEN input, or generator energy today. The inverter's `GenDailyRunTime` counter showed about 13 h on a day the generator did not run, so `/today` shows it separately, labelled as an inverter counter of unclear meaning.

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
src/solar_monitor/status.py        /status and /today texts, battery runtime estimate
src/solar_monitor/alerts.py        alert rules with cooldown
src/solar_monitor/bot.py           Telegram bot (python-telegram-bot 22)
run.sh                             start bot + collector, log to data/logs/bot.log
scripts/set_token.sh               store the BotFather token in .env with hidden input
tests/                             pytest suite, fixtures are redacted real responses
docs/DEYE_API_NOTES.md             what the API really returns
docs/DECISIONS.md                  decisions and why
data/                              git-ignored: database and raw API dumps
```

## Limitations

- Readings are only as fresh as the cloud: the logger uploads every 3 to 5 minutes.
- `--once` starts a new process, so it requests a new token each time (5 calls per run instead of 2). Use the loop mode for continuous collection.
- `gridPower`, `purchasePower` and `chargePower` come back as `null` from `station/latest` on this system; the inverter's device points (`TotalGridPower`, `DailyEnergyPurchased`, ...) carry those values.
- Grid state relies on `GridRelayStatus`. Only the value `Break` (no grid) has been seen so far; any other value is treated as "grid present". If a generator is wired to the GRID input, the bot cannot tell it from the utility grid.
- The bot stops when the Mac sleeps; 24/7 hosting is Phase 4.
- `/today` uses the inverter's daily counters, which reset at the inverter's midnight; the min/max from our own readings use the computer's local midnight.
- Business (organisation) accounts may need a `companyId` when requesting a token. Not needed for this account and not implemented.
