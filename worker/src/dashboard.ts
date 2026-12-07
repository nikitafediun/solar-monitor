/**
 * Data for the Mini App dashboard. Built with the same functions as /status,
 * so the numbers match the bot. Demo mode makes up a plausible day instead
 * of reading D1 (for the README screenshots; no real data leaves the Worker).
 */
import type { Settings } from "./settings";
import { estimateBattery, fmtDuration, fmtW, idleText, Snapshot, zoned, type Reading } from "./status";

export interface SeriesPoint {
  t: number; // unix seconds
  soc: number;
}

export interface Dashboard {
  demo: boolean;
  hasData: boolean;
  soc: number | null;
  ring: "green" | "amber" | "red" | "none";
  flow: string; // "Разряд 820 Вт" / "Заряд 3,52 кВт" / "Без нагрузки"
  runtime: string; // "хватит примерно на 4 ч 30 мин" / "заряжается" / ...
  reserve: number;
  alertPercent: number;
  pv: string;
  load: string;
  loadNote: string; // "" or why the load is not shown
  grid: { on: boolean | null; text: string };
  dataTime: string; // "23:18" or "07.12 23:18"
  stale: boolean;
  day: SeriesPoint[];
  week: SeriesPoint[];
}

export function ringColor(soc: number | null): Dashboard["ring"] {
  if (soc === null) return "none";
  if (soc > 60) return "green";
  if (soc >= 30) return "amber";
  return "red";
}

export function buildDashboard(
  reading: Reading | null,
  day: SeriesPoint[],
  week: SeriesPoint[],
  s: Settings,
  now: number,
  demo = false,
): Dashboard {
  const snap = new Snapshot(reading, now, s.timeZone);
  const soc = snap.batterySoc;
  const flow = snap.batteryFlow;
  const est = estimateBattery(snap, s.reservePercent, s.capacityOverrideKwh);

  let flowText = "Батарея: нет данных";
  if (flow?.kind === "discharge") flowText = `Разряд ${fmtW(flow.watts)}`;
  else if (flow?.kind === "charge") flowText = `Заряд ${fmtW(flow.watts)}`;
  else if (flow?.kind === "idle") flowText = "Без нагрузки";

  let runtime = "оценку не посчитать";
  if (flow?.kind === "charge") runtime = "заряжается";
  else if (est?.standby) runtime = "батарея почти не расходуется";
  else if (est?.hours !== null && est?.hours !== undefined) runtime = `хватит примерно на ${fmtDuration(est.hours * 3600)}`;
  else if (est?.pvCoversLoad) runtime = idleText(snap).replace(", батарея не тратится", "").toLowerCase();

  const gridOn = snap.gridOn;
  const t = snap.dataTime;
  let dataTime = "нет данных";
  if (t !== null) {
    const when = zoned(t, s.timeZone);
    dataTime = when.day === zoned(now, s.timeZone).day ? when.hm : `${when.dm} ${when.hm}`;
  }
  const age = snap.ageSeconds;

  return {
    demo,
    hasData: snap.hasData,
    soc: soc === null ? null : Math.round(soc),
    ring: ringColor(soc),
    flow: flowText,
    runtime,
    reserve: s.reservePercent,
    alertPercent: s.alerts.batteryLowPercent,
    pv: fmtW(snap.pvPower),
    load: snap.loadHiddenByGrid ? "—" : fmtW(snap.loadPower),
    loadNote: snap.loadHiddenByGrid ? "видно при отключении" : "",
    grid: {
      on: gridOn,
      text: gridOn === null ? "нет данных" : gridOn ? (snap.gridPower ? `есть, ${fmtW(snap.gridPower)}` : "есть") : "нет",
    },
    dataTime,
    stale: age !== null && age > s.alerts.staleMinutes * 60,
    day,
    week,
  };
}

// ----- demo -------------------------------------------------------------------

/** Battery % of a made-up house: charged by the sun around noon, drained at night. */
function demoSoc(t: number): number {
  const hour = ((t / 3600) % 24 + 24) % 24;
  const dayIndex = Math.floor(t / 86_400);
  const cloudy = (dayIndex * 7919) % 5 === 0 ? 0.6 : 1; // some days are cloudy
  const sun = Math.max(0, Math.sin(((hour - 6) / 12) * Math.PI)); // 06:00-18:00
  const soc = 45 + 40 * cloudy * sun - 12 * Math.cos((hour / 24) * 2 * Math.PI);
  return Math.round(Math.min(100, Math.max(15, soc)) * 10) / 10;
}

export function demoReading(now: number): Reading {
  const soc = demoSoc(now);
  return {
    fetched_at: now - 60, station_time: now - 120, device_time: now - 121,
    generation_power: 0, consumption_power: 704, grid_power: null, charge_power: null, discharge_power: 820,
    battery_power: 820, battery_soc: soc, inv_soc: soc, inv_battery_power: 820, battery_voltage: 51.8,
    battery_rated_ah: 200, inv_load_power: 704, inv_pv_power: 0, inv_grid_power: 0, grid_relay: "Break",
    gen_voltage: 0, gen_frequency: 0, pv_today_kwh: 12.4, load_today_kwh: 9.1, grid_in_today_kwh: 0,
    grid_out_today_kwh: 0, battery_in_today_kwh: 6.2, battery_out_today_kwh: 4.8, gen_today_kwh: 0,
    gen_runtime_today_h: null,
  };
}

export function demoSeries(now: number, hours: number, stepSeconds: number): SeriesPoint[] {
  const out: SeriesPoint[] = [];
  for (let t = now - hours * 3600; t <= now; t += stepSeconds) out.push({ t, soc: demoSoc(t) });
  return out;
}
