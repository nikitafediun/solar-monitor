import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { PAUSE_KEY, runCollector } from "../src/cron";
import { DeyeAuthError } from "../src/deye";
import { kvGet } from "../src/store";
import { addHappyPath, BASE, Clock, FakeFetch, freshDb, json, makeTestClient } from "./helpers";

const rejected = (msg = "Incorrect password, 2 attempt remaining") =>
  json({ code: "2101025", msg: JSON.stringify({ error: msg }), success: false });

async function testEnv(): Promise<Env> {
  const DB = await freshDb();
  return { ...env, DB, DEYE_BASE_URL: BASE as Env["DEYE_BASE_URL"], DEYE_APP_ID: "a", DEYE_APP_SECRET: "s", DEYE_EMAIL: "e@example.com", DEYE_PASSWORD: "p" };
}

const opts = (f: FakeFetch) => ({ fetch: f.fetch, sleep: async () => {} });

describe("runCollector", () => {
  it("collects when everything is fine", async () => {
    const e = await testEnv();
    const out = await runCollector(e, new Clock().now, opts(addHappyPath(new FakeFetch())));
    expect(out.kind).toBe("ok");
  });

  it("skips without calling Deye when a secret is missing", async () => {
    const e = { ...(await testEnv()), DEYE_PASSWORD: "" };
    const f = new FakeFetch();
    expect(await runCollector(e, new Clock().now, opts(f))).toEqual({ kind: "skipped", missing: ["DEYE_PASSWORD"] });
    expect(f.requests).toHaveLength(0);
  });

  it("pauses after a rejected login and never tries the password again", async () => {
    const e = await testEnv();
    const clock = new Clock();
    const f = new FakeFetch().add("/v1.0/account/token", rejected());

    const first = await runCollector(e, clock.now, opts(f));
    expect(first).toMatchObject({ kind: "auth_rejected", apiCalls: 1 });
    expect((await kvGet<{ reason: string }>(e.DB, PAUSE_KEY))!.value.reason).toBe("deye_login_rejected");

    for (let i = 0; i < 3; i++) {
      clock.t += 300;
      expect((await runCollector(e, clock.now, opts(f))).kind).toBe("paused");
    }
    expect(f.paths()).toEqual(["/v1.0/account/token"]); // exactly one login attempt in total
  });

  it("resumes once the owner deletes the pause flag", async () => {
    const e = await testEnv();
    await runCollector(e, new Clock().now, opts(new FakeFetch().add("/v1.0/account/token", rejected())));
    await e.DB.prepare("DELETE FROM kv WHERE key = ?").bind(PAUSE_KEY).run();
    expect((await runCollector(e, new Clock().now, opts(addHappyPath(new FakeFetch())))).kind).toBe("ok");
  });

  it("does not pause on server errors: those are retried next run", async () => {
    const e = await testEnv();
    const f = new FakeFetch().add("/v1.0/account/token", json({}, 503));
    expect((await runCollector(e, new Clock().now, opts(f))).kind).toBe("failed");
    expect(await kvGet(e.DB, PAUSE_KEY)).toBeNull();
  });
});

describe("DeyeAuthError", () => {
  it("is raised for a refused token request, not for 429", async () => {
    const clock = new Clock();
    const bad = makeTestClient(new FakeFetch().add("/v1.0/account/token", rejected()), clock).client;
    await expect(bad.getToken()).rejects.toBeInstanceOf(DeyeAuthError);

    const limited = makeTestClient(new FakeFetch().add("/v1.0/account/token", json({}, 429)), clock).client;
    await expect(limited.getToken()).rejects.not.toBeInstanceOf(DeyeAuthError);
  });
});
