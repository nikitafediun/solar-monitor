import { describe, expect, it } from "vitest";
import { DeyeApiError } from "../src/deye";
import { sha256Hex } from "../src/util";
import { Clock, FakeFetch, fixtures, freshDb, json, makeTestClient, tokenReply } from "./helpers";

const TOKEN = "/v1.0/account/token";
const LATEST = "/v1.0/station/latest";

describe("token", () => {
  it("sends appId in the query and the SHA-256 of the password", async () => {
    const f = new FakeFetch().add(TOKEN, tokenReply());
    const { client } = makeTestClient(f, new Clock());
    expect(await client.getToken()).toBe("tok-1");
    const req = f.requests[0]!;
    expect(req.query).toBe("?appId=app-id");
    expect(req.body.password).toBe(await sha256Hex("pw"));
    expect(req.body.password).toBe("30c952fab122c3f9759f02a6d95c3758b246b4fee239957b2d4fee46e26170c4");
    expect(req.headers["authorization"]).toBeUndefined();
  });

  it("is cached until close to expiry", async () => {
    const f = new FakeFetch().add(TOKEN, tokenReply("tok-1", "7200"), tokenReply("tok-2", "7200"));
    const clock = new Clock();
    const { client } = makeTestClient(f, clock, { tokenRefreshMarginSeconds: 600 });
    expect(await client.getToken()).toBe("tok-1");
    clock.t += 6000; // 1200 s left, outside the 600 s margin
    expect(await client.getToken()).toBe("tok-1");
    clock.t += 700; // 500 s left, inside the margin
    expect(await client.getToken()).toBe("tok-2");
    expect(f.paths().filter((p) => p === TOKEN)).toHaveLength(2);
  });

  it("survives between runs through the D1 store", async () => {
    await freshDb();
    const clock = new Clock();
    const f1 = new FakeFetch().add(TOKEN, tokenReply("stored"));
    await makeTestClient(f1, clock, { withStore: true }).client.getToken();

    const f2 = new FakeFetch(); // a second cron run: must not request a token
    const { client } = makeTestClient(f2, clock, { withStore: true });
    expect(await client.getToken()).toBe("stored");
    expect(f2.requests).toHaveLength(0);
  });

  it("falls back to a default lifetime when expiresIn is missing", async () => {
    const f = new FakeFetch().add(TOKEN, tokenReply("tok-1", null));
    const { client } = makeTestClient(f, new Clock(), { tokenRefreshMarginSeconds: 0 });
    await client.getToken();
    await client.getToken();
    expect(f.requests).toHaveLength(1);
  });

  it("fails clearly when the API refuses", async () => {
    const f = new FakeFetch().add(TOKEN, json({ success: false, code: "2101019", msg: "auth failed" }));
    await expect(makeTestClient(f, new Clock()).client.getToken()).rejects.toThrow(DeyeApiError);
  });
});

