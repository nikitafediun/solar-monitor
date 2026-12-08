/**
 * Turn the latest `readings` row into the texts of /status and /today
 * (port of src/solar_monitor/status.py). Texts are in Russian because the
 * bot talks to the owner. Station totals are preferred, inverter data
 * points fill the gaps, exactly as in the Python version.
 */
import type { DayEnergy } from "./energy";

/** Only "Break" (relay open, no grid) has been seen in real data. */
const GRID_RELAY_OPEN = new Set(["break"]);
const GEN_VOLTAGE_PRESENT = 100; // volts on the GEN input that mean "generator is there"

/** The columns of `readings` this module reads (all nullable). */
export interface Reading {
  fetched_at: number;
  station_time: number | null;
  device_time: number | null;
  generation_power: number | null;
  consumption_power: number | null;
  grid_power: number | null;
  charge_power: number | null;
  discharge_power: number | null;
  battery_power: number | null;
  battery_soc: number | null;
  inv_soc: number | null;
  inv_battery_power: number | null;
  battery_voltage: number | null;
  battery_rated_ah: number | null;
  inv_load_power: number | null;
  inv_pv_power: number | null;
  inv_grid_power: number | null;
  grid_relay: string | null;
  gen_voltage: number | null;
  gen_frequency: number | null;
  pv_today_kwh: number | null;
  load_today_kwh: number | null;
  grid_in_today_kwh: number | null;
  grid_out_today_kwh: number | null;
  battery_in_today_kwh: number | null;
  battery_out_today_kwh: number | null;
  gen_today_kwh: number | null;
  gen_runtime_today_h: number | null;
}

export type FlowKind = "discharge" | "charge" | "idle";

export class Snapshot {
  constructor(
    readonly r: Reading | null,
    readonly now: number, // unix seconds
    readonly timeZone = "UTC",
  ) {}

  get hasData(): boolean {
    return this.r !== null;
  }

  private pick(a: keyof Reading, b: keyof Reading): number | null {
    const v = this.r?.[a] ?? this.r?.[b] ?? null;
    return typeof v === "number" ? v : null;
  }

  /** Newest timestamp the cloud reported for this reading. */
  get dataTime(): number | null {
    const t = [this.r?.station_time, this.r?.device_time].filter((x): x is number => typeof x === "number");
    return t.length ? Math.max(...t) : null;
  }

  get ageSeconds(): number | null {
    const t = this.dataTime;
    return t === null ? null : Math.max(0, this.now - t);
  }

  get batterySoc(): number | null {
    return this.pick("battery_soc", "inv_soc");
  }
  get pvPower(): number | null {
    return this.pick("generation_power", "inv_pv_power");
  }
  get loadPower(): number | null {
    return this.pick("consumption_power", "inv_load_power");
  }
  get gridPower(): number | null {
    return this.pick("grid_power", "inv_grid_power");
  }
  get gridRelay(): string | null {
    return this.r?.grid_relay ?? null;
  }

  /** false if the relay is open ("Break"), true for any other value, null if unknown. */
  get gridOn(): boolean | null {
    const relay = this.gridRelay?.trim();
    if (!relay) return null;
    return !GRID_RELAY_OPEN.has(relay.toLowerCase());
  }

  /** Positive batteryPower was seen while discharging. */
  get batteryFlow(): { kind: FlowKind; watts: number } | null {
    const discharge = this.r?.discharge_power;
    const charge = this.r?.charge_power;
    // the station reports chargePower as a negative number (-3521 while charging from the grid)
    if (discharge) return { kind: "discharge", watts: Math.abs(discharge) };
    if (charge) return { kind: "charge", watts: Math.abs(charge) };
    const power = this.pick("battery_power", "inv_battery_power");
    if (power === null) return null;
    if (power > 0) return { kind: "discharge", watts: power };
    if (power < 0) return { kind: "charge", watts: -power };
    return { kind: "idle", watts: 0 };
  }

  /**
   * In this house the inverter sees the home load only during outages: with
   * the grid on, the house runs from the grid directly and the inverter
   * reports 0 W. Then "0 W" would be misleading, so the load counts as unknown.
   */
  get loadHiddenByGrid(): boolean {
    return this.gridOn === true && !this.loadPower;
  }

