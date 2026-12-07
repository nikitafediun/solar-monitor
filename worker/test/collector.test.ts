import { describe, expect, it } from "vitest";
import { collectOnce, INVENTORY_TTL_SECONDS, LAST_COLLECT_KEY } from "../src/collector";
import { isCleanupRun } from "../src/index";
import { apiCallsSince, kvGet, purgeOldRaw } from "../src/store";
import { addHappyPath, Clock, FakeFetch, fixtures, freshDb, json, makeTestClient, T0 } from "./helpers";

const count = async (db: D1Database, sql: string) => (await db.prepare(sql).first<{ n: number }>())!.n;

describe("collectOnce", () => {
  it("stores one reading with station and inverter values", async () => {
    const db = await freshDb();
    const f = addHappyPath(new FakeFetch());
    const clock = new Clock();
    const r = await collectOnce(db, makeTestClient(f, clock, { withStore: true }).client, clock.now);

    expect(r).toMatchObject({ stations: 1, newReadings: 1, apiCalls: 5, inventoryRefreshed: true });
    const row = await db.prepare("SELECT * FROM readings").first<Record<string, unknown>>();
    expect(row).toMatchObject({ station_id: 100001, battery_soc: 52, inv_soc: 52, grid_relay: "Break", pv_today_kwh: 0.4 });
    expect(f.requests.find((q) => q.path === "/v1.0/device/latest")!.body).toEqual({ deviceList: ["SN-INVERTER-02"] });
    expect((await kvGet<number>(db, LAST_COLLECT_KEY))!.updatedAt).toBe(T0); // the /health mark
  });

  it("uses the cached token and inventory on the next run: 2 calls", async () => {
    const db = await freshDb();
    const clock = new Clock();
    await collectOnce(db, makeTestClient(addHappyPath(new FakeFetch()), clock, { withStore: true }).client, clock.now);

    clock.t += 300;
    const f2 = addHappyPath(new FakeFetch());
    const r2 = await collectOnce(db, makeTestClient(f2, clock, { withStore: true }).client, clock.now);
    expect(f2.paths()).toEqual(["/v1.0/station/latest", "/v1.0/device/latest"]);
    expect(r2.apiCalls).toBe(2);
    expect(r2.newReadings).toBe(0); // the cloud returned the same timestamps

    clock.t += INVENTORY_TTL_SECONDS;
    const f3 = addHappyPath(new FakeFetch());
    await collectOnce(db, makeTestClient(f3, clock, { withStore: true }).client, clock.now);
    expect(f3.paths()).toEqual(["/v1.0/station/list", "/v1.0/station/device", "/v1.0/station/latest", "/v1.0/device/latest"]);
  });

  it("stores a new row when the cloud has new data", async () => {
    const db = await freshDb();
    const clock = new Clock();
    await collectOnce(db, makeTestClient(addHappyPath(new FakeFetch()), clock, { withStore: true }).client, clock.now);
    const newer = { ...fixtures.stationLatest, lastUpdateTime: fixtures.stationLatest.lastUpdateTime + 300 };
    const f = addHappyPath(new FakeFetch()).set("/v1.0/station/latest", json(newer));
    clock.t += 300;
    const r = await collectOnce(db, makeTestClient(f, clock, { withStore: true }).client, clock.now);
    expect(r.newReadings).toBe(1);
    expect(await count(db, "SELECT COUNT(*) AS n FROM readings")).toBe(2);
  });

  it("records API calls even when the run fails", async () => {
    const db = await freshDb();
    const clock = new Clock();
    const f = addHappyPath(new FakeFetch()).set("/v1.0/station/latest", json({}, 503));
    await expect(collectOnce(db, makeTestClient(f, clock, { withStore: true }).client, clock.now)).rejects.toThrow(/503/);
    const calls = await apiCallsSince(db, "2000-01-01");
    expect(calls["/v1.0/station/latest"]).toBe(3);
    expect(await count(db, "SELECT COUNT(*) AS n FROM readings")).toBe(0);
  });

  it("adds up API calls per day", async () => {
    const db = await freshDb();
    const clock = new Clock();
    await collectOnce(db, makeTestClient(addHappyPath(new FakeFetch()), clock, { withStore: true }).client, clock.now);
    clock.t += 300;
    await collectOnce(db, makeTestClient(addHappyPath(new FakeFetch()), clock, { withStore: true }).client, clock.now);
    const calls = await apiCallsSince(db, "2000-01-01");
    expect(calls["/v1.0/station/latest"]).toBe(2);
    expect(calls["/v1.0/account/token"]).toBe(1);
  });
});

describe("retention", () => {
  it("clears raw JSON older than 30 days and keeps parsed values", async () => {
    const db = await freshDb();
    const clock = new Clock();
    await collectOnce(db, makeTestClient(addHappyPath(new FakeFetch()), clock, { withStore: true }).client, clock.now);

    expect(await purgeOldRaw(db, T0 + 29 * 86_400)).toBe(0);
    expect(await purgeOldRaw(db, T0 + 31 * 86_400)).toBe(1);
    const row = await db.prepare("SELECT battery_soc, station_raw, device_raw FROM readings").first();
    expect(row).toEqual({ battery_soc: 52, station_raw: null, device_raw: null });
    expect(await purgeOldRaw(db, T0 + 32 * 86_400)).toBe(0);
  });

  it("runs once a day in the 03:00 UTC slot", () => {
    expect(isCleanupRun(Date.UTC(2026, 11, 7, 3, 0))).toBe(true);
    expect(isCleanupRun(Date.UTC(2026, 11, 7, 3, 5))).toBe(false);
    expect(isCleanupRun(Date.UTC(2026, 11, 7, 15, 0))).toBe(false);
  });
});

describe("missingSecrets", () => {
  it("names missing or empty secrets without their values", async () => {
    const { missingSecrets } = await import("../src/index");
    expect(missingSecrets({ DEYE_APP_ID: "x", DEYE_APP_SECRET: " ", DEYE_EMAIL: "e" })).toEqual([
      "DEYE_APP_SECRET",
      "DEYE_PASSWORD",
    ]);
  });
});