describe("requests", () => {
  it("sends the bearer token and returns the body", async () => {
    const f = new FakeFetch().add(TOKEN, tokenReply()).add(LATEST, json(fixtures.stationLatest));
    const { client } = makeTestClient(f, new Clock());
    const data = await client.stationLatest(100001);
    expect(data["batterySOC"]).toBe(52);
    expect(f.requests[1]!.body).toEqual({ stationId: 100001 });
    expect(f.requests[1]!.headers["authorization"]).toBe("Bearer tok-1");
  });

  it.each([429, 500, 502, 503, 504])("retries HTTP %i twice with backoff", async (status) => {
    const f = new FakeFetch()
      .add(TOKEN, tokenReply())
      .add(LATEST, json({}, status), json({}, status), json(fixtures.stationLatest));
    const { client, sleeps } = makeTestClient(f, new Clock());
    expect((await client.stationLatest(1))["success"]).toBe(true);
    expect(sleeps).toEqual([2000, 4000]);
    expect(client.calls.get(LATEST)).toBe(3);
  });

  it("gives up after two retries", async () => {
    const f = new FakeFetch().add(TOKEN, tokenReply()).add(LATEST, json({}, 503));
    const { client, sleeps } = makeTestClient(f, new Clock());
    await expect(client.stationLatest(1)).rejects.toMatchObject({ status: 503 });
    expect(sleeps).toEqual([2000, 4000]);
    expect(client.calls.get(LATEST)).toBe(3);
  });

  it("honours Retry-After", async () => {
    const f = new FakeFetch()
      .add(TOKEN, tokenReply())
      .add(LATEST, json({}, 429, { "retry-after": "17" }), json(fixtures.stationLatest));
    const { client, sleeps } = makeTestClient(f, new Clock());
    await client.stationLatest(1);
    expect(sleeps).toEqual([17_000]);
  });

  it("retries network errors", async () => {
    const f = new FakeFetch().add(TOKEN, tokenReply()).add(LATEST, new TypeError("network down"), json(fixtures.stationLatest));
    const { client, sleeps } = makeTestClient(f, new Clock());
    expect((await client.stationLatest(1))["batterySOC"]).toBe(52);
    expect(sleeps).toEqual([2000]);
  });

  it("gets a new token once on HTTP 401", async () => {
    const f = new FakeFetch()
      .add(TOKEN, tokenReply("old"), tokenReply("new"))
      .add(LATEST, json({}, 401), json(fixtures.stationLatest));
    const { client } = makeTestClient(f, new Clock());
    await client.stationLatest(1);
    const auth = f.requests.filter((r) => r.path === LATEST).map((r) => r.headers["authorization"]);
    expect(auth).toEqual(["Bearer old", "Bearer new"]);
  });

  it("raises API-level errors with their code", async () => {
    const f = new FakeFetch().add(TOKEN, tokenReply()).add(LATEST, json({ success: false, code: "2101006", msg: "bad" }));
    await expect(makeTestClient(f, new Clock()).client.stationLatest(1)).rejects.toMatchObject({ code: "2101006" });
  });

  it("raises on a non-JSON body", async () => {
    const f = new FakeFetch().add(TOKEN, tokenReply()).add(LATEST, new Response("<html>", { status: 200 }));
    await expect(makeTestClient(f, new Clock()).client.stationLatest(1)).rejects.toThrow(/not JSON/);
  });

  it.each(["/v1.0/order/battery/modeControl", "/v1.0/strategy/dynamicControl"])(
    "refuses control endpoint %s before any request",
    async (path) => {
      const f = new FakeFetch();
      await expect(makeTestClient(f, new Clock()).client.post(path, {})).rejects.toThrow(/refusing/);
      expect(f.requests).toHaveLength(0);
    },
  );

  it("batches device/latest by ten serials", async () => {
    const f = new FakeFetch()
      .add(TOKEN, tokenReply())
      .add("/v1.0/device/latest", json({ success: true, deviceDataList: [{ deviceSn: "x" }] }));
    const { client } = makeTestClient(f, new Clock());
    const items = await client.deviceLatest(Array.from({ length: 23 }, (_, i) => `SN${i}`));
    const sizes = f.requests.filter((r) => r.path === "/v1.0/device/latest").map((r) => r.body.deviceList.length);
    expect(sizes).toEqual([10, 10, 3]);
    expect(items).toHaveLength(3);
  });

  it("follows paging until total", async () => {
    const f = new FakeFetch()
      .add(TOKEN, tokenReply())
      .add("/v1.0/station/list",
        json({ success: true, total: 3, stationList: [{ id: 1 }, { id: 2 }] }),
        json({ success: true, total: 3, stationList: [{ id: 3 }] }));
    const { client } = makeTestClient(f, new Clock());
    expect((await client.listStations(2)).map((s) => s["id"])).toEqual([1, 2, 3]);
  });

  it("counts every attempt", async () => {
    const f = new FakeFetch().add(TOKEN, tokenReply()).add(LATEST, json({}, 500), json(fixtures.stationLatest));
    const { client } = makeTestClient(f, new Clock());
    await client.stationLatest(1);
    expect(Object.fromEntries(client.calls)).toEqual({ [TOKEN]: 1, [LATEST]: 2 });
    expect(client.totalCalls).toBe(3);
  });
});
