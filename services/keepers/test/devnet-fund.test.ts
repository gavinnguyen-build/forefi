/** scripts/devnet: `pnpm devnet:fund` (dry run makes no faucet call) and the .env writer. */
import { describe, expect, it } from "vitest";
import { fundAll } from "../../../scripts/devnet/fund-core.js";
import { setEnvLines } from "../../../scripts/devnet/lib.js";

const wallets = [
  { name: "devUser" as const, label: "dev user", pubkey: "CqdVs4RCieR9NBRxsodNigUqT9waqeMGyReEbm8EmJ9a" },
  { name: "authority" as const, label: "pm-AMM authority", pubkey: "2PUhF195VLx9DzCeqEx2BwBRA6Qs9xZwjA7YLKKg9Zz7" },
];

describe("devnet:fund", () => {
  it("dry run: no faucet call, prints balances and flags a low authority", async () => {
    const lines: string[] = [];
    let calls = 0;
    const r = await fundAll({
      wallets,
      balances: async (pk) => (pk === wallets[1]!.pubkey ? { lamports: 20_000_000n, usdcMicros: 0n } : { lamports: 0n, usdcMicros: 1_000_000_000n }),
      faucet: async () => {
        calls++;
        return { ok: true, status: 200 };
      },
      dryRun: true,
      log: (l) => lines.push(l),
    });
    expect(calls).toBe(0);
    expect(r.faucetCalls).toBe(0);
    expect(r.authorityLow).toBe(true);
    expect(lines.join("\n")).toContain("[dry-run] would ask the faucet for dev user");
    expect(lines.join("\n")).toContain("1000.00 mUSDC");
    expect(lines.join("\n")).toContain("0.0200 SOL");
    expect(lines.join("\n")).toContain("about 1 market(s)");
    expect(lines.join("\n")).toContain("faucet.solana.com");
  });

  it("real run: one faucet call per wallet, a 429 is reported, not retried", async () => {
    const lines: string[] = [];
    const r = await fundAll({
      wallets,
      balances: async () => ({ lamports: 100_000_000n, usdcMicros: 0n }),
      faucet: async (pk) => (pk === wallets[0]!.pubkey ? { ok: true, status: 200, signature: "5sig", amount: 1000, sol: 0.02 } : { ok: false, status: 429, retryAfterSecs: 3600, error: "cap" }),
      dryRun: false,
      log: (l) => lines.push(l),
    });
    expect(r.faucetCalls).toBe(2);
    expect(r.authorityLow).toBe(false);
    expect(lines.join("\n")).toContain("https://explorer.solana.com/tx/5sig?cluster=devnet");
    expect(lines.join("\n")).toContain("refused (429, retry in 60 min)");
  });
});

describe("setEnvLines", () => {
  it("replaces existing keys in place, drops duplicates, appends missing ones, keeps the rest", () => {
    const before = "# c\nA=1\nPM_AMM_CLUSTER=mainnet\nB=2\nPM_AMM_CLUSTER=again\n";
    const after = setEnvLines(before, { PM_AMM_CLUSTER: "devnet", NEW_KEY: "x" });
    expect(after).toContain("# c\nA=1\nPM_AMM_CLUSTER=devnet\nB=2\n");
    expect(after.match(/PM_AMM_CLUSTER=/g)).toHaveLength(1);
    expect(after).toMatch(/NEW_KEY=x\n$/);
    expect(setEnvLines(after, { PM_AMM_CLUSTER: "devnet", NEW_KEY: "x" })).toBe(after);
  });
});

describe("devnet:fund --wait", () => {
  it("retries only rate-limited wallets after Retry-After, and gives up past the cap", async () => {
    const { retryPlan } = await import("../../../scripts/devnet/fund-core.js");
    const bal = { lamports: 0n, usdcMicros: 0n };
    const report = {
      faucetCalls: 2,
      authorityLow: false,
      results: [
        { name: "devUser" as const, pubkey: "a", faucet: { ok: true, status: 200 }, balances: bal },
        { name: "authority" as const, pubkey: "b", faucet: { ok: false, status: 429, retryAfterSecs: 10_800 }, balances: bal },
      ],
    };
    expect(retryPlan(report, 5 * 3600)).toEqual({ waitSecs: 10_830, wallets: ["authority"] });
    expect(retryPlan(report, 3600)).toBeNull();
    expect(retryPlan({ ...report, results: [report.results[0]!] }, 5 * 3600)).toBeNull();
  });
});

describe("devnet:test-mint", () => {
  it("runs only on devnet outside production", async () => {
    const { testMintRefusal } = await import("../../../scripts/devnet/lib.js");
    expect(testMintRefusal({ PM_AMM_CLUSTER: "devnet" })).toBeNull();
    expect(testMintRefusal({ PM_AMM_CLUSTER: "mainnet" })).toMatch(/must be devnet/);
    expect(testMintRefusal({})).toMatch(/must be devnet/);
    expect(testMintRefusal({ PM_AMM_CLUSTER: "devnet", ENV: "production" })).toMatch(/production/);
    expect(testMintRefusal({ PM_AMM_CLUSTER: "devnet", NODE_ENV: "production" })).toMatch(/production/);
    expect(testMintRefusal({ PM_AMM_CLUSTER: "devnet", SOLANA_DEVNET_RPC_URL: "https://api.mainnet-beta.solana.com" })).toMatch(/mainnet/);
  });
});
