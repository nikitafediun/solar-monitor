/**
 * solar-monitor on Cloudflare Workers.
 *
 * scheduled: collector (every 5 minutes), alerts and the daily summary to
 *   Telegram, daily cleanup of old raw JSON.
 * fetch: /health, POST /telegram (bot webhook), /app (Mini App dashboard)
 *   and /api/dashboard (owner and approved members, checked with
 *   Telegram's initData signature and the members table).
 * Logs are one JSON line per event and never contain secrets or tokens.
 */
import "./env";
import { APP_CSP, APP_CSS, APP_HTML, APP_JS } from "./app-page";
import { handleUpdate, SECRET_HEADER, secretMatches } from "./bot";
import { buildDashboard, demoReading, demoSeries } from "./dashboard";
import { LAST_COLLECT_KEY } from "./collector";
import { runCollector } from "./cron";
import { notify } from "./notify";
import { loadSettings, telegramConfig } from "./settings";
import { Telegram } from "./telegram";
import { checkInitData } from "./webapp-auth";
import { roleOf } from "./members";
import { hourlySoc, kvGet, latestReading, purgeOldRaw, socSeries } from "./store";
import { nowSeconds } from "./util";

export { missingSecrets } from "./cron";

/** Run the raw-JSON cleanup once a day, in the 03:00 UTC cron run. */
export function isCleanupRun(scheduledTimeMs: number): boolean {
  const d = new Date(scheduledTimeMs);
  return d.getUTCHours() === 3 && d.getUTCMinutes() < 5;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") return health(env);
    if (url.pathname === "/telegram" && request.method === "POST") {
      return telegramWebhook(request, env, url);
    }
    if (url.pathname === "/app") return asset(APP_HTML, "text/html; charset=utf-8");
    if (url.pathname === "/app.css") return asset(APP_CSS, "text/css; charset=utf-8");
    if (url.pathname === "/app.js") return asset(APP_JS, "text/javascript; charset=utf-8");
    if (url.pathname === "/api/dashboard") return dashboardApi(request, env, url);
    return new Response("Not found", { status: 404 });
  },

  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    const started = Date.now();
    try {
      const out = await runCollector(env, nowSeconds);
      switch (out.kind) {
        case "skipped": // do not call Deye with half a configuration
          console.error(JSON.stringify({ event: "collect_skipped", missing_secrets: out.missing }));
          break;
        case "paused":
          console.warn(JSON.stringify({ event: "collect_paused", reason: out.pause.reason }));
          break;
        case "ok":
          console.log(JSON.stringify({
            event: "collect",
            stations: out.result.stations,
            new_readings: out.result.newReadings,
            api_calls: out.result.apiCalls,
            inventory_refreshed: out.result.inventoryRefreshed,
            ms: Date.now() - started,
          }));
          break;
        case "auth_rejected":
          console.error(JSON.stringify({ event: "deye_login_rejected_paused", error: out.error, api_calls: out.apiCalls }));
          break;
        case "failed":
          console.error(JSON.stringify({ event: "collect_failed", error: out.error, api_calls: out.apiCalls }));
          break;
      }
      const tg = telegramConfig(env as unknown as Record<string, unknown>);
      if (tg) {
        const settings = loadSettings(env as unknown as Record<string, unknown>);
        const minute = new Date(controller.scheduledTime).getUTCMinutes();
        const n = await notify(env.DB, new Telegram(tg.token), tg.chatId, out, settings, nowSeconds(), minute);
        if (n.sent.length || n.failed.length) {
          console.log(JSON.stringify({ event: "notify", sent: n.sent, failed: n.failed, member_failed: n.memberFailed }));
        }
      }
      if (out.kind === "failed") throw new Error("collect failed"); // mark the cron run as failed in the dashboard
    } finally {
      if (isCleanupRun(controller.scheduledTime)) {
        const cleared = await purgeOldRaw(env.DB, nowSeconds());
        console.log(JSON.stringify({ event: "cleanup", raw_cleared: cleared }));
      }
    }
  },
} satisfies ExportedHandler<Env>;

