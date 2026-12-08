# Deye Cloud OpenAPI: notes

Status: the "Confirmed from real responses" section below was checked against this account on 2026-12-07. The rest was collected from secondary sources (the developer portal's own pages, and open-source projects that use the API). The official docs page could not be read when these notes were written. **Verify against the live docs at https://developer.deyecloud.com and against a real response before relying on any detail.**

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

## Confirmed from real responses (2026-12-07)

Redacted copies are in `tests/fixtures/`. Base URL `https://eu1-developer.deyecloud.com` works for this EMEA account; no `companyId` was needed.

- Every response has `code` (`"1000000"` on success), `msg`, `success`, `requestId` at the top level. There is **no `data` wrapper**: payload fields sit next to them.
- `account/token`: top-level `accessToken`, `refreshToken`, `tokenType` (`bearer`), `expiresIn` in **seconds** (5183999, about 60 days), `scope`, `uid`.
- `station/list` (body `page`, `size`): `total`, `stationList[]` with `id`, `name`, `locationLat`, `locationLng`, `locationAddress`, `regionNationId`, `regionTimezone`, `gridInterconnectionType`, `installedCapacity`, `startOperatingTime`, `createdDate`, `batterySOC`, `connectionStatus`, `generationPower`, `lastUpdateTime`, `contactPhone`, `ownerName`, `copilotState`. Times are unix seconds (floats). **Personal data:** name, address, coordinates, region, id.
- `station/device` (body `stationIds`, `page`, `size`): `total`, `deviceListItems[]` with `deviceSn`, `deviceId`, `parentId`, `deviceType` (here COLLECTOR, INVERTER, BATTERY, BATTERY), `connectStatus`, `collectionTime`, `productId`, `stationId`. **Personal data:** serial numbers and ids.
- `station/latest` (body `stationId`): `generationPower`, `consumptionPower`, `gridPower`, `purchasePower`, `wirePower`, `chargePower`, `dischargePower`, `batteryPower`, `batterySOC`, `irradiateIntensity`, `lastUpdateTime`. Several are `null` on this system (grid, purchase, charge, irradiance).
- `device/latest` (body `deviceList`: up to 10 serials): `deviceDataList[]` with `deviceSn`, `deviceType`, `deviceState`, `collectionTime`, `dataList[]` of `{key, value, unit}`. `value` is always a string. The inverter sends 68 keys, for example `SOC`, `BatteryPower`, `TotalConsumptionPower`, `PVDailyPowerGenerationActive`, `DailyConsumption`, `DailyEnergyPurchased`, `TotalGridPower`, `GridRelayStatus`. Some keys contain spaces (`DC Temperature`, `Temperature- Battery`).
- Energy counters, checked against our own readings on 2026-12-08 (grid charging 00:00-00:40 and 18:40-19:55, outage 11:35-18:35): `TotalChargeEnergy` / `TotalDischargeEnergy` (kWh, lifetime) rose by 6.5 / 4.0, which matches integrating `BatteryPower` and the SOC change. `DailyChargingEnergy` said 0.1: it always equals `PVDailyPowerGenerationActive` and misses grid charging. `DailyDischargingEnergy` (4.0) is right. `DailyEnergyPurchased` stayed 0 and `CumulativeEnergyPurchased` did not move during 3.7 kW of import. `TotalGridPower` is positive while importing. The daily counters reset at local midnight. Lifetime counters move in 0.1 kWh steps and can lag a reading behind.
- Not yet seen: an HTTP 429 or an error body, so error `code` values other than success are unknown.
