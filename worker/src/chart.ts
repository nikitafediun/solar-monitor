/**
 * The «График» button: battery % over the last 24 hours as one bar per hour,
 * plus when the grid was gone and when the grid charged the battery.
 * The bars and the hour labels go into <pre> so they line up in Telegram;
 * the message is sent with parse_mode HTML, so all text is escaped.
 */
import { MAX_GAP_S } from "./energy";
import { fmtDuration, GRID_CHARGE_W, zoned } from "./status";

export interface ChartRow {
  t: number; // unix seconds
  soc: number | null;
  gridW: number | null; // + = taken from the grid
  batteryW: number | null; // + = discharging
  chargeW: number | null; // station chargePower (negative while charging)
  relay: string | null; // GridRelayStatus
}

const BARS = "▁▂▃▄▅▆▇█";

export const escapeHtml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * One character per hour, scaled from the lowest to the highest hourly
 * average so a 59-96 % day is readable; "·" = no data that hour.
 */
export function bars(avgByHour: Map<number, number>, fromHour: number, hours = 24): string {
  const values = [...avgByHour.values()];
  const lo = Math.min(...values);
  const span = Math.max(...values) - lo;
  let line = "";
  for (let h = fromHour; h < fromHour + hours; h++) {
    const v = avgByHour.get(h);
    if (v === undefined) line += "·";
    else line += span < 1 ? BARS[3] : BARS[Math.min(7, Math.floor(((v - lo) / span) * 8))];
  }
  return line;
}

/** Hour labels every three hours, three characters each, under the bars. */
export function hourLabels(fromHour: number, timeZone: string, hours = 24): string {
  let line = "";
  for (let i = 0; i < hours; i += 3) line += `${zoned((fromHour + i) * 3600, timeZone).hm.slice(0, 2)} `;
  return line.trimEnd();
}

export interface Interval {
  from: number;
  to: number | null; // null: still going on
}

/**
 * Runs of readings that match. A run ends at the first reading that does
 * not match (`endAtNext`, e.g. the moment the grid came back) or at the last
 * one that does; a gap longer than MAX_GAP_S also ends it.
 */
export function intervals(rows: ChartRow[], match: (r: ChartRow) => boolean, endAtNext: boolean): Interval[] {
  const out: Interval[] = [];
  let cur: Interval | null = null;
  let lastT = -Infinity;
  for (const r of rows) {
    if (cur && r.t - lastT > MAX_GAP_S) {
      cur.to = lastT;
      cur = null;
    }
    if (match(r)) {
      if (!cur) {
        cur = { from: r.t, to: null };
        out.push(cur);
      }
    } else if (cur) {
      cur.to = endAtNext ? r.t : lastT;
      cur = null;
    }
    lastT = r.t;
  }
  return out;
}

export const gridOff = (r: ChartRow): boolean => r.relay?.trim().toLowerCase() === "break";

export function gridCharging(r: ChartRow): boolean {
  const charging = r.chargeW ? Math.abs(r.chargeW) : r.batteryW !== null && r.batteryW < 0 ? -r.batteryW : 0;
  return (r.gridW ?? 0) > GRID_CHARGE_W && charging > GRID_CHARGE_W;
}

function fmtIntervals(list: Interval[], now: number, timeZone: string): string {
  if (!list.length) return "не было";
  return list
    .map((iv) => {
      const end = iv.to ?? now;
      const long = end - iv.from >= 3600 ? ` (${fmtDuration(end - iv.from)})` : "";
      return `${zoned(iv.from, timeZone).hm}–${iv.to === null ? "сейчас" : zoned(iv.to, timeZone).hm}${long}`;
    })
    .join(", ");
}

/** HTML text of the chart message. `rows` must be sorted by time. */
export function formatChart(rows: ChartRow[], now: number, timeZone: string, socNow: number | null): string {
  const fromHour = Math.floor(now / 3600) - 23;
  const day = rows.filter((r) => r.t >= fromHour * 3600);
  const withSoc = day.filter((r): r is ChartRow & { soc: number } => r.soc !== null);
  if (!withSoc.length) return "За последние 24 часа данных нет.";

  const sums = new Map<number, [number, number]>();
  for (const r of withSoc) {
    const h = Math.floor(r.t / 3600);
    const [s, n] = sums.get(h) ?? [0, 0];
    sums.set(h, [s + r.soc, n + 1]);
  }
  const avg = new Map([...sums].map(([h, [s, n]]) => [h, s / n]));
  const min = withSoc.reduce((a, b) => (b.soc < a.soc ? b : a));
  const max = withSoc.reduce((a, b) => (b.soc > a.soc ? b : a));
  const hm = (t: number) => zoned(t, timeZone).hm;

  const lines = [
    "📈 Заряд батареи за 24 ч (по часам)",
    `<pre>${bars(avg, fromHour)}\n${escapeHtml(hourLabels(fromHour, timeZone))}</pre>`,
    `мин ${min.soc.toFixed(0)}% (${hm(min.t)}) · макс ${max.soc.toFixed(0)}% (${hm(max.t)})` +
      (socNow === null ? "" : ` · сейчас ${socNow.toFixed(0)}%`),
    `⚡ Без сети: ${fmtIntervals(intervals(day, gridOff, true), now, timeZone)}`,
    `🔌 Зарядка от сети: ${fmtIntervals(intervals(day, gridCharging, false), now, timeZone)}`,
    "",
    escapeHtml("Подробный график — «Открыть дашборд»"),
  ];
  return lines.join("\n");
}
