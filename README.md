# solar-monitor

Monitoring for a home Deye hybrid solar system through the official Deye Cloud OpenAPI, with a Telegram bot for status and alerts.

Status: work in progress (Phase 0, connection test).

## Planned

- Collector that polls the Deye Cloud API within its quota and stores readings in SQLite
- Telegram bot: `/status`, `/today`, alerts for low battery and missing data
- Dashboard with generation, consumption, battery and grid charts
- 24/7 deployment

This README will get an architecture diagram, screenshots and setup instructions as the phases are completed. See `CLAUDE.md` for the full plan.

## Setup (macOS)

```
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
```

Fill in `.env` with your Deye Cloud developer app credentials, then:

```
python first_test.py
```
