#!/usr/bin/env python3
"""Pre-publication check: look for secrets and personal data in git.

Searches every tracked file AND every commit in the history (a value that
was committed once stays public even if a later commit removed it).

What it looks for:
  * values from .env (DEYE_*, TELEGRAM_*), plus the SHA-256 of the password;
  * personal fields from the real Deye responses kept in the git-ignored
    data/ folder: station id and name, address, coordinates, device serials,
    owner name, phone;
  * patterns: Telegram bot tokens, *.workers.dev subdomains, e-mail addresses.

It never prints a value, only which kind of value was found and where.

Usage, from the project folder:
  .venv/bin/python scripts/check_publish.py            # everything
  .venv/bin/python scripts/check_publish.py --no-env   # skip .env (data/ and patterns only)
Exit code 0 = nothing found, 1 = something to fix.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ENV_KEYS = ["DEYE_APP_ID", "DEYE_APP_SECRET", "DEYE_EMAIL", "DEYE_PASSWORD", "TELEGRAM_BOT_TOKEN",
            "TELEGRAM_ALLOWED_CHAT_ID", "TELEGRAM_WEBHOOK_SECRET"]
PERSONAL_FIELDS = {"id": "station id", "name": "station name", "locationAddress": "address",
                   "locationLat": "latitude", "locationLng": "longitude", "deviceSn": "device serial",
                   "ownerName": "owner name", "contactPhone": "phone", "deviceId": "device id"}
PATTERNS = {
    "Telegram bot token": re.compile(r"\b\d{8,10}:[A-Za-z0-9_-]{35}\b"),
    "workers.dev subdomain": re.compile(r"\b[a-z0-9-]+\.(?!example)[a-z0-9-]+\.workers\.dev\b"),
    "e-mail address": re.compile(r"\b[A-Za-z0-9._%+-]+@(?!example\.com\b)(?!anthropic\.com\b)(?!users\.noreply\.github\.com\b)[A-Za-z0-9.-]+\.[a-z]{2,}\b"),
}
# Placeholders and fake values used on purpose in docs and tests.
ALLOWED = {"user@example.com", "c@example.com", "e@example.com", "noreply@anthropic.com"}


def git(*args: str) -> str:
    return subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True, check=True).stdout


def env_values() -> dict[str, str]:
    from dotenv import dotenv_values  # only needed for the .env part

    env = dotenv_values(ROOT / ".env")
    out = {}
    for key in ENV_KEYS:
        value = (env.get(key) or "").strip()
        if len(value) >= 4:
            out[f".env {key}"] = value
    password = env.get("DEYE_PASSWORD") or ""
    if password:
        out[".env DEYE_PASSWORD (sha256)"] = hashlib.sha256(password.encode()).hexdigest()
    return out


def walk(obj, found: dict[str, set[str]]) -> None:
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k in PERSONAL_FIELDS and v not in (None, "", 0) and not isinstance(v, (dict, list)):
                text = str(v).strip()
                if len(text) >= 4:
                    found.setdefault(PERSONAL_FIELDS[k], set()).add(text)
            walk(v, found)
    elif isinstance(obj, list):
        for item in obj:
            walk(item, found)


def personal_values() -> dict[str, str]:
    found: dict[str, set[str]] = {}
    for path in (ROOT / "data").rglob("*"):
        if path.suffix.lower() not in {".json", ".txt", ".log"} or not path.is_file():
            continue
        text = path.read_text(errors="ignore")
        for m in re.finditer(r"\{.*\}", text, re.S):
            try:
                walk(json.loads(m.group(0)), found)
            except json.JSONDecodeError:
                pass
    out = {}
    for label, values in found.items():
        for i, v in enumerate(sorted(values)):
            out[f"data/ {label} #{i + 1}"] = v
    return out


def corpora() -> list[tuple[str, str]]:
    """(where, text): the current tracked files, then every commit's patch."""
    items = []
    for name in git("ls-files").splitlines():
        p = ROOT / name
        if p.is_file() and p.suffix not in {".png", ".jpg", ".webp"}:
            items.append((f"file {name}", p.read_text(errors="ignore")))
    for commit in git("rev-list", "--all").splitlines():
        items.append((f"commit {commit[:7]}", git("show", "--format=%B", "--no-color", commit)))
    return items


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--no-env", action="store_true", help="do not read .env")
    args = ap.parse_args()

    needles = {} if args.no_env else env_values()
    needles.update(personal_values())
    print(f"checking {len(needles)} known values and {len(PATTERNS)} patterns "
          f"in tracked files and {len(git('rev-list', '--all').splitlines())} commits")

    problems = 0
    for where, text in corpora():
        for label, value in needles.items():
            if value in text:
                print(f"FOUND {label} in {where}")
                problems += 1
        for label, rx in PATTERNS.items():
            hits = {m.group(0) for m in rx.finditer(text)} - ALLOWED
            if hits:
                print(f"FOUND {label} ({len(hits)} distinct) in {where}")
                problems += 1
    print("OK: nothing found" if problems == 0 else f"{problems} finding(s): fix before publishing")
    return 0 if problems == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