  /**
   * Needs a frequency: 103-122 V at 0 Hz was seen on the GEN input with the
   * generator off (induced voltage), so voltage alone does not count.
   */
  get generatorRunning(): boolean {
    const v = this.r?.gen_voltage;
    return (this.r?.gen_frequency ?? 0) > 0 && (v === null || v === undefined || v >= GEN_VOLTAGE_PRESENT);
  }

  /** Runs now or produced energy today. GenDailyRunTime is not used: its meaning is unclear. */
  get generatorSeen(): boolean {
    return this.generatorRunning || Boolean(this.r?.gen_today_kwh);
  }
}

export interface BatteryEstimate {
  hours: number | null; // null when the battery is not draining
  soc: number;
  reserve: number;
  capacityKwh: number;
  capacitySource: string;
  drainKw: number;
  drainSource: string;
  pvCoversLoad: boolean;
  standby: boolean; // draining, but less than STANDBY_DRAIN_W: no runtime figure
}

/** Below this the battery only feeds the inverter itself (15 W seen with the grid on): "22 days left" is noise. */
export const STANDBY_DRAIN_W = 50;

export function batteryCapacityKwh(s: Snapshot, overrideKwh?: number | null): [number, string] | null {
  if (overrideKwh) return [overrideKwh, "BATTERY_CAPACITY_KWH"];
  const ah = s.r?.battery_rated_ah;
  const v = s.r?.battery_voltage;
  if (ah && v) return [(ah * v) / 1000, `${ah.toFixed(0)} А·ч × ${dec(v)} В`];
  return null;
}

/**
 * Rough runtime: (SOC − reserve) × capacity ÷ drain. Drain is the measured
 * discharge when the battery is discharging (it includes ~110 W of inverter
 * losses), otherwise load − PV.
 */
export function estimateBattery(s: Snapshot, reservePercent: number, overrideKwh?: number | null): BatteryEstimate | null {
  const soc = s.batterySoc;
  const load = s.loadPower;
  const cap = batteryCapacityKwh(s, overrideKwh);
  if (soc === null || cap === null) return null;
  const flow = s.batteryFlow;
  let drainKw: number;
  let drainSource: string;
  if (flow && flow.kind === "discharge" && flow.watts > 0) {
    drainKw = flow.watts / 1000;
    drainSource = "разряд батареи сейчас";
  } else if (load !== null) {
    drainKw = (load - (s.pvPower ?? 0)) / 1000;
    drainSource = "нагрузка минус солнце";
  } else {
    return null;
  }
  const est: BatteryEstimate = {
    hours: null, soc, reserve: reservePercent, capacityKwh: cap[0], capacitySource: cap[1],
    drainKw, drainSource, pvCoversLoad: false, standby: false,
  };
  if (drainKw <= 0) {
    est.pvCoversLoad = true;
    return est;
  }
  if (drainKw * 1000 < STANDBY_DRAIN_W) {
    est.standby = true;
    return est;
  }
  est.hours = ((Math.max(0, soc - reservePercent) / 100) * cap[0]) / drainKw;
  return est;
}

// ----- formatting ---------------------------------------------------------

/** Python-style fixed decimals with a decimal comma: dec(51.77) -> "51,8". */
export function dec(value: number, digits = 1): string {
  return value.toFixed(digits).replace(".", ",");
}

export function fmtW(value: number | null): string {
  if (value === null) return "нет данных";
  if (Math.abs(value) >= 1000) return `${dec(value / 1000, 2)} кВт`;
  return `${value.toFixed(0)} Вт`;
}

export function fmtKwh(value: number | null | undefined): string {
  return value === null || value === undefined ? "нет данных" : `${dec(value)} кВт·ч`;
}

export function fmtDuration(seconds: number): string {
  let minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} мин`;
  const hours = Math.floor(minutes / 60);
  minutes %= 60;
  if (hours < 48) return `${hours} ч ${String(minutes).padStart(2, "0")} мин`;
  return `${Math.floor(hours / 24)} д ${hours % 24} ч`;
}

/** One formatter per time zone: building an Intl.DateTimeFormat is the expensive part. */
const formatters = new Map<string, Intl.DateTimeFormat>();
function localParts(ts: number, timeZone: string): Record<string, string> {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    });
    formatters.set(timeZone, f);
  }
  return Object.fromEntries(f.formatToParts(new Date(ts * 1000)).map((p) => [p.type, p.value]));
}

/** Calendar parts of a unix time in a time zone. */
export function zoned(ts: number, timeZone: string): { day: string; hm: string; dm: string } {
  const p = localParts(ts, timeZone);
  return { day: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}`, dm: `${p.day}.${p.month}` };
}

