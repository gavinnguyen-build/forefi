/** Pyth price feed accounts read on Solana devnet (pyth-onchain.ts), against real account fixtures. */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PublicKey } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { PYTH_FEEDS, decideThreshold, formatPythPrice } from "../src/pyth.js";
import { createOnchainPyth, parsePriceUpdateV2, pickUpdate, priceFeedAccount, PYTH_RECEIVER } from "../src/pyth-onchain.js";

const FIX = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/pyth");
/** Raw `getAccountInfo` answers from api.devnet.solana.com, 2026-12-07. */
function account(sym: string): { data: Buffer; owner: string } {
  const j = JSON.parse(readFileSync(resolve(FIX, `devnet_${sym}_price_update.json`), "utf8")) as { result: { value: { data: [string, string]; owner: string } } };
  return { data: Buffer.from(j.result.value.data[0], "base64"), owner: j.result.value.owner };
}

describe("Pyth price feed accounts on devnet", () => {
  it("derives the shard-0 accounts the fixtures were read from", () => {
    expect(priceFeedAccount(PYTH_FEEDS.SOL!).toBase58()).toBe("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
    expect(priceFeedAccount(`0x${PYTH_FEEDS.BTC!}`).toBase58()).toBe("4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo");
  });

  it("parses a real SOL/USD PriceUpdateV2 account", () => {
    const a = account("SOL");
    expect(a.owner).toBe(PYTH_RECEIVER);
    expect(a.data.length).toBe(134);
    const p = parsePriceUpdateV2(a.data);
    expect(p.feedId).toBe(PYTH_FEEDS.SOL);
    expect(p.verification).toBe("full");
    expect(p.expo).toBe(-8);
    expect(p.price > 0n).toBe(true);
    expect(p.publishTime).toBeGreaterThan(1_790_000_000);
    expect(p.postedSlot > 0n).toBe(true);
    // Integer comparison, no floats.
    const text = formatPythPrice(p.price, p.expo);
    expect(decideThreshold(p, ">", "1")).toBe("yes");
    expect(decideThreshold(p, ">", text)).toBe("no"); // equal is NO
  });

  it("parses a real BTC/USD account", () => {
    const p = parsePriceUpdateV2(account("BTC").data);
    expect(p.feedId).toBe(PYTH_FEEDS.BTC);
    expect(p.expo).toBe(-8);
  });

  it("refuses data that is not a PriceUpdateV2", () => {
    const d = Buffer.from(account("SOL").data);
    d[0] = 0;
    expect(() => parsePriceUpdateV2(d)).toThrow(/discriminator/);
    expect(() => parsePriceUpdateV2(Buffer.alloc(20))).toThrow();
  });

  it("answers priceAt like Hermes: the first update at or after t, within the skew", () => {
    const u = (publishTime: number) => ({ feedId: "x", price: 1n, conf: 0n, expo: 0, publishTime });
    expect(pickUpdate([u(90)], 100, 60)).toBeNull(); // only older updates: wait
    expect(pickUpdate([u(90), u(120)], 100, 60)?.publishTime).toBe(120);
    expect(pickUpdate([u(90), u(200)], 100, 60)?.publishTime).toBe(90); // first later one too late → closest earlier
    expect(pickUpdate([u(10), u(200)], 100, 60)?.publishTime).toBe(200); // nothing usable: the resolver rejects it
  });

  it("reads through an account reader, checks owner and feed id, remembers updates", async () => {
    const a = account("SOL");
    const parsed = parsePriceUpdateV2(a.data);
    let owner = a.owner;
    const src = createOnchainPyth({ reader: { getAccountInfo: async () => ({ owner: new PublicKey(owner), data: a.data }) } });
    expect(await src.feedId("sol")).toBe(PYTH_FEEDS.SOL);
    expect((await src.priceAt(PYTH_FEEDS.SOL!, parsed.publishTime - 5))?.price).toBe(parsed.price);
    expect(await src.priceAt(PYTH_FEEDS.SOL!, parsed.publishTime + 5)).toBeNull();
    await expect(src.priceAt(PYTH_FEEDS.BTC!, parsed.publishTime)).rejects.toThrow(/another feed/);
    owner = "11111111111111111111111111111111";
    await expect(src.observe(PYTH_FEEDS.SOL!)).rejects.toThrow(/not owned/);
  });
});
