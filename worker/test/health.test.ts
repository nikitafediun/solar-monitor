import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { LAST_COLLECT_KEY } from "../src/collector";
import { kvSet } from "../src/store";
import { freshDb } from "./helpers";

const now = () => Math.floor(Date.now() / 1000);

describe("/health", () => {
  it("is 503 before the first collection", async () => {
    await freshDb();
    const res = await SELF.fetch("https://example.com/health");
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, last_collect_age_seconds: null });
  });

  it("is 200 when the last collection is fresh", async () => {
    await freshDb();
    await kvSet(env.DB, LAST_COLLECT_KEY, now() - 300, now() - 300);
    const res = await SELF.fetch("https://example.com/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; last_collect_age_seconds: number };
    expect(body.ok).toBe(true);
    expect(body.last_collect_age_seconds).toBeGreaterThanOrEqual(300);
  });

  it("is 503 after 15 minutes without a collection", async () => {
    await freshDb();
    await kvSet(env.DB, LAST_COLLECT_KEY, now() - 16 * 60, now() - 16 * 60);
    expect((await SELF.fetch("https://example.com/health")).status).toBe(503);
  });

  it("returns 404 elsewhere", async () => {
    expect((await SELF.fetch("https://example.com/nope")).status).toBe(404);
  });
});
