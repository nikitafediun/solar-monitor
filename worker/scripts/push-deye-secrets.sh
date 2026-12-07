#!/usr/bin/env bash
# Copy the four DEYE_* values from the project's .env (the ones the Python
# version already logs in with) into Cloudflare Worker secrets.
#
# Each value goes through a pipe straight into `wrangler secret put`: it is
# never printed, never stored in a shell variable and never passed as a
# command-line argument. Only the key names are printed.
#
# Usage, from the project folder (solar-monitor/):
#   ./worker/scripts/push-deye-secrets.sh
set -euo pipefail
cd "$(dirname "$0")/../.."   # project root, where .env and .venv live

if [[ ! -f .env ]]; then
  echo "error: .env not found in $(pwd)" >&2
  exit 1
fi
if [[ ! -x .venv/bin/python ]]; then
  echo "error: .venv not found. Create it first (see README, Setup)." >&2
  exit 1
fi

KEYS=(DEYE_APP_ID DEYE_APP_SECRET DEYE_EMAIL DEYE_PASSWORD)
READ_VALUE='
import sys
from dotenv import dotenv_values
value = dotenv_values(".env").get(sys.argv[1]) or ""
if sys.argv[1] != "DEYE_PASSWORD":
    value = value.strip()   # same as the Python version: the password is used exactly as written
if not value.strip():
    sys.exit(f"error: {sys.argv[1]} is empty in .env, nothing was sent")
if len(sys.argv) < 3:
    sys.stdout.write(value)
'

# 1) check all four first, so a missing one never leaves Cloudflare half-updated
for key in "${KEYS[@]}"; do
  .venv/bin/python -c "$READ_VALUE" "$key" --check-only
done

# 2) send them
for key in "${KEYS[@]}"; do
  .venv/bin/python -c "$READ_VALUE" "$key" | (cd worker && npx wrangler secret put "$key" >/dev/null)
  echo "sent: $key"
done
echo "Done. Now remove the pause flag (see README: 'Deye login rejected')."
