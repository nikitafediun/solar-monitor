import { describe, expect, it } from "vitest";
import { checkInitData } from "../src/webapp-auth";
import { initDataFields as fields, signInitData as sign } from "./helpers";

const TOKEN = "TEST";
const OWNER = 42;

describe("checkInitData", () => {
  const now = 1_800_000_000;
  it("accepts the owner's signed data", async () => {
    expect(await checkInitData(await sign(fields(OWNER, now - 60)), TOKEN, now)).toEqual({ ok: true, userId: OWNER });
  });
  it("rejects data signed with another bot's token", async () => {
    expect(await checkInitData(await sign(fields(OWNER, now), "OTHER"), TOKEN, now)).toMatchObject({ reason: "bad signature" });
  });
  it("rejects edited data", async () => {
    const tampered = (await sign(fields(7, now))).replace("%22id%22%3A7", "%22id%22%3A42");
    expect(await checkInitData(tampered, TOKEN, now)).toMatchObject({ ok: false, reason: "bad signature" });
  });
  it("returns any signed user's id (access is checked by the caller) and rejects old data", async () => {
    expect(await checkInitData(await sign(fields(7, now)), TOKEN, now)).toEqual({ ok: true, userId: 7 });
    expect(await checkInitData(await sign(fields(OWNER, now - 2 * 86_400)), TOKEN, now)).toMatchObject({ reason: "expired" });
  });
  it("rejects garbage", async () => {
    expect(await checkInitData("", TOKEN, now)).toMatchObject({ ok: false });
    expect(await checkInitData("hash=zz&user=1", TOKEN, now)).toMatchObject({ reason: "no hash" });
  });
});

