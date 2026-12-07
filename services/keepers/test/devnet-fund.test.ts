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
