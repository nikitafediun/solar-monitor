#!/usr/bin/env bash
# Switch the Telegram bot to the Cloudflare Worker (webhook), or back.
#
#   ./worker/scripts/setup-telegram.sh https://<your-worker>.workers.dev   # turn the webhook on
#   ./worker/scripts/setup-telegram.sh --off                               # back to the Python bot (polling)
#
# What "on" does:
#   1. copies TELEGRAM_BOT_TOKEN and TELEGRAM_ALLOWED_CHAT_ID from .env into
#      Worker secrets (through a pipe: never printed, never in argv);
#   2. generates a random webhook secret and stores it as TELEGRAM_WEBHOOK_SECRET;
#   3. calls setWebhook (with that secret, only message and callback_query
#      updates, old pending updates dropped) and setMyCommands;
#   4. prints getWebhookInfo without the token.
# Stop the Python bot first: with a webhook set, its polling gets HTTP 409.
#
# Run from the project folder (solar-monitor/).
set -euo pipefail
cd "$(dirname "$0")/../.."

PY=.venv/bin/python
[[ -f .env ]] || { echo "error: .env not found in $(pwd)" >&2; exit 1; }
[[ -x $PY ]] || { echo "error: .venv not found (see README, Setup)" >&2; exit 1; }

# Python helper: reads the token from .env itself, so it never passes through bash.
TG='
import json, sys, requests
from dotenv import dotenv_values
env = dotenv_values(".env")
token = (env.get("TELEGRAM_BOT_TOKEN") or "").strip()
if not token:
    sys.exit("error: TELEGRAM_BOT_TOKEN is empty in .env (set it with ./scripts/set_token.sh)")
def call(method, **body):
    try:  # the URL contains the token: never let an exception print it
        r = requests.post(f"https://api.telegram.org/bot{token}/{method}", json=body, timeout=20)
        data = r.json()
    except Exception as e:
        sys.exit(f"error: {method}: {type(e).__name__} (network or bad reply)")
    if not data.get("ok"):
        desc = data.get("description", "")
        sys.exit(f"error: {method} failed: HTTP {r.status_code} {desc}")
    return data["result"]
cmd = sys.argv[1]
if cmd == "on":
    secret = sys.stdin.read()
    call("setWebhook", url=sys.argv[2], secret_token=secret,
         allowed_updates=["message", "callback_query"], drop_pending_updates=True)
    call("setMyCommands", commands=[
        {"command": "status", "description": "Что происходит сейчас"},
        {"command": "today", "description": "Итоги дня"},
        {"command": "ping", "description": "Проверка, что бот и сбор данных работают"},
    ])
elif cmd == "off":
    call("deleteWebhook", drop_pending_updates=False)
info = call("getWebhookInfo")
print("webhook url:", info.get("url") or "(none: polling mode)")
print("pending updates:", info.get("pending_update_count"))
if info.get("last_error_message"):
    print("last error:", info["last_error_message"])
'

if [[ "${1:-}" == "--off" ]]; then
  $PY -c "$TG" off
  echo "Webhook removed. The Python bot (./run.sh) can poll again."
  exit 0
fi

URL="${1:-}"
if [[ ! "$URL" =~ ^https://[^/]+$ ]]; then
  echo "usage: $0 https://<your-worker>.workers.dev   (no path, no trailing slash)" >&2
  exit 1
fi

if pgrep -f "solar_monitor.bot" >/dev/null; then
  echo "error: the Python bot is still running. Stop it first (Ctrl+C in its window, or: pkill -INT -f solar_monitor.bot)" >&2
  exit 1
fi

# check both values before sending anything
$PY -c '
import sys
from dotenv import dotenv_values
env = dotenv_values(".env")
if not (env.get("TELEGRAM_BOT_TOKEN") or "").strip():
    sys.exit("error: TELEGRAM_BOT_TOKEN is empty in .env")
if not (env.get("TELEGRAM_ALLOWED_CHAT_ID") or "").strip().lstrip("-").isdigit():
    sys.exit("error: TELEGRAM_ALLOWED_CHAT_ID in .env is not a number")
'

for key in TELEGRAM_BOT_TOKEN TELEGRAM_ALLOWED_CHAT_ID; do
  $PY -c 'import sys; from dotenv import dotenv_values; sys.stdout.write((dotenv_values(".env").get(sys.argv[1]) or "").strip())' "$key" \
    | (cd worker && npx wrangler secret put "$key" >/dev/null)
  echo "sent: $key"
done

secret="$(openssl rand -hex 32)"
printf '%s' "$secret" | (cd worker && npx wrangler secret put TELEGRAM_WEBHOOK_SECRET >/dev/null)
echo "sent: TELEGRAM_WEBHOOK_SECRET (random, 64 hex characters)"

printf '%s' "$secret" | $PY -c "$TG" on "$URL/telegram"
unset secret
echo "Done. Send /status to the bot in Telegram."
