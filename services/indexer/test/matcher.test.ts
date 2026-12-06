import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLiteLlm, findCandidates, Matcher, type MatchLlm, parseVerdict, type LlmVerdict } from "../src/matcher.js";
import { upsertEvents } from "../src/sync.js";
import { at, createTestDb, event, market, type TestDb } from "./helpers.js";

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await t.db.query("truncate events, market_groups cascade");
  await t.db.query("update venues set enabled = true");
  const now = at("2026-12-07T00:00:00Z");
  const rules = "Resolves YES if BTC/USD on Coinbase closes above 120000 on 31 Dec 2026 UTC.";
  await upsertEvents(t.db, "jupiter", [
    event("j1", [market("j1", { resolutionRules: rules })], { title: "Will Bitcoin close above $120k in 2026?", closeTime: "2026-12-31T23:59:00Z" }),
    event("j2", [market("j2", { resolutionRules: "x" })], { title: "Will Bitcoin close above $120k in 2026?", closeTime: "2027-03-01T00:00:00Z" }), // > 48h away
    event("j3", [market("j3", { resolutionRules: "x" })], { title: "Will Bitcoin close above $120k in 2026?", category: "politics", closeTime: "2026-12-31T23:59:00Z" }),
    event("j4", [market("j4")], { title: "Will the Fed cut rates in January?", closeTime: "2026-12-31T23:59:00Z" }),
  ], now);
  await upsertEvents(t.db, "world", [
    event("w1", [market("w1", { resolutionRules: rules })], { venue: "world", title: "Bitcoin closes above $120k in 2026", closeTime: "2027-01-01T12:00:00Z" }),
    event("w2", [market("w2")], { venue: "world", title: "Bitcoin above $120k at 2026 close (no rules)", closeTime: "2027-01-01T12:00:00Z" }),
  ], now);
});

const llm = (v: LlmVerdict, calls: string[] = []): MatchLlm => ({
  async judge(a, b) {
    calls.push(`${a.venue}:${a.title}|${b.venue}:${b.title}`);
    return v;
  },
});
const members = async (): Promise<{ k: string; verdict: string; verified_by: string | null; group_id: string }[]> =>
  (await t.db.query(
    "select m.venue_market_id k, g.verdict, g.verified_by, g.group_id from market_group_members g join markets m on m.id = g.market_id order by k",
  )).rows;

describe("matcher", () => {
  it("generates candidates across venues: same category, close within 48h, overlapping titles", async () => {
    const c = await findCandidates(t.db);
    const pairs = c.map((x) => `${x.a.venue}:${x.a.marketId.length > 0 ? x.a.title : ""}|${x.b.title}`);
    expect(c.every((x) => x.a.venue === "jupiter" && x.b.venue === "world")).toBe(true);
    expect(pairs).toHaveLength(2); // j1×w1, j1×w2 — not j2 (date), j3 (category), j4 (title)
    expect(c[0]!.similarity).toBeGreaterThan(c[1]!.similarity);
    expect(c[0]!.a.rules).toContain("Coinbase");
  });

  it("never groups without the LLM", async () => {
    const m = new Matcher(t.db, null);
    expect(await m.run()).toMatchObject({ skipped: true, grouped: 0, autoVerified: 0 });
    expect(await members()).toEqual([]);
    expect(Number((await t.db.query("select count(*) n from market_groups")).rows[0].n)).toBe(0);
    // not configured → no client at all
    expect(createLiteLlm({ url: undefined, key: "k", model: "m" })).toBeNull();
    expect(createLiteLlm({ url: "", model: "m" })).toBeNull();
  });

  it("auto-verifies only `same` with score ≥ 0.9 and rules on both sides", async () => {
    const r = await new Matcher(t.db, llm({ verdict: "same", score: 0.95, reason: "identical rules" })).run();
    expect(r).toMatchObject({ skipped: false, judged: 2, grouped: 2, autoVerified: 1 });
    const ms = await members();
    expect(ms.map((x) => [x.k, x.verdict, x.verified_by])).toEqual([
      ["j1", "same", "auto"],
      ["w1", "same", "auto"],
      ["w2", "unsure", null], // no rules to compare → never auto
    ]);
    expect(new Set(ms.map((x) => x.group_id)).size).toBe(1);
    // running again asks nothing new and changes nothing
    const calls: string[] = [];
    await new Matcher(t.db, llm({ verdict: "same", score: 1, reason: "" }, calls)).run();
    expect(calls).toEqual([]);
    expect(await members()).toEqual(ms);
  });

  it("leaves verified_by NULL below 0.9 and for unsure; does not group `different`", async () => {
    await new Matcher(t.db, llm({ verdict: "same", score: 0.89, reason: "close" })).run();
    expect((await members()).map((x) => [x.verdict, x.verified_by])).toEqual([["same", null], ["same", null], ["unsure", null]]);

    await t.db.query("truncate market_groups cascade");
    await new Matcher(t.db, llm({ verdict: "unsure", score: 0.99, reason: "ambiguous" })).run();
    expect((await members()).every((x) => x.verdict === "unsure" && x.verified_by === null)).toBe(true);

    await t.db.query("truncate market_groups cascade");
    const calls: string[] = [];
    const m = new Matcher(t.db, llm({ verdict: "different", score: 0.9, reason: "different source" }, calls));
    expect(await m.run()).toMatchObject({ judged: 2, grouped: 0 });
    expect(await members()).toEqual([]);
    await m.run(); // rejected pairs are not asked again
    expect(calls).toHaveLength(2);
  });

  it("a failing LLM groups nothing", async () => {
    const r = await new Matcher(t.db, { judge: async () => { throw new Error("502"); } }).run();
    expect(r).toMatchObject({ judged: 0, grouped: 0 });
    expect(await members()).toEqual([]);
  });

  it("parses model output defensively and calls LiteLLM's chat completions", async () => {
    expect(parseVerdict('```json\n{"verdict":"same","score":0.97,"reason":"ok"}\n```')).toEqual({ verdict: "same", score: 0.97, reason: "ok" });
    expect(parseVerdict("They look the same to me")).toMatchObject({ verdict: "unsure", score: 0 });
    expect(parseVerdict('{"verdict":"identical","score":1}')).toMatchObject({ verdict: "unsure", score: 0 });
    expect(parseVerdict('{"verdict":"same","score":7}').score).toBe(1);

    let seen: { url: string; auth: string | null; body: { model: string; messages: { content: string }[] } } | undefined;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      seen = { url: String(url), auth: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) };
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"verdict":"unsure","score":0.4,"reason":"r"}' } }] }));
    }) as typeof fetch;
    const client = createLiteLlm({ url: "http://litellm.local/v1/", key: "sk-test", model: "forefi-matcher", fetchImpl })!;
    const [c] = await findCandidates(t.db);
    expect(await client.judge(c!.a, c!.b)).toEqual({ verdict: "unsure", score: 0.4, reason: "r" });
    expect(seen?.url).toBe("http://litellm.local/v1/chat/completions");
    expect(seen?.auth).toBe("Bearer sk-test");
    expect(seen?.body.model).toBe("forefi-matcher");
    expect(seen?.body.messages[1]!.content).toContain("Coinbase");
  });
});
