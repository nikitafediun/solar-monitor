import { describe, expect, it } from "vitest";
import { bars, escapeHtml, formatChart, gridCharging, hourLabels, intervals, type ChartRow } from "../src/chart";

const TZ = "Europe/Kyiv";
const H = 3600;
// 2026-12-09 00:50 in Kyiv: the 24 h window starts at 01:00 local on 8 December
const NOW = Date.UTC(2026, 11, 8, 22, 50) / 1000;
const FROM = Math.floor(NOW / H) - 23;

/** One reading every 5 minutes over the last 24 h, shaped like 8-9 December. */
function day(): ChartRow[] {
  const rows: ChartRow[] = [];
  for (let t = FROM * H; t <= NOW; t += 300) {
    const local = (t - FROM * H) / H + 1; // hours since 00:00 local
    const outage = (local >= 11.5 && local < 18.5) || local >= 23.25;
    const charging = local >= 18.5 && local < 19.75;
    const soc = outage ? Math.max(59, 93 - (local - 11.5) * 5) : charging ? 59 + (local - 18.5) * 29 : 93;
    rows.push({
      t, soc: Math.round(soc), gridW: charging ? 3700 : outage ? 0 : 25, batteryW: charging ? -3500 : outage ? 450 : 0,
      chargeW: null, relay: outage ? "Break" : "Pull-in",
    });
  }
  return rows;
}

describe("bars", () => {
  it("scales from the lowest to the highest hour and marks gaps", () => {
    expect(bars(new Map([[10, 59], [12, 96], [13, 77.5]]), 10, 4)).toBe("▁·█▅");
  });

  it("draws a flat day as a flat line", () => {
    expect(bars(new Map([[1, 90], [2, 90.4]]), 1, 2)).toBe("▄▄");
  });
});

describe("hourLabels", () => {
  it("labels every third hour in local time, under the bars", () => {
    expect(hourLabels(FROM, TZ)).toBe("01 04 07 10 13 16 19 22");
  });
});

describe("intervals", () => {
  const rows = (pattern: string): ChartRow[] =>
    [...pattern].map((c, i) => ({ t: i * 300, soc: 50, gridW: 0, batteryW: 0, chargeW: null, relay: c === "x" ? "Break" : "Pull-in" }));
  const off = (r: ChartRow) => r.relay === "Break";

  it("ends an outage when the grid is back, or leaves it open", () => {
    expect(intervals(rows("..xxx..x"), off, true)).toEqual([{ from: 600, to: 1500 }, { from: 2100, to: null }]);
  });

  it("ends a run at its last reading when asked", () => {
    expect(intervals(rows(".xx."), off, false)).toEqual([{ from: 300, to: 600 }]);
  });

  it("does not bridge a long gap in the readings", () => {
    const r = rows("xx");
    r[1]!.t = 300 + 3600;
    expect(intervals(r, off, true)).toEqual([{ from: 0, to: 0 }, { from: 3900, to: null }]);
  });
});

describe("gridCharging", () => {
  it("needs both power from the grid and a charging battery", () => {
    const base: ChartRow = { t: 0, soc: 60, gridW: 3700, batteryW: -3500, chargeW: null, relay: "Pull-in" };
    expect(gridCharging(base)).toBe(true);
    expect(gridCharging({ ...base, batteryW: null, chargeW: -3521 })).toBe(true); // station chargePower is negative
    expect(gridCharging({ ...base, gridW: 25 })).toBe(false); // idle draw
    expect(gridCharging({ ...base, batteryW: -120 })).toBe(false); // trickle from the sun
  });
});

describe("formatChart", () => {
  it("shows the day: bars in <pre>, min and max with times, outages and grid charging", () => {
    const text = formatChart(day(), NOW, TZ, 89);
    const lines = text.split("\n");
    expect(lines[0]).toBe("📈 Заряд батареи за 24 ч (по часам)");
    expect(lines[1]).toMatch(/^<pre>[▁-█·]{24}$/u);
    expect(lines[2]).toBe("01 04 07 10 13 16 19 22</pre>");
    expect(lines[3]).toMatch(/^мин 59% \(\d\d:\d\d\) · макс 93% \(01:00\) · сейчас 89%$/);
    expect(lines[4]).toBe("⚡ Без сети: 11:30–18:30 (7 ч 00 мин), 23:15–сейчас (1 ч 35 мин)");
    expect(lines[5]).toBe("🔌 Зарядка от сети: 18:30–19:40 (1 ч 10 мин)");
    expect(lines[7]).toBe("Подробный график — «Открыть дашборд»");
  });

  it("says when there was no outage and no grid charging", () => {
    const quiet = day().map((r) => ({ ...r, relay: "Pull-in", gridW: 25, batteryW: 0 }));
    const text = formatChart(quiet, NOW, TZ, null);
    expect(text).toContain("⚡ Без сети: не было");
    expect(text).toContain("🔌 Зарядка от сети: не было");
    expect(text).not.toContain("сейчас");
  });

  it("handles a day without data", () => {
    expect(formatChart([], NOW, TZ, null)).toBe("За последние 24 часа данных нет.");
  });

  it("escapes HTML", () => {
    expect(escapeHtml("a < b & c > d")).toBe("a &lt; b &amp; c &gt; d");
  });
});