/** Unix time of the local midnight that starts the day containing ts. */
export function startOfLocalDay(ts: number, timeZone: string): number {
  const p = localParts(ts, timeZone);
  return ts - (Number(p.hour) * 3600 + Number(p.minute) * 60 + Number(p.second));
}

export function fmtAge(s: Snapshot): string {
  const t = s.dataTime;
  if (t === null) return "Время данных неизвестно";
  const when = zoned(t, s.timeZone);
  const stamp = when.day === zoned(s.now, s.timeZone).day ? when.hm : `${when.dm} ${when.hm}`;
  return `Данные от ${stamp} (${fmtDuration(s.ageSeconds ?? 0)} назад)`;
}

/** Inverter draw from the grid above this, while the battery charges, counts as "charging from the grid". */
export const GRID_CHARGE_W = 500;

const MONTHS = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];

/** "9 декабря" in the house's time zone. */
export function fmtDate(ts: number, timeZone: string): string {
  const [, month, day] = zoned(ts, timeZone).day.split("-");
  return `${Number(day)} ${MONTHS[Number(month) - 1]}`;
}

/** Whole percent; halves round up, the same as Python's helper. */
const pct = (v: number): string => `${Math.round(v)}%`;

export function gridLine(s: Snapshot): string {
  const state = s.gridOn;
  if (state === null) return "🔌 Сеть: нет данных";
  if (!state) return "🔌 Сеть: ❌ нет (инвертор отключён от сети)";
  const grid = s.gridPower;
  if (grid === null) return "🔌 Сеть: ✅ есть";
  const flow = s.batteryFlow;
  const charging = flow?.kind === "charge" && grid > GRID_CHARGE_W;
  return `🔌 Сеть: ✅ есть, инвертор берёт ${fmtW(grid)}${charging ? " (заряжает батарею)" : ""}`;
}

export interface StatusOptions {
  reservePercent: number;
  capacityOverrideKwh?: number | null;
  staleMinutes?: number;
  batteryLowPercent?: number;
}

export function batteryHead(s: Snapshot): string {
  const soc = s.batterySoc;
  const flow = s.batteryFlow;
  let head = `🔋 Батарея: ${soc === null ? "нет данных" : pct(soc)}`;
  if (flow) {
    head += { discharge: `, разряжается ${fmtW(flow.watts)}`, charge: `, заряжается ${fmtW(flow.watts)}`, idle: ", без нагрузки" }[flow.kind];
  }
  return head;
}

/** Hours to the reserve while the battery drains, else null (charging, idle, standby or no data). */
export function drainHours(s: Snapshot, o: StatusOptions): number | null {
  if (s.batteryFlow?.kind === "charge") return null;
  const est = estimateBattery(s, o.reservePercent, o.capacityOverrideKwh);
  return est && !est.standby && !est.pvCoversLoad && est.hours !== null ? est.hours : null;
}

/** The "time left" line of /battery. */
export function runtimeLine(s: Snapshot, o: StatusOptions): string {
  const est = estimateBattery(s, o.reservePercent, o.capacityOverrideKwh);
  if (s.batteryFlow?.kind === "charge") return "⏳ Заряжается, время разряда не считается";
  if (est === null) return "⏳ Время не посчитать: не хватает данных";
  if (est.standby) return "⏳ Почти не расходуется, время разряда не считается";
  if (est.pvCoversLoad || est.hours === null) return `⏳ ${idleText(s)}`;
  return `⏳ До резерва ${pct(o.reservePercent)}: примерно ${fmtDuration(est.hours * 3600)} (при неизменной нагрузке)`;
}

/** Why the battery is not draining, for the bot and the dashboard. */
export function idleText(s: Snapshot, indent = ""): string {
  if ((s.pvPower ?? 0) > 0) return `${indent}Солнце сейчас покрывает нагрузку, батарея не тратится`;
  if (s.gridOn) return `${indent}Дом питается от сети, батарея не тратится`;
  return `${indent}Нагрузки нет, батарея не тратится`;
}

export function loadLine(s: Snapshot): string {
  if (s.loadHiddenByGrid) return "🏠 Дом: не видно, пока есть сеть";
  return `🏠 Дом: ${fmtW(s.loadPower)}`;
}

