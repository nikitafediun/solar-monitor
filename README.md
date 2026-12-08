# solar-monitor

Read-only monitoring for a home Deye hybrid solar system (8 kW inverter, 10 kWh battery) through the official Deye Cloud OpenAPI. It runs 24/7 on Cloudflare's free plan: a cron job collects readings every 5 minutes, a Telegram bot answers questions and sends alerts, and a Telegram Mini App shows a dashboard. Everything is controlled from Telegram; no computer at home has to stay on.

| Dark theme | Light theme | 7 days |
|---|---|---|
| ![Dashboard, dark theme](docs/screenshots/dashboard-demo-dark.png) | ![Dashboard, light theme](docs/screenshots/dashboard-demo-light.png) | ![Dashboard, 7 day chart](docs/screenshots/dashboard-demo-7days.png) |

Screenshots are from the demo mode (`/app?demo=1`): the values are made up.

A personal project, not affiliated with or endorsed by Deye. "Deye" and "Deye Cloud" are used only to name the system and API this code talks to.

## Architecture

```mermaid
flowchart LR
  inv["Deye inverter<br/>+ Wi-Fi logger"] -->|every 3-5 min| cloud["Deye Cloud<br/>OpenAPI"]
  subgraph cf["Cloudflare (free plan)"]
    cron["Cron Trigger<br/>every 5 min"] --> worker["Worker<br/>(TypeScript)"]
    worker <--> d1[("D1 (SQLite)<br/>readings, kv, api_calls")]
  end
  worker -->|read-only HTTPS,<br/>2 calls per run| cloud
  tg["Telegram"] -->|webhook + secret header| worker
  worker -->|answers, alerts,<br/>21:00 summary| tg
  tg -->|Mini App + signed initData| worker
  up["UptimeRobot"] -->|GET /health| worker
```

| Part | File | What it does |
|---|---|---|
| Collector | `worker/src/collector.ts`, `deye.ts` | `station/latest` + `device/latest` per run; token (valid ~60 days) and device list cached in D1; one row per reading |
| Alerts | `worker/src/alerts.ts`, `notify.ts` | rules as pure functions; a state change is saved only after Telegram accepted the message |
| Energy | `worker/src/energy.ts` | today's battery charge/discharge = lifetime counter now − at midnight; grid import from power between readings; battery balance check |
| Chart | `worker/src/chart.ts` | the «График» text: hourly bars in `<pre>` (sent as Telegram HTML), outages and grid charging |
| Bot | `worker/src/bot.ts` | `/status`, `/today`, `/ping`, buttons; webhook secret, owner-only, redelivery-safe |
| Dashboard | `worker/src/app-page.ts`, `dashboard.ts` | Mini App page and its API |
| Access | `worker/src/webapp-auth.ts` | Telegram `initData` signature and owner id |
| Health | `worker/src/index.ts` | `/health` is 200 only if the last collection is at most 15 minutes old |

The Python version in `src/` was the first implementation (it ran on a Mac). It stays as the reference: the Worker's texts are checked against the same expectations.

## Features

