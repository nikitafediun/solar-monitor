import { describe, expect, it } from "vitest";
import { buildReading, pointsByKey } from "../src/parse";
import { toNumber } from "../src/util";
import { clone, fixtures, T0 } from "./helpers";

const inverter = () => clone(fixtures.deviceLatest.deviceDataList[0]!) as Record<string, unknown>;

describe("buildReading", () => {
  it("maps real station and inverter fields to columns", () => {
    const row = buildReading(100001, clone(fixtures.stationLatest), inverter(), T0);
    expect(row).toMatchObject({
      station_id: 100001,
      fetched_at: T0,
      station_time: 1796666898,
      device_time: 1796666897,
      device_state: 1,
      battery_soc: 52,
      consumption_power: 704,
      battery_power: 816,
      discharge_power: 816,
      grid_power: null, // null in the real response stays null
      inv_soc: 52,
      battery_voltage: 51.77,
      battery_rated_ah: 200,
      inv_load_power: 704,
      grid_relay: "Break",
      pv_today_kwh: 0.4,
      load_today_kwh: 4.8,
      battery_out_today_kwh: 4.8,
      gen_runtime_today_h: 12.8,
      gen_today_kwh: 0,
    });
    expect(JSON.parse(String(row["station_raw"]))).toEqual(fixtures.stationLatest);
    expect(JSON.parse(String(row["device_raw"]))["deviceSn"]).toBe("SN-INVERTER-02");
  });

  it("works without device data", () => {
    const row = buildReading(1, clone(fixtures.stationLatest), null, T0);
    expect(row["device_time"]).toBeNull();
    expect(row["inv_soc"]).toBeNull();
    expect(row["grid_relay"]).toBeNull();
    expect(row["device_raw"]).toBeNull();
  });

  it("ignores malformed data points", () => {
    const points = pointsByKey({ dataList: [{ key: "A", value: "1" }, { no_key: 1 }, "junk", null] });
    expect([...points.keys()]).toEqual(["A"]);
  });
});

describe("toNumber", () => {
  it.each([
    ["8000.00", 8000],
    [52, 52],
    [null, null],
    ["Break", null],
    [true, null],
    ["", null],
    [Number.NaN, null],
  ])("%s -> %s", (raw, expected) => {
    expect(toNumber(raw)).toBe(expected);
  });
});
