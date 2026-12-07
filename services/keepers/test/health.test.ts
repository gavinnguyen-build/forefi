import { describe, expect, it } from "vitest";
import { beat, healthReport } from "../src/health.js";

describe("health", () => {
  const okDb = { query: async () => ({ rows: [] }) };
  const deadDb = { query: async () => Promise.reject(new Error("down")) };
  it("is ok while the DB and Redis answer and a loop ran recently; reports the last loop time", async () => {
    beat("tick");
    const r = await healthReport({ service: "t", db: okDb, redis: { ping: async () => "PONG" }, staleMs: 60_000 });
    expect(r).toMatchObject({ ok: true, db: true, redis: true });
    expect(typeof r.lastLoopAt).toBe("string");
    expect((r.loops as Record<string, string>).tick).toBeTruthy();
  });
  it("is not ok when the DB or Redis is down, or the loops are stale", async () => {
    expect((await healthReport({ service: "t", db: deadDb, staleMs: 60_000 })).ok).toBe(false);
    expect((await healthReport({ service: "t", db: okDb, redis: { ping: async () => Promise.reject(new Error("x")) }, staleMs: 60_000 })).ok).toBe(false);
    expect((await healthReport({ service: "t", db: okDb, staleMs: 60_000 }, Date.now() + 61_000)).ok).toBe(false);
    expect((await healthReport({ service: "t", db: okDb, redis: null, staleMs: 60_000 })).redis).toBe("not configured");
  });
});
