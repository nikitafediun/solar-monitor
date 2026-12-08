/** D1 access: readings, small key/value cache, API call counter, retention. */
import type { CachedToken, TokenStore } from "./deye";
import type { ChartRow } from "./chart";
import type { EnergyPoint } from "./energy";
import type { ReadingRow } from "./parse";
import type { DayStats, Reading } from "./status";
import { utcDay } from "./util";

export const RAW_RETENTION_DAYS = 30;

export async function kvGet<T>(db: D1Database, key: string): Promise<{ value: T; updatedAt: number } | null> {
  const row = await db.prepare("SELECT value, updated_at FROM kv WHERE key = ?").bind(key).first<{
    value: string;
    updated_at: number;
  }>();
  if (!row) return null;
  try {
    return { value: JSON.parse(row.value) as T, updatedAt: row.updated_at };
  } catch {
    return null;
  }
}

export function kvSetStatement(db: D1Database, key: string, value: unknown, now: number): D1PreparedStatement {
  return db
    .prepare(
      "INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) " +
        "ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    )
    .bind(key, JSON.stringify(value), now);
}

export async function kvSet(db: D1Database, key: string, value: unknown, now: number): Promise<void> {
  await kvSetStatement(db, key, value, now).run();
}

/** Deye token cached in D1 (visible only inside this Cloudflare account; never logged). */
export function d1TokenStore(db: D1Database, now: () => number): TokenStore {
  return {
    async load() {
      const hit = await kvGet<CachedToken>(db, "deye_token");
      return hit && hit.value.token ? hit.value : null;
    },
    async save(token) {
      await kvSet(db, "deye_token", token, now());
    },
  };
}

export function insertReadingStatement(db: D1Database, row: ReadingRow): D1PreparedStatement {
  const cols = Object.keys(row);
  return db
    .prepare(`INSERT OR IGNORE INTO readings (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
    .bind(...cols.map((c) => row[c] ?? null));
}

export function apiCallStatements(db: D1Database, calls: Map<string, number>, now: number): D1PreparedStatement[] {
  const day = utcDay(now);
  return [...calls].map(([endpoint, n]) =>
    db
      .prepare(
        "INSERT INTO api_calls (day, endpoint, count) VALUES (?, ?, ?) " +
          "ON CONFLICT (day, endpoint) DO UPDATE SET count = count + excluded.count",
      )
      .bind(day, endpoint, n),
  );
}

/** Drop raw JSON older than the retention window; parsed columns stay. Returns rows changed. */
export async function purgeOldRaw(db: D1Database, now: number, days = RAW_RETENTION_DAYS): Promise<number> {
  const res = await db
    .prepare(
      "UPDATE readings SET station_raw = NULL, device_raw = NULL " +
        "WHERE fetched_at < ? AND (station_raw IS NOT NULL OR device_raw IS NOT NULL)",
    )
    .bind(now - days * 86_400)
    .run();
  return res.meta.changes ?? 0;
}

export async function apiCallsSince(db: D1Database, day: string): Promise<Record<string, number>> {
  const { results } = await db
    .prepare("SELECT endpoint, SUM(count) AS n FROM api_calls WHERE day >= ? GROUP BY endpoint ORDER BY endpoint")
    .bind(day)
    .all<{ endpoint: string; n: number }>();
  return Object.fromEntries(results.map((r) => [r.endpoint, r.n]));
}

/** Columns the bot and alerts read: everything except the raw JSON (~5 KB a row, not needed). */
export const READING_COLUMNS = [
  "fetched_at", "station_time", "device_time", "generation_power", "consumption_power", "grid_power", "charge_power",
  "discharge_power", "battery_power", "battery_soc", "inv_soc", "inv_battery_power", "battery_voltage", "battery_rated_ah",
  "inv_load_power", "inv_pv_power", "inv_grid_power", "grid_relay", "gen_voltage", "gen_frequency", "pv_today_kwh",
  "load_today_kwh", "grid_in_today_kwh", "grid_out_today_kwh", "battery_in_today_kwh", "battery_out_today_kwh",
  "gen_today_kwh", "gen_runtime_today_h",
] as const satisfies readonly (keyof Reading)[];

/** Newest stored reading (rows are only ever appended, so the highest id is the newest). */
export async function latestReading(db: D1Database): Promise<Reading | null> {
  return db.prepare(`SELECT ${READING_COLUMNS.join(", ")} FROM readings ORDER BY id DESC LIMIT 1`).first<Reading>();
}

/** Our own measurements since `fromTs` (local midnight), aggregated in SQL. */
export async function dayStats(db: D1Database, fromTs: number): Promise<DayStats> {
  const row = await db
    .prepare(
      "SELECT count(*) AS n, MIN(COALESCE(battery_soc, inv_soc)) AS socMin, MAX(COALESCE(battery_soc, inv_soc)) AS socMax, " +
        "MAX(COALESCE(generation_power, inv_pv_power)) AS pvPeak FROM readings WHERE fetched_at >= ?",
    )
    .bind(fromTs)
    .first<DayStats>();
  return row ?? { n: 0, socMin: null, socMax: null, pvPeak: null };
}

/**
 * Readings for today's energy figures, in measurement order. `fromTs` should be
 * a little before midnight so the reading closest to midnight is included.
 */
export async function dayEnergyPoints(db: D1Database, fromTs: number): Promise<EnergyPoint[]> {
  const { results } = await db
    .prepare(
      "SELECT COALESCE(device_time, station_time, fetched_at) AS t, COALESCE(battery_soc, inv_soc) AS soc, " +
        "COALESCE(grid_power, inv_grid_power) AS gridW, battery_charge_total_kwh AS chargeTotal, " +
        "battery_discharge_total_kwh AS dischargeTotal FROM readings WHERE fetched_at >= ? ORDER BY t, id",
    )
    .bind(fromTs)
    .all<EnergyPoint>();
  return results;
}

/** Readings for the «График» button since `fromTs`, in measurement order (24 h = ~290 rows). */
export async function chartRows(db: D1Database, fromTs: number): Promise<ChartRow[]> {
  const { results } = await db
    .prepare(
      "SELECT COALESCE(device_time, station_time, fetched_at) AS t, COALESCE(battery_soc, inv_soc) AS soc, " +
        "COALESCE(grid_power, inv_grid_power) AS gridW, COALESCE(battery_power, inv_battery_power) AS batteryW, " +
        "charge_power AS chargeW, grid_relay AS relay FROM readings WHERE fetched_at >= ? ORDER BY t, id",
    )
    .bind(fromTs)
    .all<ChartRow>();
  return results;
}

/** Deye calls counted this UTC month ("YYYY-MM"). */
export async function monthCalls(db: D1Database, month: string): Promise<number> {
  const row = await db
    .prepare("SELECT COALESCE(SUM(count), 0) AS n FROM api_calls WHERE day >= ? AND day < ?")
    .bind(`${month}-01`, `${month}-32`)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** Average battery % per UTC hour since `fromTs` (hour = unix seconds / 3600). */
export async function hourlySoc(db: D1Database, fromTs: number): Promise<{ hour: number; soc: number | null }[]> {
  const { results } = await db
    .prepare(
      "SELECT COALESCE(station_time, device_time, fetched_at) / 3600 AS hour, AVG(COALESCE(battery_soc, inv_soc)) AS soc " +
        "FROM readings WHERE fetched_at >= ? GROUP BY hour ORDER BY hour",
    )
    .bind(fromTs)
    .all<{ hour: number; soc: number | null }>();
  return results;
}

/** Battery % of every reading since `fromTs` (24 h = at most ~290 rows). */
export async function socSeries(db: D1Database, fromTs: number): Promise<{ t: number; soc: number }[]> {
  const { results } = await db
    .prepare(
      "SELECT COALESCE(station_time, device_time, fetched_at) AS t, COALESCE(battery_soc, inv_soc) AS soc FROM readings " +
        "WHERE fetched_at >= ? AND COALESCE(battery_soc, inv_soc) IS NOT NULL ORDER BY t",
    )
    .bind(fromTs)
    .all<{ t: number; soc: number }>();
  return results;
}
