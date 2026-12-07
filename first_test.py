"""Phase 0: throwaway connection test for the Deye Cloud API.

Gets a token and prints the station list. Run it by hand, redact the output
(address, coordinates, serial numbers) and save it as
tests/fixtures/station_list_redacted.json so later code can use real field names.
"""
import hashlib
import json
import os

import requests
from dotenv import load_dotenv

load_dotenv()

base = os.environ["DEYE_BASE_URL"]
app_id = os.environ["DEYE_APP_ID"]
password_hash = hashlib.sha256(os.environ["DEYE_PASSWORD"].encode()).hexdigest().lower()

r = requests.post(
    f"{base}/v1.0/account/token",
    params={"appId": app_id},
    json={
        "appSecret": os.environ["DEYE_APP_SECRET"],
        "email": os.environ["DEYE_EMAIL"],
        "password": password_hash,
    },
    timeout=20,
)
data = r.json()
print("Token status:", r.status_code, data.get("msg"), data.get("success"))

token = data.get("accessToken") or data.get("data", {}).get("accessToken")
if not token:
    raise SystemExit("No token received, see the message above")

r = requests.post(
    f"{base}/v1.0/station/list",
    headers={"Authorization": f"Bearer {token}"},
    json={"page": 1, "size": 10},
    timeout=20,
)
print("Station list status:", r.status_code)
print(json.dumps(r.json(), indent=2, ensure_ascii=False))