async function telegramWebhook(request: Request, env: Env, url: URL): Promise<Response> {
  const e = env as unknown as Record<string, unknown>;
  const tg = telegramConfig(e);
  const secret = env.TELEGRAM_WEBHOOK_SECRET ?? "";
  if (!tg || !(await secretMatches(request.headers.get(SECRET_HEADER), secret))) {
    return new Response("Unauthorized", { status: 401 });
  }
  let update: unknown;
  try {
    update = await request.json();
  } catch {
    return new Response("Bad request", { status: 400 });
  }
  try {
    const result = await handleUpdate(update as Parameters<typeof handleUpdate>[0], {
      db: env.DB,
      tg: new Telegram(tg.token),
      ownerId: tg.chatId,
      settings: loadSettings(e),
      now: nowSeconds(),
      dashboardUrl: `${url.origin}/app`,
    });
    console.log(JSON.stringify({ event: "telegram_update", result }));
  } catch (err) {
    // answer 200 anyway: a retry storm from Telegram would not help
    console.error(JSON.stringify({ event: "telegram_update_failed", error: err instanceof Error ? err.message : "unknown" }));
  }
  return new Response("ok");
}

const SECURITY_HEADERS = {
  "content-security-policy": APP_CSP,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

function asset(body: string, type: string): Response {
  return new Response(body, { headers: { "content-type": type, "cache-control": "no-cache", ...SECURITY_HEADERS } });
}

const noStore = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store", ...SECURITY_HEADERS } });

/**
 * GET ?demo=1: made-up data, no login. POST with "Authorization: tma <initData>":
 * real data, only for the owner or an approved member opening the app from
 * Telegram. The role is checked on every request, so a removed member loses
 * the dashboard on its next refresh (at most a minute).
 */
async function dashboardApi(request: Request, env: Env, url: URL): Promise<Response> {
  const e = env as unknown as Record<string, unknown>;
  const settings = loadSettings(e);
  const now = nowSeconds();

  if (request.method === "GET" && url.searchParams.has("demo")) {
    return noStore(buildDashboard(demoReading(now), demoSeries(now, 24, 300), demoSeries(now, 168, 3600), settings, now, true));
  }
  if (request.method !== "POST") return noStore({ error: "method not allowed" }, 405);

  const tg = telegramConfig(e);
  const header = request.headers.get("authorization") ?? "";
  const initData = header.startsWith("tma ") ? header.slice(4) : "";
  const auth = tg ? await checkInitData(initData, tg.token, now) : { ok: false as const, reason: "not configured" };
  if (!auth.ok) {
    console.warn(JSON.stringify({ event: "dashboard_denied", reason: auth.reason }));
    return noStore({ error: "unauthorized" }, 401);
  }
  const role = await roleOf(env.DB, auth.userId, tg!.chatId);
  if (role !== "owner" && role !== "active") {
    console.warn(JSON.stringify({ event: "dashboard_denied", reason: "no access" }));
    return noStore({ error: "forbidden" }, 403);
  }
  const [reading, day, hours] = await Promise.all([
    latestReading(env.DB),
    socSeries(env.DB, now - 86_400),
    hourlySoc(env.DB, now - 7 * 86_400),
  ]);
  const week = hours.filter((h) => h.soc !== null).map((h) => ({ t: h.hour * 3600 + 1800, soc: Math.round(h.soc! * 10) / 10 }));
  return noStore(buildDashboard(reading, day, week, settings, now));
}

/** A collection older than this makes /health fail (UptimeRobot then alerts). */
export const HEALTH_MAX_AGE_SECONDS = 15 * 60;

/**
 * 200 only if the last successful collection is at most 15 minutes old,
 * otherwise 503. Public, so it says nothing about the house: only the age.
 */
async function health(env: Env): Promise<Response> {
  let age: number | null = null;
  try {
    const last = await kvGet<number>(env.DB, LAST_COLLECT_KEY);
    if (last) age = nowSeconds() - last.updatedAt;
  } catch {
    // D1 unreachable: unhealthy
  }
  const ok = age !== null && age <= HEALTH_MAX_AGE_SECONDS;
  return Response.json(
    { ok, service: "solar-monitor", last_collect_age_seconds: age },
    { status: ok ? 200 : 503, headers: { "cache-control": "no-store" } },
  );
}
