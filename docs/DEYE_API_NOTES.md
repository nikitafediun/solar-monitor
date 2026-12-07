# Deye Cloud OpenAPI: notes

Status: collected from secondary sources (the developer portal's own pages, and open-source projects that use the API). The official docs page could not be read when these notes were written. **Verify against the live docs at https://developer.deyecloud.com and against a real response before relying on any detail.**

## Access

1. Log in at https://developer.deyecloud.com/home with the Deye Cloud account.
2. Create an app at https://developer.deyecloud.com/app. Monitoring permission is enough. Do not enable control permissions.
3. The result is an App ID and an App Secret.
4. Base URL for Europe: `https://eu1-developer.deyecloud.com` (US: `https://us1-developer.deyecloud.com`). API paths start with `/v1.0`.

## Token

`POST {baseUrl}/v1.0/account/token?appId={AppId}` with a JSON body:

```json
{
  "appSecret": "...",
  "email": "<Deye Cloud account e-mail>",
  "password": "<SHA-256 of the password, lowercase hex>"
}
```

Then send `Authorization: Bearer <accessToken>` on later calls. Where exactly the token sits in the response, and how long it lives, is not confirmed: check a real response. Business accounts have an extra `companyId` step in the official flow.

## Endpoints seen in use (all POST with a JSON body unless the live docs say otherwise)

| Path | What it gives | Notes |
|---|---|---|
| `/v1.0/station/list` | Stations of the account | Paged: `page`, `size`. Cache it. |
| `/v1.0/station/device` | Devices of a station | Cache it. |
| `/v1.0/station/latest` | Latest data of a station | Has generation power and battery SOC according to one client library. |
| `/v1.0/device/latest` | Latest data of devices | Up to 10 device serial numbers per call. |
| `/v1.0/device/measurePoints` | Which fields a device exposes | Useful to learn field names. |
| `/v1.0/station/listWithDevice` | Stations with their devices | |

Control endpoints (`/order/...`, `/strategy/...`) exist. **Do not use them in this project.**

## Limits and behaviour

- Preliminary policy from the developer portal: 100,000 calls per month, 60 per minute per app. Recommended polling interval 1 to 2 minutes. Exponential backoff on 429 and 5xx. History is aggregated server-side: fetch it once per period, not repeatedly.
- One open-source issue reports that calls split evenly between station list, device list, device latest and station latest when the lists are re-fetched on every cycle. Caching the lists halves the usage.
- The data logger usually uploads to the cloud every 3 to 5 minutes, so polling faster than that returns repeated values. A faster rate can be requested from Deye support (reported by a user on the Home Assistant forum).
- A reference project using a 5-minute cron reported about 9,000 calls per month.

## Local alternative (not used here)

The Wi-Fi logger speaks the Solarman V5 protocol on TCP port 8899 and can be read from the same LAN (libraries: `pysolarmanv5`, `deye-controller`). The owner is usually not on the home LAN, so this project uses the cloud API. Writing to registers can switch the inverter off: never do it.

## Projects worth reading before writing code (check licence and quality first)

- `neeythann/deyecloud`: Python client for the cloud API (shows the call style and some field names).
- `crustovsky/deyecloud-browser`: dashboard on Cloudflare Workers + D1 with a cron collector and API call counting.
- `mnabelsi/deye`: self-hosted dashboard storing all measure points in MySQL.
- `heavenknows1978/hass-deyecloud`: Home Assistant integration (polling interval and quota advice).
- Official MCP tool docs: https://developer.deyecloud.com/openmcp/docs/deye-open-mcp-tools.html
