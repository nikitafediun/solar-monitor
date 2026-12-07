#!/usr/bin/env bash
# Start solar-monitor: the Telegram bot, which also runs the collector every
# POLL_INTERVAL_MINUTES. Stop with Ctrl+C. Log: data/logs/bot.log
#
# Usage, from anywhere:  ~/Documents/solar-monitor/run.sh
set -euo pipefail
cd "$(dirname "$0")"

if [[ ! -x .venv/bin/python ]]; then
  echo "error: .venv not found. See README, section Setup." >&2
  exit 1
fi
if [[ ! -f .env ]]; then
  echo "error: .env not found. Create it with: cp .env.example .env" >&2
  exit 1
fi

# exec: Ctrl+C goes straight to Python, which shuts the bot down cleanly
exec .venv/bin/python -m solar_monitor.bot --log-file data/logs/bot.log "$@"