export function formatStatus(s: Snapshot, o: StatusOptions): string {
  if (!s.hasData) return "Данных пока нет. Сборщик ещё не получил ни одного показания.";
  const lines = [`☀️ Солнце: сейчас ${fmtW(s.pvPower)}, за сегодня ${fmtKwh(s.r?.pv_today_kwh)}`, loadLine(s), batteryHead(s)];
  const hours = drainHours(s, o);
  if (hours !== null) {
    lines.push(`   ⏳ хватит примерно на ${fmtDuration(hours * 3600)} (до резерва ${pct(o.reservePercent)}, при неизменной нагрузке)`);
  } else if (estimateBattery(s, o.reservePercent, o.capacityOverrideKwh) === null && s.batteryFlow?.kind !== "charge") {
    lines.push("   ⏳ время не посчитать: не хватает данных");
  }
  lines.push(gridLine(s));
  if (s.generatorRunning) {
    lines.push(`🔧 Генератор: работает, ${dec(s.r?.gen_voltage ?? 0, 0)} В, ${dec(s.r?.gen_frequency ?? 0)} Гц`);
  }
  const age = s.ageSeconds;
  if (age !== null && age > (o.staleMinutes ?? 20) * 60) {
    lines.push("⚠️ Данные устарели. Возможно, на станции нет интернета.");
  }
  lines.push(`ℹ️ ${fmtAge(s)}`);
  return lines.join("\n");
}

/** Our own measurements since local midnight (from SQL). */
export interface DayStats {
  n: number;
  socMin: number | null;
  socMax: number | null;
  pvPeak: number | null;
}

/** Up to three gaps as "01:10–02:40", then how many more. */
function gapList(gaps: DayEnergy["gaps"], timeZone: string): string {
  const shown = gaps.slice(0, 3).map((g) => `${zoned(g.from, timeZone).hm}–${zoned(g.to, timeZone).hm}`);
  return shown.join(", ") + (gaps.length > 3 ? ` и ещё ${gaps.length - 3}` : "");
}

/** Today's charged/discharged, if our own figures have them. */
const hasCounters = (e: DayEnergy | null | undefined): e is DayEnergy =>
  Boolean(e && e.charged !== null && e.discharged !== null && e.baselineAt !== null);

/** ⚠️ lines about today's figures: late start, gaps, a balance that does not add up, fallbacks. */
export function energyWarnings(s: Snapshot, e: DayEnergy | null | undefined): string[] {
  const tz = s.timeZone;
  const out: string[] = [];
  if (!hasCounters(e)) {
    out.push("⚠️ Заряд и отдача из дневных счётчиков инвертора: зарядку от сети они не видят");
  } else if (!e.baselineAtMidnight) {
    out.push(`⚠️ Счёт с ${zoned(e.baselineAt!, tz).hm}: замера около полуночи нет`);
  } else if (e.gridFrom !== null && !e.gridFromMidnight) {
    out.push(`⚠️ Сеть считается с ${zoned(e.gridFrom, tz).hm}: замера около полуночи нет`);
  }
  if (e?.gaps.length) out.push(`⚠️ Пропуски в замерах, не учтены: ${gapList(e.gaps, tz)}`);
  const b = e?.balance;
  if (b && !b.ok) {
    out.push(`⚠️ Цифры батареи не сходятся: ${pct(b.socStart)} → ${pct(b.socEnd)}, а по счётчикам должно быть ≈${pct(b.expected)}`);
  }
  return out;
}