- **Telegram bot.** `/status` (sun, house load, battery % and power, approximate runtime, grid, data age), `/today` (today's energy: battery charged/discharged from the inverter's lifetime counters, grid import estimated from power, a battery balance check, plus our own min/max), `/ping`. Buttons under every answer: Статус, Сегодня, Батарея (time left, stored kWh, today's charge and the balance in detail, voltage, capacity, grid relay), График (battery % per hour for 24 h, with when the grid was gone and when it charged the battery), and «Открыть дашборд». Texts use one emoji per section (☀️ 🔋 🔌 🏠) and ⚠️ only when something needs attention.
- **Alerts:** battery below 30 % and grid lost (both with how long the battery lasts at the current load), grid back (with the outage length and battery %), no new data for 20 minutes.
- **Failure alerts:** Deye not answering (two runs in a row), Deye login rejected, more than 80 % of the monthly Deye quota used, D1 write errors. Each is sent once, then «снова работает» on recovery.
- **Daily summary** at 21:00 Europe/Kyiv.
- **Dashboard** (Telegram Mini App): battery ring (green above 60 %, amber 30-60 %, red below 30 %), charge/discharge power and runtime, sun/house/grid cards, battery chart for 24 h or 7 days. Telegram theme colours.
- **Shared access.** The owner sends `/invite` and gets a single-use link valid for 24 hours. Whoever opens it is shown to the owner with «Разрешить» / «Отклонить» buttons. `/members` lists everyone with access (name, @username, since when, which invite) with a «Удалить» button; `/invites` lists unused links with «Отозвать». Removal works on the member's next message or dashboard refresh. Members get `/status`, `/today`, the buttons, the dashboard, and the house alerts (battery, grid, stale data, daily summary); technical failure alerts go to the owner only. No activity is recorded: the list shows who has access, not when they last looked.
- **Idempotent:** a repeated cron run or a redelivered Telegram update never produces a duplicate row or message.

## Operations

What each message means and what to do. The texts are the ones the bot sends.

| Message | What happened | What to do |
|---|---|---|
| «🪫 Заряд батареи N%, ниже порога 30%. ⏳ Хватит примерно на …» | Battery is low; a reminder comes every hour while it lasts. The time is to the 20 % reserve at the current load | Turn off heavy loads (boiler, heater, oven). Check `/status`: "хватит примерно на …" is the time left down to the 20 % reserve at the current load. |
| «✅ Заряд батареи восстановился» | Back at 35 % or more | Nothing. |
| «⚡ Сеть пропала. 🔋 N%, хватит примерно на …» | The inverter's grid relay opened: power cut, or the grid breaker is off | Check whether it is a general outage. The house runs on battery and sun; watch the battery alert. |
| «✅ Сеть вернулась. Её не было … 🔋 Батарея: N%» | Grid is back | Nothing; the outage length and the battery level are in the message. |
| «📡 Нет новых данных уже N мин» | Deye Cloud has no fresh reading from the station | Check the house internet and the Wi-Fi logger on the inverter. If the message also says «Облако Deye тоже не отвечает», the problem is on Deye's side: wait. |
| «✅ Данные снова поступают» | Fresh data again | Nothing. |
| «⛔ Сбой: облако Deye не отвечает» | Two cron runs in a row could not reach Deye (5xx, timeout) | Usually temporary. If it lasts hours, check [Deye's developer portal](https://developer.deyecloud.com) for announcements. |
| «⛔ Сбой: Deye отклонил вход» | Deye refused the login (password changed, app secret revoked). Collection is **paused** so Deye does not lock the account | Fix the value in `.env`, then follow [If Deye rejects the login](#if-deye-rejects-the-login). |
| «⚠️ Использовано N% месячного лимита вызовов Deye» | More than 80 % of the 100,000 calls/month | See the "Deye calls" query below. Normal use is ~17,500/month; something is calling too often. |
| «⛔ Сбой: не удалось записать данные в базу D1» | D1 refused a write (at most one message per hour) | Look at the [Cloudflare status page](https://www.cloudflarestatus.com) and the Worker logs (`npx wrangler tail solar-monitor`). |
| «✅ Вход в Deye снова работает», «✅ Deye снова работает», «✅ Запись в базу D1 снова работает» | Recovery | Nothing. |
| «⚠️ Цифры батареи не сходятся» (in `/today` and the summary; details under «Батарея») | Battery % at midnight plus today's charged − discharged does not land near the % now, even allowing for losses | Nothing urgent: the inverter's counters may be off for that day. If it repeats, compare with the Deye app. |
| «⚠️ Пропуски в замерах, не учтены» (in `/today`) | Readings were missing for more than 15 minutes; the grid estimate leaves that time out | Nothing; it explains why «Из сети» may be low. |
| «Запрос доступа: Имя (@username), id …» | Someone opened one of your invite links | «Разрешить» if you know this person, otherwise «Отклонить». Check the full list any time with `/members`. |
| UptimeRobot e-mail "solar-monitor is DOWN" | `/health` answered 503: no successful collection for 15 minutes, or the Worker is unreachable | Send `/ping` to the bot. Then `npx wrangler tail solar-monitor` to see the cron runs. |

Useful commands, from `worker/`:

```bash
npx wrangler tail solar-monitor                       # live logs, one JSON line per event
npx wrangler d1 execute solar-monitor --remote --command "SELECT datetime(fetched_at,'unixepoch') AS t, battery_soc, consumption_power, grid_relay FROM readings ORDER BY id DESC LIMIT 5"
npx wrangler d1 execute solar-monitor --remote --command "SELECT day, SUM(count) AS calls FROM api_calls GROUP BY day ORDER BY day DESC LIMIT 7"   # Deye calls
npx wrangler d1 execute solar-monitor --remote --command "SELECT key, datetime(updated_at,'unixepoch') FROM kv"   # pause flag, alert states, last collection
```

### If Deye rejects the login

Deye locks an account after a few wrong passwords. So when the token request is refused, the Worker writes a `collect_paused` flag to D1 and every later cron run stops before calling Deye. To recover, from the project folder:

```bash
./worker/scripts/push-deye-secrets.sh       # copies DEYE_* from .env into Worker secrets; prints key names only
cd worker && npx wrangler d1 execute solar-monitor --remote --command "DELETE FROM kv WHERE key = 'collect_paused'"
```

The next cron run (within 5 minutes) tries once. If it is refused again, the flag comes back and nothing else happens.

### Updating the Worker safely

Order matters when an update adds a migration: copy the database, apply the migration, then deploy the code. The new columns are nullable, so the old code keeps working between the two steps, and after a rollback.

```bash
cd worker
npx wrangler d1 export solar-monitor --remote --output=../data/backup-$(date +%Y%m%d-%H%M).sql   # 1. copy (git-ignored data/)
npx wrangler d1 migrations list solar-monitor --remote      # 2. see what is pending
npx wrangler d1 migrations apply solar-monitor --remote     #    and apply it
npx wrangler deploy                                         # 3. new code
```

Check with `/today` in the bot and `npx wrangler tail solar-monitor` for a cron run or two.

To go back: `npx wrangler rollback` returns the previous version of the code in seconds; the extra columns do not bother it, so the migration needs no undo. Only if data itself were damaged: `npx wrangler d1 time-travel restore solar-monitor --timestamp=<unix time before the migration>` (D1 keeps 7 days on the free plan), or load the export into a new database.

### Uptime monitoring with UptimeRobot

`GET /health` answers 200 `{"ok": true, ...}` when the last successful collection is at most 15 minutes old, and 503 otherwise. It shows only that age, nothing about the house.

1. Create a free account at [uptimerobot.com](https://uptimerobot.com).
2. **Add New Monitor** → type **HTTP(s)**.
3. URL: `https://<your-worker>.workers.dev/health`. Interval: 5 minutes.
4. Alert contact: your e-mail (UptimeRobot can also notify Telegram).
5. Save. Within a few minutes the monitor should be "Up". A 503 makes it "Down" and sends the alert.

Each check is one Worker request; 288 a day is far below the free 100,000.

## Setup from a clean checkout

You need: a Deye Cloud account and a developer app (App ID, App Secret) from [developer.deyecloud.com](https://developer.deyecloud.com), a Telegram bot token from @BotFather, a free Cloudflare account, Node.js 22.12+ and Python 3.11+ (the setup scripts use it to read `.env`).

1. **Python and `.env`** (from the project folder):
   ```bash
   python3 -m venv .venv
   source .venv/bin/activate
   pip install -r requirements.txt
   cp .env.example .env
   open -e .env          # fill in DEYE_*, then TELEGRAM_* as below
   ```
   `./scripts/set_token.sh` writes the bot token into `.env` with hidden input. Send `/start` to your bot, then `python -m solar_monitor.bot --whoami` prints your chat id for `TELEGRAM_ALLOWED_CHAT_ID`.
2. **Worker** (from `worker/`):
   ```bash
   npm install
   npx wrangler login
   npx wrangler d1 create solar-monitor --location weur    # put the printed database_id into wrangler.jsonc
   npx wrangler d1 migrations apply solar-monitor --remote
   npx wrangler deploy                                      # prints your https://<name>.workers.dev URL
   ```
3. **Secrets** (from the project folder). Values go from `.env` through a pipe into `wrangler secret put`; nothing is printed:
   ```bash
   ./worker/scripts/push-deye-secrets.sh
   ./worker/scripts/setup-telegram.sh https://<your-worker>.workers.dev
   ```
   The second script also creates the webhook secret, registers the webhook and the command menu.
4. **Check:** send `/status` to the bot, press «Открыть дашборд», and open `https://<your-worker>.workers.dev/health` (200 after the first cron run).

Settings are plain vars in `worker/wrangler.jsonc`: `TIMEZONE` (Europe/Kyiv; Deye's own `regionTimezone` is an installer setting and was wrong here), `BATTERY_ALERT_PERCENT`, `BATTERY_RESERVE_PERCENT`, `STALE_DATA_MINUTES`, `DAILY_SUMMARY_HOUR`, `DEYE_MONTHLY_QUOTA`.

Telegram allows either polling or a webhook. To go back to the Python bot: `./worker/scripts/setup-telegram.sh --off`, then `./run.sh`.

## Security and privacy

- Read-only against Deye: the client refuses any path that is not a monitoring endpoint (`/order/...` and `/strategy/...` control endpoints can never be called). This system powers a real house.
- Secrets live only in Cloudflare Worker secrets and the git-ignored `.env`. The scripts never print them or pass them as command-line arguments. Logs contain no tokens.
- Telegram webhook: the `X-Telegram-Bot-Api-Secret-Token` header is compared in constant time. Only private chats of the owner and approved members are answered; the role is looked up on every update. Strangers get silence, except for a valid invite link.
- Invites: 16 random bytes per link, only the SHA-256 is stored in D1, single use (one atomic `UPDATE`), 24 hours, revocable. Every join needs the owner's approval. The owner is the `TELEGRAM_ALLOWED_CHAT_ID` secret and cannot be removed through the bot.
- Dashboard API: real data only with Telegram's signed `initData` (HMAC-SHA256 with the bot token, under 24 hours old) of the owner or an approved member. Strict Content-Security-Policy on the page; values are inserted as text only.
- No personal data in git: test fixtures are redacted real responses; raw dumps stay in the git-ignored `data/`. Raw JSON in D1 is cleared after 30 days.
- Deye quota (~100,000 calls/month, 60/minute): 2 calls per run, ~17,500 a month; every call is counted in D1.

## How it was built

The project was developed together with [Claude Code](https://claude.com/claude-code); commits it helped with carry a `Co-Authored-By` line. The rules it worked under are in the repository: [`CLAUDE.md`](CLAUDE.md) (never read or print secrets, read-only against Deye, respect the API quota, no personal data in git) and [`.claude/settings.json`](.claude/settings.json), which blocks it from reading `.env`. Design decisions and the reasons for them are in [`docs/DECISIONS.md`](docs/DECISIONS.md); every feature was checked against live data before it was committed.

## Tests

```bash
cd worker && npm test          # 151 Vitest tests in local workerd, fake fetch, local D1
cd worker && npm run typecheck
pytest                         # 119 tests of the Python reference version
```

No test touches the network. Fixtures are redacted real API responses.

## Python reference version

The first version (`src/solar_monitor/`) polls Deye from a Mac, stores readings in SQLite (`data/solar.db`) and runs the bot with long polling (`python-telegram-bot` 22).

```bash
python -m solar_monitor.collector --once    # one cycle, prints a summary
python -m solar_monitor.collector --stats   # API call counts and latest reading, no API calls
./run.sh                                    # bot + collector; Ctrl+C stops it; log in data/logs/bot.log
```

## Layout

```
worker/src/          Cloudflare Worker (TypeScript): collector, alerts, bot, member access, Mini App, auth
worker/migrations/   D1 schema
worker/test/         Vitest suite
worker/scripts/      push-deye-secrets.sh, setup-telegram.sh
src/solar_monitor/   Python reference version
tests/               pytest suite; fixtures/ are redacted real API responses
docs/DEYE_API_NOTES.md   what the Deye API really returns
docs/DECISIONS.md        decisions and why, with dates
docs/screenshots/        demo-mode screenshots
data/                git-ignored: local database and raw API dumps
```

## Limitations

- **CPU on the free plan.** A cron run (two Deye calls, a D1 batch, alert rules) measured 6 to 17 ms of CPU against the documented 10 ms limit. All runs completed so far. If Cloudflare starts stopping them, `/health` goes red; the fix would be to split collection and alerts into separate runs, or the $5 paid plan.
- **Data is as fresh as Deye Cloud:** the logger uploads every 3 to 5 minutes, so alerts can be up to ~10 minutes late.
- **Field names come from observation.** `GridRelayStatus` "Break" is the only no-grid value seen; any other value counts as grid present. If a generator feeds the GRID input, the bot cannot tell it from the utility grid. `chargePower` arrives as a negative number. The GEN input shows ~100-120 V at 0 Hz with the generator off, so a generator counts as running only with a frequency. `GenDailyRunTime` is shown but its meaning is unclear.
- **The inverter's daily energy counters are unreliable here.** `DailyChargingEnergy` leaves out charging from the grid (it always equals the solar figure), and `DailyEnergyPurchased` stays at 0 while the grid charges the battery at 3.7 kW. So `/today` takes charged/discharged from the lifetime counters (`TotalChargeEnergy`, `TotalDischargeEnergy`: value now minus the reading closest to midnight) and estimates grid import by integrating `TotalGridPower` between readings. That estimate covers only what the inverter took, not the whole house, and leaves out gaps longer than 15 minutes, which it names. A balance check (battery % at midnight + charged − discharged vs % now, with an allowance for losses that grows with the energy moved) shows whether the figures add up.
- **One station, one inverter.** The code reads all stations but the bot and dashboard show the newest reading.
- **House load is visible only during outages.** In this house the home runs from the grid directly while the grid is on (the inverter reports 0 W load and 0 W on its CT); the inverter carries the house only when the grid is gone. So with the grid on the bot says the load is not visible instead of "0 W", and "today's consumption" covers outage time only. Measuring the house all the time would need a CT on the house feed.
- **The runtime estimate is approximate:** it is not shown when the battery gives less than 50 W (the inverter's own standby draw), and otherwise assumes the current load continues and uses the inverter's rated capacity.
- **Deye Developer Agreement** ([text](https://eu1.deyecloud.com/EU-DeyeCloudDeveloperAgreement-en.html), version of 1 Jan 2025). It allows use of the API for monitoring your own plants; you keep the rights to your own application. It forbids passing your AppID, AppSecret or token to anyone, commercial resale of API access, overloading Deye's servers, and implying Deye's endorsement. Each user of this code needs their own Deye developer application and must accept the agreement themselves.
- Organisation (business) Deye accounts may need a `companyId` for the token. Not implemented.

## License

MIT, see [LICENSE](LICENSE).
