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