/** `energy` null or missing (an error, or no figures yet): the inverter's daily counters, with a warning. */
export function formatToday(s: Snapshot, stats: DayStats | null, energy?: DayEnergy | null): string {
  const r = s.r;
  if (!r || r.device_time === null) return "Данных инвертора пока нет.";
  const tz = s.timeZone;
  const withStats = Boolean(stats && stats.n && stats.socMin !== null && stats.socMax !== null);
  const peak = withStats && stats!.pvPeak !== null ? ` (пик ${fmtW(stats!.pvPeak)})` : "";
  const soc = s.batterySoc;
  const range = withStats ? ` (за день ${stats!.socMin!.toFixed(0)}–${stats!.socMax!.toFixed(0)}%)` : "";

  const counters = hasCounters(energy);
  const charged = counters ? energy.charged : r.battery_in_today_kwh;
  const discharged = counters ? energy.discharged : r.battery_out_today_kwh;
  const ok = counters && energy.balance?.ok ? " ✅ сходится" : "";
  const kwh = (v: number | null | undefined) => (v === null || v === undefined ? "?" : dec(v));
  const gridIn = energy?.gridIn ?? null;
  const out = `в сеть: ${kwh(r.grid_out_today_kwh)}`;

  const lines = [
    `📅 Сегодня, ${fmtDate(s.now, tz)}`,
    "",
    `☀️ Солнце: ${fmtKwh(r.pv_today_kwh)}${peak}`,
    `🔋 Батарея: ${soc === null ? "нет данных" : `сейчас ${pct(soc)}`}${range}`,
    `   заряжено ${kwh(charged)} · отдано ${kwh(discharged)} кВт·ч${ok}`,
    ...(gridIn === null
      ? [`🔌 Из сети: нет данных · ${out}`]
      : [`🔌 Из сети: ≈${dec(gridIn)} кВт·ч · ${out}`, "   Это только то, что взял инвертор, а не весь дом"]),
    `🏠 Дом: ${fmtKwh(r.load_today_kwh)} (видно только при отключениях)`,
  ];
  if (s.generatorSeen) lines.push(`🔧 Генератор: ${fmtKwh(r.gen_today_kwh)}`);
  lines.push("");
  lines.push(...energyWarnings(s, energy));
  if (zoned(r.device_time, tz).day < zoned(s.now, tz).day) {
    lines.push(`⚠️ Последние данные инвертора за ${zoned(r.device_time, tz).dm}, счётчики могут относиться ко вчерашнему дню`);
  }
  lines.push(`ℹ️ ${fmtAge(s)}`);
  return lines.join("\n");
}

const RELAY_TEXT: Record<string, string> = { break: "разомкнуто, сети нет", "pull-in": "замкнуто, сеть подключена" };

/** The «Батарея» button: state, time left, today's energy and the technical values. */
export function formatBattery(s: Snapshot, o: StatusOptions, energy?: DayEnergy | null): string {
  if (!s.hasData) return "Данных пока нет.";
  const r = s.r!;
  const lines = [batteryHead(s), runtimeLine(s, o), ""];
  const cap = batteryCapacityKwh(s, o.capacityOverrideKwh);
  const soc = s.batterySoc;
  if (cap && soc !== null) lines.push(`Запас сейчас: ≈${dec((soc / 100) * cap[0])} кВт·ч из ${dec(cap[0])}`);
  if (hasCounters(energy)) {
    lines.push(`За сегодня: заряжено ${dec(energy.charged!)} · отдано ${dec(energy.discharged!)} кВт·ч`);
    const b = energy.balance;
    if (b) {
      const path = `${pct(b.socStart)} → ${pct(b.socEnd)}, по счётчикам ≈${pct(b.expected)} (допуск ±${pct(b.tolerance)})`;
      lines.push(b.ok ? `   ✅ сходится: ${path}` : `   ⚠️ не сходится: ${path}`);
    }
  } else {
    lines.push(`За сегодня: заряжено ${fmtKwh(r.battery_in_today_kwh)} · отдано ${fmtKwh(r.battery_out_today_kwh)} (дневные счётчики инвертора)`);
  }
  lines.push("");
  lines.push(`⚙️ Напряжение батареи: ${r.battery_voltage === null ? "нет данных" : `${dec(r.battery_voltage)} В`}`);
  if (o.capacityOverrideKwh) {
    lines.push(`⚙️ Ёмкость: ${dec(o.capacityOverrideKwh)} кВт·ч (задана в настройках)`);
  } else {
    const ah = r.battery_rated_ah;
    lines.push(`⚙️ Ёмкость: ${ah === null ? "нет данных" : `${ah.toFixed(0)} А·ч`}${cap ? ` (≈${dec(cap[0])} кВт·ч)` : ""}`);
  }
  if (o.batteryLowPercent !== undefined) lines.push(`⚙️ Алерт, если заряд ниже ${pct(o.batteryLowPercent)}`);
  const relay = s.gridRelay?.trim();
  if (relay) {
    const meaning = RELAY_TEXT[relay.toLowerCase()] ?? (s.gridOn ? "сеть подключена" : "");
    lines.push(`⚙️ Реле сети: ${relay}${meaning ? ` (${meaning})` : ""}`);
  }
  if (r.gen_runtime_today_h !== null) lines.push(`⚙️ GenDailyRunTime: ${dec(r.gen_runtime_today_h)} ч (значение неясно)`);
  lines.push(`ℹ️ ${fmtAge(s)}`);
  return lines.join("\n");
}
