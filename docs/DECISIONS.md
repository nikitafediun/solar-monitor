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

## 2026-12-07: Telegram bot (Phase 2)

- `python-telegram-bot` 22.8 (async). The bot process also runs the collector every `POLL_INTERVAL_MINUTES`, so one process does everything; the standalone collector CLI still works.
- The collector runs in a worker thread (`asyncio.to_thread`) because it uses blocking `requests` with backoff sleeps. SQLite is opened with `check_same_thread=False`; Python's sqlite3 here is built in serialized mode (`sqlite3.threadsafety == 3`).
- No JobQueue (it needs the extra APScheduler dependency): a plain asyncio task started in `post_init` and cancelled in `post_stop`.
- Owner-only: a `TypeHandler` in handler group -1 raises `ApplicationHandlerStop` for any other chat.
- Grid state comes from the inverter's `GridRelayStatus`, because `station/latest` returns `gridPower: null` on this system. The owner did not confirm whether a generator is wired to GEN or GRID; texts say "Сеть (вход GRID)" to stay accurate either way.
- Battery reserve for the runtime estimate: 20 % (owner's choice), configurable.
- Bot texts are Russian (the owner reads them); code and docs stay English.

## 2026-12-07: Generator data and alert threshold

- The owner has a generator but does not know which input (GEN or GRID) it uses, and it did not run today. The inverter still reported `GenDailyRunTime` ≈ 13 h with `DailyProductionGenerator` = 0, so run time is not treated as generator work. `/today` shows it on its own line as "счётчик инвертора, значение неясно". A generator line appears only with GEN voltage/frequency or generator energy.
- Low-battery alert at 30 %, battery reserve for the runtime estimate stays 20 %, so the alert comes before the inverter stops discharging.

## 2026-12-07: Running and secrets handling for the bot

- `run.sh` is the single entry point: it `exec`s the bot (which also runs the collector), so Ctrl+C reaches Python and the bot stops cleanly. Log in `data/logs/bot.log` with rotation.
- The token is entered with `scripts/set_token.sh` (`read -s`, written with the `printf` builtin so it never appears in a process argument list). Other `.env` lines were changed by small scripts that edit one key and print only the key name, so no `.env` content was shown.
- A test run (45 s, stopped with SIGINT) confirmed: one cycle collected data, exit code 0, no process left, and neither the token nor `api.telegram.org` URLs appear in the log.
- Battery runtime uses the measured discharge power when available. Real data showed the battery giving 807 W while the house used 695 W; dividing by the house load overestimated the runtime by about 16 %.

## 2026-12-07: Move to Cloudflare Workers (free plan)

Why: the Python bot stops when the development laptop sleeps. The owner already uses Cloudflare's free tier. The Python version stays in `src/` as the reference implementation.

Target: one TypeScript Worker in `worker/` with a Cron Trigger every 5 minutes (collector + alerts), a Telegram webhook (`/status`, `/today`) and a password-protected dashboard with a demo mode. Data in D1. Secrets only through `wrangler secret put`.

Free plan limits checked in the official docs on 2026-12-07 and compared with this project:

| Limit (Free) | Value | This project |
|---|---|---|
| Worker requests | 100,000/day | ~300 cron runs + bot + dashboard |
| CPU per invocation (HTTP and Cron) | 10 ms | JSON of ~5 KB and a few SQL statements; to be measured in stage 1 |
| Cron wall-clock | 15 min | waiting on fetch does not use CPU |
| Subrequests per invocation | 50 | usually 2 (Deye), at most ~7 |
| Cron Triggers per account | 5 | 1 |
| D1 queries per invocation | 50 (a batch counts as 1) | ~5 |
| D1 rows written | 100,000/day, index updates count | ~10 per run, ~3,000/day |
| D1 rows read | 5 million/day | dashboard 7-day view reads a few thousand rows |
| D1 database size | 500 MB | raw inverter JSON is ~4.2 KB per run (~1.3 MB/day), so raw JSON is kept 30 days; parsed columns (~20 MB/year) are kept |

Consequences for the design:
- One row per poll with ~15 parsed columns plus the raw JSON, instead of the Python version's 68 rows per reading (which would be ~40,000 writes/day with indexes).
- Deye token (valid ~60 days) and the station/device lists are cached in D1.
- At most two short retries on 429/5xx inside a run; the next cron run is the real retry.
- Charts are aggregated in SQL, not in JavaScript, to stay inside 10 ms CPU.

Stage 0 setup:
- Node.js v26.14.0 LTS from nodejs.org (SHA-256 checked) in `~/.local`, no admin rights.
- Wrangler 4, TypeScript, Vitest 5 with `@cloudflare/vitest-plugin` (tests run in local workerd).
- D1 database `solar-monitor`, location hint `weur` (close to Deye's eu1 server). Its id in `wrangler.jsonc` is an identifier, not a secret.
- npm did not run the install scripts of `esbuild` and `workerd`; tests and `wrangler` work without them.

## 2026-12-07: Stage 1 deployed; pause after a rejected Deye login

- The first cron runs after deploy were refused by Deye with code `2101025` "Incorrect password", and the third reply said "2 attempt remaining": Deye locks an account after a few wrong passwords. A collector retrying every 5 minutes would have locked it within 15 minutes.
- Immediate action: cron trigger removed and a `collect_paused` flag set in D1, so no fourth attempt was made.
- Permanent fix: a refused token request raises `DeyeAuthError` (API error code, or 4xx other than 429). The cron run then stores `collect_paused` and later runs stop before calling Deye. Network errors and 5xx do not pause: those are retried by the next run.
- The Python version logged in with the values in `.env`, so the Worker secrets are now copied from `.env` by `worker/scripts/push-deye-secrets.sh` through a pipe, instead of being typed again. The owner removes the flag by hand after that (README). In stage 2 the pause also sends a Telegram message.
- CPU time of the failed runs was 3 to 6 ms (limit 10 ms). The CPU time of a normal run is measured after the secrets are fixed.
- After the secrets were copied from `.env` the login worked. Normal runs make 2 Deye calls (station/latest, device/latest); the first run also fetched the token and the station and device lists (5 calls).

## 2026-12-07: Stage 2, Telegram bot on a webhook

- Time zone for "today" and the 21:00 summary is the `TIMEZONE` var, Europe/Kyiv (owner's decision). Deye's `regionTimezone` says Asia/Beirut: an installer setting, not used.
- Alert rules are pure functions that return messages together with their state change. The state is saved only after Telegram accepted the message: a repeated or half-failed cron run cannot duplicate an alert, and a failed send is retried by the next run.
- Data alerts keep the Python rules (reminder every 60 minutes while battery is low or data is stale). Failure alerts are sent once with a recovery message. "Deye not answering" needs two failed runs in a row, because one flaky run is retried 5 minutes later anyway.
- D1 errors: the alert state itself lives in D1, so when D1 cannot be written the message is limited to the run at minute 0 (at most once an hour).
- Webhook security: secret header compared in constant time (both sides hashed with SHA-256, then `crypto.subtle.timingSafeEqual`), owner's chat id checked, other chats get an empty 200 so Telegram does not retry them. `update_id` is stored after the answer went out, so a redelivery is answered once.
- The webhook always answers 200 after a valid secret, even if the reply failed: a retry storm from Telegram would not help, the error is logged.
- `setup-telegram.sh` copies the token and chat id from `.env` into Worker secrets through a pipe, creates the webhook secret with `openssl rand -hex 32`, and calls the Bot API from Python so the token is never in a shell variable or argv; network errors are caught so the token-bearing URL is never printed.
- "График" in the chat is a text sparkline of battery % per hour for 24 h; the real chart is the Mini App (stage 3). "Открыть дашборд" opens a placeholder page until then.
- Live data corrected three texts on the first day: the station reports `chargePower` as a negative number; the GEN input shows 103-122 V at 0 Hz with the generator off (induced voltage), so the generator now needs a frequency; "sun covers the load" was shown at night while the grid charged the battery. Fixed in the Worker and the Python reference.
- CPU per cron run measured 6 to 17 ms against the Free limit of 10 ms (the runs were not stopped). The bot no longer reads the raw JSON for the latest reading, and the time zone formatter is built once per isolate.

## 2026-12-07: Stages 3 and 4, Mini App dashboard and its access check

- The dashboard is a page served by the same Worker (`/app`, `/app.css`, `/app.js`): no framework and no build step, SVG drawn by hand (ring and chart). Values are inserted with `textContent` only. CSP allows scripts only from the Worker and `telegram.org` (the official `telegram-web-app.js`).
- Numbers come from the same functions as `/status` (`buildDashboard` uses `Snapshot` and `estimateBattery`); a test checks that the dashboard and `/status` show the same values for the same reading.
- Access (stage 4) was built together with the page, so the data API was never public: `POST /api/dashboard` needs `Authorization: tma <initData>`. The signature is checked as documented by Telegram (data-check-string of all fields except `hash`, secret = HMAC-SHA256("WebAppData", bot token), constant-time compare), `auth_date` must be under 24 h old and `user.id` must be the owner. No password.
- Demo mode (`GET /api/dashboard?demo=1`) never reads D1: it builds a made-up reading and curves, so screenshots for the README contain no real data.
- Migration `0002` adds an index on `readings.fetched_at`; the 24 h, 7 day and "today" queries filter on that column instead of scanning the table. Cost: one more row write per reading.

## 2026-12-08: Stage 5, health check and pre-publication review

- `/health` is 200 only if the last successful collection is at most 15 minutes old, else 503. The mark (`kv.last_collect`) is written in the same D1 batch as the readings, so it moves only when data was really saved. The answer contains only the age, nothing about the house. UptimeRobot (free, 5 min) watches it; setup steps are in the README.
- README rewritten around the Worker, with an "Operations" table: every message the bot can send, what it means and what to do.
- Screenshots come from demo mode only (made-up data, no URL visible). The ring's CSS animation was removed: it added nothing and left screenshots half-drawn.
- `scripts/check_publish.py` searches all tracked files and every commit for `.env` values (and the password's SHA-256), the personal fields of the real Deye responses in `data/`, bot tokens, `*.workers.dev` subdomains and e-mail addresses, printing only what kind was found. Run by Claude without `.env`: nothing found in 26 commits. The owner then ran the full check including `.env` (20 values, 27 commits): nothing found.
- Commit author e-mail was a personal address. Before the first push (owner's decision) the whole history was rewritten to the GitHub noreply address, and the repository's git config uses it from now on. A bundle of the old history is kept in the git-ignored `data/`.
- Licence: MIT (owner's decision), so the code can be read and reused.
- Deye Developer Agreement (version of 1 Jan 2025, linked from the signed-in Application page) was read before publishing. It does not forbid publishing your own application's code and says the developer keeps the rights to it. What it forbids is handled: keys and tokens are never in git, the collector polls well under the quota, and the README says the project is not affiliated with or endorsed by Deye.

## 2026-12-08: Member access by invite link

- Owner's request: other people join by a link; the owner sees who has access and can remove anyone. Owner's decision: no "last seen" or activity data at all, and only the owner sees the lists.
- Defaults chosen (the owner can change them): every join needs the owner's «Разрешить»; a link works once and for 24 hours; members get the house alerts (battery, grid, stale data, 21:00 summary) and the technical ones (Deye login, Deye down, D1, quota) go to the owner only.
- The link is a Telegram deep link `t.me/<bot>?start=<code>`; the code is 16 random bytes in base64url. D1 keeps only its SHA-256, so a database copy has no working links. Using it is one `UPDATE ... WHERE used_by IS NULL AND revoked = 0 AND expires_at > now RETURNING id`, so two people cannot both use one link.
- The owner stays the `TELEGRAM_ALLOWED_CHAT_ID` secret, not a row in D1: nobody can remove or replace the owner through the bot.
- Roles are looked up on every update and every dashboard request, so removal takes effect at once (the open dashboard stops at its next refresh, within a minute). Only private chats count (chat id = user id); groups and other bots are ignored.
- `checkInitData` now only proves who opened the Mini App; the caller decides access from the members table.
- House alerts are committed on the owner's delivery; copies to members are best effort, so a member who blocked the bot cannot cause repeats.
- Live data texts: with the grid on, the inverter reports 0 W house load because the house runs from the grid directly. The bot now says the load is not visible instead of "0 W", and `/today` says its consumption covers outages only. A battery draw under 50 W (15 W seen) is standby: no "22 days left" estimate. Same change in the Python reference.

## 2026-12-09: Today's energy from lifetime counters

- The 21:00 summary of 2026-12-08 said "charged 0.1 kWh" while the battery went from 59 % to 96 % twice on grid power. Checked read-only against the stored raw JSON: `DailyChargingEnergy` misses grid charging and `DailyEnergyPurchased` stays 0 on this system; `TotalChargeEnergy` / `TotalDischargeEnergy` are right (details in DEYE_API_NOTES.md).
- Charged/discharged today = lifetime counter now − the reading closest to local midnight (within 10 minutes; one before midnight counts only within that window). Without such a reading the figures start at the first reading of the day and the text says from when. A counter that goes backwards gives no figure instead of a negative one. If the lifetime counters are missing, the text falls back to the daily counters with a note that they miss grid charging.
- Grid import has no usable counter, so it is a trapezoid integral of `TotalGridPower` (import only, export ignored) between neighbouring readings, clipped at midnight. Intervals longer than 15 minutes are not filled in; they are listed as gaps. The line says it is approximate and covers only what the inverter took, not the whole house. Integrating 8 December gives 7.0 kWh.
- Balance check: SOC at the start + (charged − discharged) / capacity, clamped to 0-100 %, against the SOC now. Allowed difference: 8 points + 10 % of the day's throughput in points, because conversion losses and the BMS's own SOC estimate drift more on busy days. 8 December: 75 % → expected 100 %, real 95 %, allowed ±18.5: in order. With the old "0.1 kWh" it would have expected 36 %: flagged. It is a line in `/today` and the summary, not an alert.
- Storage: migration 0004 adds two nullable columns and fills them from the raw JSON still kept (30 days), so the figures are right from the first day. Nullable columns mean the old code keeps working before the deploy and after a rollback. The Python reference already stores every data point, so it only needed a query.
- No extra Deye calls: both counters already come in every `device/latest` answer. The generator and `GenDailyRunTime` are unchanged (owner's decision).
- Any error while loading these figures falls back to the previous text, so `/today` and the summary always answer.

## 2026-12-09: Bot texts reworked

- Owner's request: the answers read as one block with long brackets. Samples of every answer were made from real readings and agreed with the owner line by line before any code changed.
- One emoji per section (☀️ sun, 🔋 battery, 🔌 grid, 🏠 house, ℹ️ data time) and ⚠️ only for something that needs attention, so a normal day has no warnings.
- `/status`: sun shows "now" and "today" in one line; the runtime keeps "при неизменной нагрузке" (owner: the estimate holds only at the current load). The grid line says what the number is: "инвертор берёт N" (the house is fed past the inverter), with "(заряжает батарею)" when it does. "Break"/"Pull-in" moved to the battery button with a plain meaning.
- `/today`: "≈" marks the grid estimate, and the line under it says it is only what the inverter took, not the whole house (owner chose this wording over a footnote). Our own min/max and PV peak sit in the battery and sun lines. `GenDailyRunTime` moved to the battery button, unchanged.
- «Батарея»: stored kWh instead of the runtime formula, today's balance in detail, technical values spelled out.
- «График»: bars scaled from the day's lowest to highest hour (a 0-100 scale made 59-96 % look flat), hour labels, and when the grid was gone and when it charged the battery. Bars and labels go into `<pre>`, so this one message is sent with `parse_mode: HTML` and its text is escaped. A rendered image was not used: Workers cannot draw one without an outside service or a new dependency.
- Alerts: the same texts with an emoji in front; grid lost and battery low now say how long the battery lasts; grid back gives the battery %. When and to whom alerts go is unchanged. The dashboard is unchanged.
- The Python reference has the same `/status`, `/today` and alert texts; it never had the battery and chart buttons.

