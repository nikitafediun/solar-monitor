/** Test helpers: a fake fetch so tests never touch the network, and a fresh D1. */
import { applyD1Migrations, env, reset } from "cloudflare:test";
import { DeyeClient, type DeyeClientOptions } from "../src/deye";
import { d1TokenStore } from "../src/store";
import deviceLatest from "../../tests/fixtures/device_latest.json";
import stationDevice from "../../tests/fixtures/station_device.json";
import stationLatest from "../../tests/fixtures/station_latest.json";
import stationList from "../../tests/fixtures/station_list.json";

export const fixtures = { stationList, stationDevice, stationLatest, deviceLatest };
export const clone = <T>(v: T): T => structuredClone(v);

export const BASE = "https://eu1.deyecloud.test";
export const T0 = 1_796_667_000; // fixture era, unix seconds

type Reply = Response | Error | (() => Response);

export class FakeFetch {
  readonly requests: { path: string; query: string; body: any; headers: Record<string, string> }[] = [];
  private readonly queues = new Map<string, Reply[]>();

  add(path: string, ...replies: Reply[]): this {
    this.queues.set(path, [...(this.queues.get(path) ?? []), ...replies]);
    return this;
  }

  /** Last reply of a queue is reused, like the Python FakeSession. */
  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    this.requests.push({ path: url.pathname, query: url.search, body: JSON.parse(String(init?.body ?? "null")), headers });
    const queue = this.queues.get(url.pathname);
    if (!queue?.length) throw new Error(`unexpected request to ${url.pathname}`);
    const item = queue.length > 1 ? queue.shift()! : queue[0]!;
    if (item instanceof Error) throw item;
    return typeof item === "function" ? item() : item.clone();
  };

  /** Replace the replies for one path. */
  set(path: string, ...replies: Reply[]): this {
    this.queues.set(path, replies);
    return this;
  }

  paths(): string[] {
    return this.requests.map((r) => r.path);
  }
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

export const tokenReply = (token = "tok-1", expiresIn: string | null = "5183999") =>
  json({ code: "1000000", msg: "success", success: true, requestId: "x", accessToken: token, expiresIn, tokenType: "bearer" });

export function addHappyPath(f: FakeFetch): FakeFetch {
  return f
    .add("/v1.0/account/token", tokenReply())
    .add("/v1.0/station/list", json(fixtures.stationList))
    .add("/v1.0/station/device", json(fixtures.stationDevice))
    .add("/v1.0/station/latest", json(fixtures.stationLatest))
    .add("/v1.0/device/latest", json(fixtures.deviceLatest));
}

export class Clock {
  constructor(public t = T0) {}
  readonly now = () => this.t;
}

export function makeTestClient(f: FakeFetch, clock: Clock, opts: DeyeClientOptions & { withStore?: boolean } = {}) {
  const sleeps: number[] = [];
  const client = new DeyeClient(
    { baseUrl: BASE, appId: "app-id", appSecret: "app-secret", email: "user@example.com", password: "pw" },
    {
      fetch: f.fetch,
      now: clock.now,
      sleep: async (ms) => void sleeps.push(ms),
      tokenStore: opts.withStore ? d1TokenStore(env.DB, clock.now) : undefined,
      ...opts,
    },
  );
  return { client, sleeps };
}

export async function freshDb(): Promise<D1Database> {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  return env.DB;
}

/** Sign Mini App initData the way Telegram does (independent of src/webapp-auth.ts). */
export async function signInitData(fields: Record<string, string>, token = "TEST"): Promise<string> {
  const enc = new TextEncoder();
  const key = (k: BufferSource) => crypto.subtle.importKey("raw", k, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const secret = await crypto.subtle.sign("HMAC", await key(enc.encode("WebAppData")), enc.encode(token));
  const check = Object.keys(fields).sort().map((k) => `${k}=${fields[k]}`).join("\n");
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", await key(secret), enc.encode(check)));
  const hash = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  return new URLSearchParams({ ...fields, hash }).toString();
}

export const initDataFields = (userId: number, authDate: number) => ({
  auth_date: String(authDate),
  query_id: "AAH-test",
  user: JSON.stringify({ id: userId, first_name: "Test" }),
});
