#!/usr/bin/env bash
# Ask for the Telegram bot token (input hidden) and store it in .env as
# TELEGRAM_BOT_TOKEN=... . Prints nothing on success. The token never appears
# on screen, in shell history or in a process argument list.
#
# Usage, from the project folder:  ./scripts/set_token.sh
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."

if [[ ! -f .env ]]; then
  echo "error: .env not found in $(pwd). Create it with: cp .env.example .env" >&2
  exit 1
fi

IFS= read -rsp "Telegram bot token (input is hidden): " token
echo  # newline after the hidden input

if [[ ! "$token" =~ ^[0-9]+:[A-Za-z0-9_-]+$ ]]; then
  unset token
  echo "error: this does not look like a BotFather token (digits:letters). Nothing was changed." >&2
  exit 1
fi

tmp="$(mktemp .env.tmp.XXXXXX)"
trap 'rm -f "$tmp"' EXIT

found=0
while IFS= read -r line || [[ -n "$line" ]]; do
  if [[ "$line" =~ ^[[:space:]]*TELEGRAM_BOT_TOKEN[[:space:]]*= ]]; then
    printf 'TELEGRAM_BOT_TOKEN=%s\n' "$token"   # printf is a builtin: no argv exposure
    found=1
  else
    printf '%s\n' "$line"
  fi
done < .env > "$tmp"
if [[ $found -eq 0 ]]; then
  printf 'TELEGRAM_BOT_TOKEN=%s\n' "$token" >> "$tmp"
fi

unset token
chmod 600 "$tmp"
mv "$tmp" .env
trap - EXIT
