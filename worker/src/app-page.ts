/**
 * The Mini App page: /app (HTML), /app.css, /app.js. No framework, no build
 * step. Values are inserted with textContent only. Colours come from the
 * Telegram theme (--tg-theme-* variables set by telegram-web-app.js), with
 * light/dark fallbacks when opened in a normal browser (demo mode).
 */
export const TELEGRAM_SCRIPT = "https://telegram.org/js/telegram-web-app.js";

export const APP_CSP = [
  "default-src 'none'",
  `script-src 'self' https://telegram.org`,
  "style-src 'self'",
  "connect-src 'self'",
  "img-src 'self' data:",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

export const APP_HTML = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Дашборд</title>
<link rel="stylesheet" href="/app.css">
<script src="${TELEGRAM_SCRIPT}"></script>
</head>
<body>
<main>
  <header>
    <h1>Дашборд</h1>
    <span id="time" class="muted"></span>
  </header>
  <p id="banner" class="banner" hidden></p>
  <section class="battery">
    <svg class="ring" viewBox="0 0 112 112" role="img" aria-labelledby="soc">
      <circle class="track" cx="56" cy="56" r="46"></circle>
      <circle id="arc" class="arc" cx="56" cy="56" r="46" transform="rotate(-90 56 56)"></circle>
      <text id="soc" x="56" y="56">–</text>
    </svg>
    <div>
      <div id="flow" class="strong">–</div>
      <div id="runtime" class="muted"></div>
      <div id="reserve" class="hint"></div>
    </div>
  </section>
  <section class="cards">
    <div class="card"><div class="label">Солнце</div><div id="pv" class="value">–</div></div>
    <div class="card"><div class="label">Дом</div><div id="load" class="value">–</div><div id="loadNote" class="hint"></div></div>
    <div class="card" id="gridCard"><div class="label">Сеть</div><div id="grid" class="value">–</div></div>
  </section>
  <section>
    <div class="chart-head">
      <span class="strong">Заряд батареи</span>
      <div class="toggle" role="group" aria-label="Период">
        <button id="btnDay" aria-pressed="true">24 ч</button>
        <button id="btnWeek" aria-pressed="false">7 дней</button>
      </div>
    </div>
    <svg id="chart" class="chart" viewBox="0 0 320 140" role="img" aria-label="График заряда батареи"></svg>
  </section>
</main>
<script src="/app.js"></script>
</body>
</html>`;

export const APP_CSS = `
:root {
  --bg: var(--tg-theme-bg-color, #ffffff);
  --text: var(--tg-theme-text-color, #1b1b1b);
  --hint: var(--tg-theme-hint-color, #7d7d7d);
  --card: var(--tg-theme-secondary-bg-color, #f1f1f4);
  --accent: var(--tg-theme-button-color, #2f80ed);
  --danger: var(--tg-theme-destructive-text-color, #d63c3c);
  --green: #2e9e5b; --amber: #e0a020; --red: #e0483e;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: var(--tg-theme-bg-color, #17191c);
    --text: var(--tg-theme-text-color, #f2f2f2);
    --hint: var(--tg-theme-hint-color, #8d9196);
    --card: var(--tg-theme-secondary-bg-color, #24272b);
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text);
  font: 15px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
main { max-width: 480px; margin: 0 auto; padding: 16px; }
header { display: flex; justify-content: space-between; align-items: baseline; }
h1 { font-size: 20px; font-weight: 600; margin: 0 0 12px; }
.muted { color: var(--hint); font-size: 14px; }
.hint { color: var(--hint); font-size: 12px; margin-top: 4px; }
.strong { font-weight: 600; }
.banner { background: var(--card); border-radius: 10px; padding: 8px 12px; font-size: 14px; margin: 0 0 12px; }
.banner.warn { color: var(--danger); }
.battery { display: flex; align-items: center; gap: 16px; margin-bottom: 14px; }
.ring { width: 112px; height: 112px; flex: none; }
.ring circle { fill: none; stroke-width: 10; }
.ring .track { stroke: var(--card); }
.ring .arc { stroke: var(--hint); stroke-linecap: round; stroke-dasharray: 0 289; }
.ring .arc.green { stroke: var(--green); } .ring .arc.amber { stroke: var(--amber); } .ring .arc.red { stroke: var(--red); }
.ring text { font-size: 26px; font-weight: 600; fill: var(--text); text-anchor: middle; dominant-baseline: central; }
.cards { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin-bottom: 16px; }
.card { background: var(--card); border-radius: 10px; padding: 10px; }
.card .label { color: var(--hint); font-size: 12px; }
.card .value { font-size: 17px; font-weight: 600; margin-top: 2px; overflow-wrap: anywhere; }
.card.off { background: color-mix(in srgb, var(--red) 16%, var(--card)); }
.card.off .label, .card.off .value { color: var(--red); }
.chart-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; }
.toggle { display: flex; border: 1px solid var(--card); border-radius: 8px; overflow: hidden; }
.toggle button { border: 0; background: transparent; color: var(--hint); font: inherit; font-size: 13px; padding: 4px 12px; }
.toggle button[aria-pressed="true"] { background: var(--card); color: var(--text); }
.chart { width: 100%; height: auto; display: block; }
.chart .grid { stroke: var(--card); stroke-width: 1; }
.chart .axis { fill: var(--hint); font-size: 10px; }
.chart .line { fill: none; stroke: var(--accent); stroke-width: 2; stroke-linejoin: round; }
.chart .limit { stroke: var(--red); stroke-width: 1; stroke-dasharray: 3 3; }
.chart .limit-label { fill: var(--red); font-size: 10px; }
`;

export const APP_JS = `"use strict";
(function () {
  var tg = window.Telegram && window.Telegram.WebApp;
  var demo = new URLSearchParams(location.search).has("demo");
  var data = null, range = "day";
  var NS = "http://www.w3.org/2000/svg";
  function $(id) { return document.getElementById(id); }
  function text(id, v) { $(id).textContent = v; }
  function banner(msg, warn) { var b = $("banner"); b.textContent = msg; b.hidden = !msg; b.className = warn ? "banner warn" : "banner"; }

  if (tg) { tg.ready(); tg.expand(); }

  function load() {
    var req;
    if (demo) {
      req = fetch("/api/dashboard?demo=1");
    } else if (tg && tg.initData) {
      req = fetch("/api/dashboard", { method: "POST", headers: { Authorization: "tma " + tg.initData } });
    } else {
      banner("Откройте дашборд из Telegram-бота: кнопка «Открыть дашборд». Демо: добавьте ?demo=1 к адресу.", true);
      return;
    }
    req.then(function (r) {
      if (r.status === 401 || r.status === 403) throw new Error("Нет доступа: попросите владельца пригласить вас в бота.");
      if (!r.ok) throw new Error("Сервер ответил " + r.status + ". Попробуйте позже.");
      return r.json();
    }).then(function (d) { data = d; render(); })
      .catch(function (e) { banner(e.message || "Не удалось загрузить данные.", true); });
  }

  function render() {
    var d = data;
    if (!d.hasData) { banner("Данных пока нет.", true); return; }
    banner(d.demo ? "Демо-режим: данные выдуманы." : (d.stale ? "Данные устарели: возможно, на станции нет интернета." : ""), d.stale && !d.demo);
    text("time", "данные от " + d.dataTime);
    text("soc", d.soc === null ? "–" : d.soc + "%");
    var arc = $("arc");
    arc.setAttribute("class", "arc " + d.ring);
    arc.style.strokeDasharray = ((d.soc || 0) / 100 * 289).toFixed(1) + " 289";
    text("flow", d.flow);
    text("runtime", d.runtime);
    text("reserve", "резерв " + d.reserve + "%, тревога ниже " + d.alertPercent + "%");
    text("pv", d.pv);
    text("load", d.load);
    text("loadNote", d.loadNote || "");
    text("grid", d.grid.text);
    $("gridCard").className = d.grid.on === false ? "card off" : "card";
    chart();
  }

  function el(name, attrs, content) {
    var e = document.createElementNS(NS, name);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    if (content !== undefined) e.textContent = content;
    return e;
  }

  function chart() {
    var svg = $("chart");
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    var pts = range === "day" ? data.day : data.week;
    var L = 26, R = 316, T = 8, B = 118;
    var now = Date.now() / 1000, span = range === "day" ? 86400 : 7 * 86400, from = now - span;
    function x(t) { return L + (Math.max(t, from) - from) / span * (R - L); }
    function y(v) { return B - v / 100 * (B - T); }
    [0, 50, 100].forEach(function (v) {
      svg.appendChild(el("line", { "class": "grid", x1: L, x2: R, y1: y(v), y2: y(v) }));
      svg.appendChild(el("text", { "class": "axis", x: L - 4, y: y(v) + 3, "text-anchor": "end" }, String(v)));
    });
    svg.appendChild(el("line", { "class": "limit", x1: L, x2: R, y1: y(data.alertPercent), y2: y(data.alertPercent) }));
    svg.appendChild(el("text", { "class": "limit-label", x: L + 3, y: y(data.alertPercent) + 11, "text-anchor": "start" }, data.alertPercent + "%"));
    var labels = range === "day" ? ["−24 ч", "−12 ч", "сейчас"] : ["−7 дн", "−3,5 дн", "сейчас"];
    [L, (L + R) / 2, R].forEach(function (px, i) {
      svg.appendChild(el("text", { "class": "axis", x: px, y: 134, "text-anchor": i === 0 ? "start" : i === 2 ? "end" : "middle" }, labels[i]));
    });
    var gap = range === "day" ? 1800 : 3 * 3600, d = "", prev = null;
    pts.forEach(function (p) {
      if (p.t < from) return;
      d += (prev === null || p.t - prev > gap ? "M" : "L") + x(p.t).toFixed(1) + " " + y(p.soc).toFixed(1) + " ";
      prev = p.t;
    });
    if (d) svg.appendChild(el("path", { "class": "line", d: d }));
    else svg.appendChild(el("text", { "class": "axis", x: (L + R) / 2, y: 64, "text-anchor": "middle" }, "нет данных за этот период"));
  }

  function setRange(r) {
    range = r;
    $("btnDay").setAttribute("aria-pressed", String(r === "day"));
    $("btnWeek").setAttribute("aria-pressed", String(r === "week"));
    if (data) chart();
  }
  $("btnDay").addEventListener("click", function () { setRange("day"); });
  $("btnWeek").addEventListener("click", function () { setRange("week"); });

  load();
  setInterval(load, 60000);
})();
`;
