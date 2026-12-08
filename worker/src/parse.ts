/**
 * Turn Deye responses into one `readings` row.
 * Only keys seen in real responses are used (docs/DEYE_API_NOTES.md).
 */
import { toInt, toNumber } from "./util";

export type Json = Record<string, unknown>;

/** station/latest field -> readings column */
export const STATION_FIELDS = {
  generationPower: "generation_power",
  consumptionPower: "consumption_power",
  gridPower: "grid_power",
  purchasePower: "purchase_power",
  wirePower: "wire_power",
  chargePower: "charge_power",
  dischargePower: "discharge_power",
  batteryPower: "battery_power",
  batterySOC: "battery_soc",
  irradiateIntensity: "irradiate_intensity",
} as const;

/** device/latest dataList key -> readings column (numbers) */
export const DEVICE_NUMBER_KEYS = {
  SOC: "inv_soc",
  BatteryPower: "inv_battery_power",
  BatteryVoltage: "battery_voltage",
  BatteryRatedCapacity: "battery_rated_ah",
  TotalConsumptionPower: "inv_load_power",
  TotalDCInputPower: "inv_pv_power",
  TotalGridPower: "inv_grid_power",
  GenVoltage: "gen_voltage",
  GeneratorFrequency: "gen_frequency",
  PVDailyPowerGenerationActive: "pv_today_kwh",
  DailyConsumption: "load_today_kwh",
  DailyEnergyPurchased: "grid_in_today_kwh",
  DailyGridFeedIn: "grid_out_today_kwh",
  DailyChargingEnergy: "battery_in_today_kwh",
  DailyDischargingEnergy: "battery_out_today_kwh",
  DailyProductionGenerator: "gen_today_kwh",
  GenDailyRunTime: "gen_runtime_today_h",
  // lifetime counters: today's charge/discharge = now − at midnight (DailyChargingEnergy misses grid charging)
  TotalChargeEnergy: "battery_charge_total_kwh",
  TotalDischargeEnergy: "battery_discharge_total_kwh",
} as const;

export type ReadingRow = Record<string, string | number | null>;

/** dataList [{key, value, unit}] -> {key: value}; ignores malformed entries. */
export function pointsByKey(item: Json | null | undefined): Map<string, unknown> {
  const map = new Map<string, unknown>();
  const list = item?.["dataList"];
  if (!Array.isArray(list)) return map;
  for (const p of list) {
    if (p && typeof p === "object" && typeof (p as Json)["key"] === "string") {
      map.set((p as Json)["key"] as string, (p as Json)["value"]);
    }
  }
  return map;
}

export function buildReading(
  stationId: number,
  station: Json,
  device: Json | null,
  fetchedAt: number,
): ReadingRow {
  const row: ReadingRow = {
    station_id: stationId,
    fetched_at: fetchedAt,
    station_time: toInt(station["lastUpdateTime"]),
    device_time: device ? toInt(device["collectionTime"]) : null,
    device_state: device ? toInt(device["deviceState"]) : null,
  };
  for (const [field, column] of Object.entries(STATION_FIELDS)) {
    row[column] = toNumber(station[field]);
  }
  const points = pointsByKey(device);
  for (const [key, column] of Object.entries(DEVICE_NUMBER_KEYS)) {
    row[column] = toNumber(points.get(key));
  }
  const relay = points.get("GridRelayStatus");
  row["grid_relay"] = typeof relay === "string" && relay.trim() !== "" ? relay.trim() : null;
  row["station_raw"] = JSON.stringify(station);
  row["device_raw"] = device ? JSON.stringify(device) : null;
  return row;
}
