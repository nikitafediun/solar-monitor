# solar-monitor

Read-only monitoring of a home Deye hybrid solar system (8 kW inverter, 10 kWh battery) through the official Deye Cloud OpenAPI, with a Telegram bot for status and alerts and a Telegram Mini App dashboard. The repository is public, so code quality, tests and the README matter as much as the features.

Production runs on Cloudflare Workers (`worker/`, TypeScript, cron + D1). The Python package in `src/` is the reference implementation of the same logic and keeps its tests.

## How to work in this repo

- Before writing a larger piece of code, state in two or three sentences what you are about to build and why, then build it.
- Give step-by-step instructions with exact paths and commands, and say how to verify each step.
- Look for ready-made tools only when clearly worth it. Read the code and licence before borrowing anything and say what you took. Do not add a dependency just because it exists.
- Ask before installing anything; ask only for decisions the owner must make.

## Hard rules

1. **Never read, print, log or commit secrets.** Do not open `.env` and never echo its values; a local Claude Code setting denies reading it. Worker secrets are set with `wrangler secret put` by the owner. If a credential is needed for a test, ask the owner to run the command.
2. **Read-only against Deye.** Use only monitoring endpoints. Never call any `/order/...` or `/strategy/...` control endpoint, never write to inverter registers. This system powers a real house.
3. **Respect the API quota.** About 100,000 calls per month and 60 per minute. Poll no faster than every 2 minutes (the Worker uses 5). Cache the station and device lists, back off on 429 and 5xx, count every call.
4. **The bot answers only the owner and approved members.** The owner is the `TELEGRAM_ALLOWED_CHAT_ID` secret; members are approved by the owner (`worker/src/members.ts`). Check the role on every update and every dashboard request.
5. **Parse defensively.** Field names come from observed responses (`docs/DEYE_API_NOTES.md`); keep the raw JSON of each reading and do not invent field names.
6. **No personal data in git.** Station address, coordinates, serial numbers, raw API dumps, the Worker URL and chat ids stay out of tracked files; real dumps live only in the git-ignored `data/`. Run `scripts/check_publish.py` before publishing.

## Stack

- Worker: TypeScript, Wrangler, D1, Vitest with `@cloudflare/vitest-plugin`.
- Reference: Python 3.11+, `requests`, `python-dotenv`, SQLite, `pytest`, `python-telegram-bot`.
- Decisions and their reasons go into `docs/DECISIONS.md`.

## Definition of done

- `cd worker && npm test` and `pytest` pass; `npm run typecheck` is clean.
- The owner has run the new feature once and seen the expected result.
- README and `docs/` updated; no secrets or personal data in `git status`.
- A clear commit with a message that says what and why. Do not push unless the owner says so.
