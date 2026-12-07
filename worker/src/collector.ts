/**
 * One collection cycle, run by the Cron Trigger every 5 minutes.
 *
 * Normal run: 2 Deye calls (station/latest + device/latest for the inverter).
 * The station/device lists are re-read every INVENTORY_TTL_SECONDS and the
 * token only when it is close to expiry, both cached in D1.
 */
import { DeyeClient, type DeyeClientOptions } from "./deye";
import { buildReading, type Json } from "./parse";
import { apiCallStatements, d1TokenStore, insertReadingStatement, kvGet, kvSet, kvSetStatement } from "./store";
import { toInt } from "./util";

export const INVENTORY_TTL_SECONDS = 6 * 3600;
/** kv key with the time of the last successful collection (read by /health). */
export const LAST_COLLECT_KEY = "last_collect";
export const DEVICE_TYPES_TO_READ = new Set(["INVERTER"]);

export interface Inventory {
  stationIds: number[];
  inverters: { sn: string; stationId: number | null }[];
}

export interface CycleResult {
  stations: number;
  newReadings: number;
  apiCalls: number;
  inventoryRefreshed: boolean;
  latest: Json[];
}

export function makeClient(env: Env, now: () => number, opts: DeyeClientOptions = {}): DeyeClient {
  return new DeyeClient(
    {
      baseUrl: env.DEYE_BASE_URL,
      appId: env.DEYE_APP_ID,
      appSecret: env.DEYE_APP_SECRET,
      email: env.DEYE_EMAIL,
      password: env.DEYE_PASSWORD,
    },
    { tokenStore: d1TokenStore(env.DB, now), now, ...opts },
  );
}

export async function loadInventory(
  db: D1Database,
  client: DeyeClient,
  now: number,
): Promise<{ inventory: Inventory; refreshed: boolean }> {
  const cached = await kvGet<Inventory>(db, "inventory");
  if (cached && now - cached.updatedAt < INVENTORY_TTL_SECONDS && cached.value.stationIds.length > 0) {
    return { inventory: cached.value, refreshed: false };
  }
  const stations = await client.listStations();
  const stationIds = stations.map((s) => toInt(s["id"])).filter((id): id is number => id !== null);
  const devices = stationIds.length ? await client.listDevices(stationIds) : [];
  const inverters = devices
    .filter((d) => DEVICE_TYPES_TO_READ.has(String(d["deviceType"])) && d["deviceSn"])
    .map((d) => ({ sn: String(d["deviceSn"]), stationId: toInt(d["stationId"]) }));
  const inventory: Inventory = { stationIds, inverters };
  await kvSet(db, "inventory", inventory, now);
  return { inventory, refreshed: true };
}

export async function collectOnce(db: D1Database, client: DeyeClient, now: () => number): Promise<CycleResult> {
  const result: CycleResult = { stations: 0, newReadings: 0, apiCalls: 0, inventoryRefreshed: false, latest: [] };
  try {
    const { inventory, refreshed } = await loadInventory(db, client, now());
    result.inventoryRefreshed = refreshed;

    const stationData: [number, Json][] = [];
    for (const id of inventory.stationIds) stationData.push([id, await client.stationLatest(id)]);
    const deviceItems = inventory.inverters.length
      ? await client.deviceLatest(inventory.inverters.map((i) => i.sn))
      : [];
    const bySn = new Map(deviceItems.map((d) => [String(d["deviceSn"]), d]));

    const fetchedAt = now();
    const inserts = stationData.map(([id, station]) => {
      // first inverter of this station (or of the account, if stationId is missing)
      const inv = inventory.inverters.find((i) => i.stationId === id) ?? inventory.inverters[0];
      const device = inv ? (bySn.get(inv.sn) ?? null) : null;
      result.latest.push(station);
      return insertReadingStatement(db, buildReading(id, station, device, fetchedAt));
    });
    result.stations = stationData.length;
    if (inserts.length) {
      // the /health mark goes in the same batch: it is set only if the readings were saved
      const res = await db.batch([...inserts, kvSetStatement(db, LAST_COLLECT_KEY, fetchedAt, now())]);
      result.newReadings = res.slice(0, inserts.length).reduce((n, r) => n + (r.meta.changes ?? 0), 0);
    }
    return result;
  } finally {
    // counted even when the cycle failed half-way
    result.apiCalls = client.totalCalls;
    const stmts = apiCallStatements(db, client.calls, now());
    if (stmts.length) await db.batch(stmts);
  }
}
